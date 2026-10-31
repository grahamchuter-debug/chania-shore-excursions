import { chaniaBookingCore } from "../../../../shared/destinations/chania";
import {
  assertClientTotalMatches,
  calculateBookingQuote,
  createBookingReference,
  departureSaleBlock,
  onlineSeatCap,
  partySize,
  validateCustomer,
} from "../../../../shared/world-booking";
import type { BookableProductConfig, BookingQuote } from "../../../../shared/world-booking/types";
import type { DepartureConfig } from "../../../../shared/world-booking/departures";
import { allowUnapprovedPriceInTest, claimContext, scheduledProduct, workerRuntime } from "../catalogue";
import { invalidCheckoutInputBody, readCheckoutInput, type ScheduledCheckoutInput } from "../checkout-input";
import { jsonResponse } from "../cors";
import {
  getBookingByIdempotencyKey,
  insertBooking,
  listPendingBookingsForSession,
  markCheckoutCreateFailed,
  retireUnpaidBooking,
  updateBookingStripeIds,
} from "../db";
import { acquireSeats, departurePaidSummary, releaseUnpaidHold, seatsRemaining, seatsTaken } from "../inventory";
import { resourcesUnavailable, sellableSeatCap } from "../capacity";
import { bookingsAreEnabled, liveCheckoutBlock } from "../live-gate";
import { createStripe } from "../stripe";
import { assertStripeTestSecret, StripeModeError } from "../stripe-guard";
import { checkoutSessionOverrides } from "../stripe-session-options";
import {
  abuseResponse,
  checkoutBurstBlock,
  checkoutClient,
  clientIp,
  newHoldBlock,
  recordCheckoutAttempt,
  recordCheckoutClient,
} from "../abuse";
import { checkoutTimes } from "../hold-timing";
import { verifyTurnstile } from "../turnstile";
import { launchStateFor, ownerLaunchState } from "../owner-approvals";

export { CHECKOUT_SESSION_TTL_MS } from "../hold-timing";

function siteBaseUrl(env: Env): string {
  const raw = (env.SITE_BASE_URL || "http://localhost:3000").trim().replace(/\/$/, "");
  if (!raw) throw new Error("SITE_BASE_URL is not configured");
  return raw;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function scheduledIdempotencyKey(body: ScheduledCheckoutInput): Promise<string> {
  const material = [
    body.productId,
    body.departureId,
    body.guests.adults,
    body.guests.children,
    body.guests.infants,
    [...body.childrenAges].sort((a, b) => a - b).join(","),
    body.customer.name.trim(),
    body.customer.email.trim().toLowerCase(),
    body.customer.phone.trim(),
    (body.customer.operationalNotes ?? "").trim(),
    body.bookingSessionId,
  ].join("|");
  return `checkout:${await sha256Hex(material)}`;
}

export function validateChildrenAges(product: BookableProductConfig, children: number, ages: number[]): string | null {
  if (ages.length !== children) {
    return children === 1 ? "Please tell us the child's age." : `Please tell us the ages of all ${children} children.`;
  }
  const band = product.ageBands.find((b) => b.id === "child");
  const min = band?.minAge ?? 2;
  const max = band?.maxAge ?? 11;
  if (ages.some((age) => age < min || age > max)) {
    return `Children are aged ${min}–${max}. Guests aged ${max + 1}+ book as adults; under ${min}s book as infants.`;
  }
  return null;
}

function bandLabel(product: BookableProductConfig, id: "child" | "infant", fallback: string): string {
  const band = product.ageBands.find((b) => b.id === id);
  if (!band) return fallback;
  return id === "infant" ? `Infant seat (under ${(band.maxAge ?? 1) + 1})` : `Child (${band.minAge}–${band.maxAge})`;
}

function lineItems(product: BookableProductConfig, quote: BookingQuote, description: string) {
  const bands = [
    { key: "adults" as const, label: "Adult" },
    { key: "children" as const, label: bandLabel(product, "child", "Child (2–11)") },
    { key: "infants" as const, label: bandLabel(product, "infant", "Infant seat (under 2)") },
  ];
  return bands
    .filter((band) => quote.breakdown[band.key].count > 0 && (quote.breakdown[band.key].unitMajor ?? 0) > 0)
    .map((band) => ({
      quantity: quote.breakdown[band.key].count,
      price_data: {
        currency: quote.currency.toLowerCase(),
        unit_amount: Math.round((quote.breakdown[band.key].unitMajor ?? 0) * 100),
        product_data: {
          name: `${product.name} — ${band.label}`.slice(0, 120),
          description: description.slice(0, 500),
        },
      },
    }));
}

/**
 * A double-submitted form (two identical requests at once) loses the insert race on the idempotency
 * key: wait briefly for the winner's Checkout Session and return it instead of an error.
 */
async function racedSession(env: Env, idempotencyKey: string): Promise<{ id: string; url: string; reference: string } | null> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const winner = await getBookingByIdempotencyKey(env, idempotencyKey);
    if (!winner || winner.status !== "payment_pending") return null;
    if (winner.stripe_checkout_session_id) {
      try {
        const session = await createStripe(env).checkout.sessions.retrieve(winner.stripe_checkout_session_id);
        return session.url && session.status === "open" ? { id: session.id, url: session.url, reference: winner.booking_reference } : null;
      } catch {
        return null;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

/** Closes earlier unpaid checkouts from the same browser session so they stop holding seats. */
async function replacePreviousCheckouts(env: Env, bookingSessionId: string, keepKey: string): Promise<void> {
  const pending = await listPendingBookingsForSession(env, bookingSessionId);
  for (const previous of pending) {
    if (previous.idempotency_key === keepKey) continue;
    if (previous.stripe_checkout_session_id) {
      try {
        const stripe = createStripe(env);
        const session = await stripe.checkout.sessions.retrieve(previous.stripe_checkout_session_id);
        if (session.status === "complete") continue;
        if (session.status === "open") await stripe.checkout.sessions.expire(session.id);
      } catch (err) {
        console.warn("replace_checkout_expire_failed", previous.booking_reference, String(err).slice(0, 200));
        continue;
      }
    }
    await releaseUnpaidHold(env, previous.booking_reference, "replaced_by_new_checkout");
    await retireUnpaidBooking(env, previous.booking_reference, "cancelled", "replaced_by_new_checkout");
  }
}

export async function handleCreateCheckout(request: Request, env: Env, now = new Date()): Promise<Response> {
  if (!bookingsAreEnabled(env)) {
    return jsonResponse({ ok: false, code: "BOOKINGS_DISABLED", message: "Online booking is switched off. No payment was taken." }, 503);
  }

  const paymentsMode = String(env.PAYMENTS_MODE);
  if (paymentsMode !== "test" && paymentsMode !== "live") {
    return jsonResponse(
      { ok: false, code: "TEST_PAYMENTS_REQUIRED", message: "Stripe Checkout is only available when PAYMENTS_MODE is test or live." },
      503,
    );
  }
  if (paymentsMode === "test") {
    try {
      assertStripeTestSecret(env.STRIPE_SECRET_KEY);
    } catch (err) {
      if (err instanceof StripeModeError) return jsonResponse({ ok: false, code: err.code, message: err.message }, 503);
      throw err;
    }
  }

  const input = await readCheckoutInput(request);
  if (!input.ok) {
    const invalid = invalidCheckoutInputBody(input);
    return jsonResponse(invalid.body, invalid.status);
  }
  const body = input.body;

  const client = await checkoutClient(request, env, body.customer.email);
  const burst = await checkoutBurstBlock(env, client);
  if (burst) return abuseResponse(burst);

  const scheduled = scheduledProduct(env, body.productId);
  if (!scheduled || scheduled.product.bookingMode !== "request") {
    return jsonResponse({ ok: false, code: "UNKNOWN_PRODUCT", message: "This excursion cannot be booked here." }, 400);
  }
  const { product, commercials, tour } = scheduled;

  if (paymentsMode === "live") {
    const block = liveCheckoutBlock(env, product);
    if (block) return jsonResponse({ ok: false, code: block.code, message: block.message }, 503);
  }

  const departure: DepartureConfig | undefined = scheduled.departures.find((d) => d.id === body.departureId);
  if (!departure) {
    return jsonResponse({ ok: false, code: "UNKNOWN_DEPARTURE", message: "This departure is not available. No payment was taken." }, 400);
  }

  const summary = await departurePaidSummary(env, departure.id);
  const launch = await launchStateFor(env, product.id, departure);
  const block = departureSaleBlock({
    departure,
    commercials,
    runtime: workerRuntime(env),
    now,
    operating: summary.confirmedBookings > 0,
    allowUnapprovedPriceInTest: allowUnapprovedPriceInTest(env),
    ownerLaunch: launch,
  });
  if (block) {
    return jsonResponse({ ok: false, code: block.code, message: `${block.message} No payment was taken.` }, 409);
  }

  const customerError = validateCustomer(body.customer);
  if (customerError) return jsonResponse({ ok: false, code: "CUSTOMER", message: customerError }, 400);
  const agesError = validateChildrenAges(product, body.guests.children, body.childrenAges);
  if (agesError) return jsonResponse({ ok: false, code: "CHILDREN_AGES", message: agesError }, 400);
  const ack = body.acknowledgements;
  const admissionAckMissing = tour.inclusions.paidOnSite && !ack.admissionExcluded;
  if (!ack.request || !ack.minimumNumbers || admissionAckMissing) {
    return jsonResponse(
      {
        ok: false,
        code: "CONSENT",
        message: tour.inclusions.paidOnSite
          ? "Please confirm you understand this is a request that depends on minimum numbers and supplier confirmation, and that site admission is paid separately."
          : "Please confirm you understand this is a request that depends on minimum numbers and supplier confirmation.",
      },
      400,
    );
  }

  let quote: BookingQuote;
  try {
    quote = calculateBookingQuote(product, body.guests);
    assertClientTotalMatches(quote, body.clientDisplayedTotalCents);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Price could not be calculated.";
    return jsonResponse({ ok: false, code: "PRICE", message }, 400);
  }

  const seats = partySize(body.guests);
  const capacity = onlineSeatCap(departure, launch);
  const resources = claimContext(tour, departure, launch);
  const sellable = await sellableSeatCap(env, tour, departure, now, launch);
  if (sellable < 1 && (await seatsTaken(env, departure.id, now)) === 0) {
    const unavailable = resourcesUnavailable();
    return jsonResponse({ ok: false, code: unavailable.code, message: `${unavailable.message} No payment was taken.` }, 409);
  }
  if (seats > sellable) {
    const left = await seatsRemaining(env, departure.id, sellable, now);
    return jsonResponse(
      {
        ok: false,
        code: "SOLD_OUT",
        message:
          left > 0
            ? `Only ${left} seat${left === 1 ? "" : "s"} left on this departure. No payment was taken.`
            : "This departure is full. No payment was taken.",
        seatsRemaining: left,
      },
      409,
    );
  }

  const idempotencyKey = await scheduledIdempotencyKey(body);
  const existing = await getBookingByIdempotencyKey(env, idempotencyKey);
  if (existing?.stripe_checkout_session_id && existing.status === "payment_pending") {
    try {
      const stripe = createStripe(env);
      const session = await stripe.checkout.sessions.retrieve(existing.stripe_checkout_session_id);
      if (session.url && session.status === "open") {
        return jsonResponse({
          ok: true,
          url: session.url,
          checkoutUrl: session.url,
          reference: existing.booking_reference,
          sessionId: session.id,
          status: existing.status,
          reused: true,
          preview: paymentsMode !== "live",
        });
      }
    } catch (err) {
      console.warn("reuse_session_failed", String(err).slice(0, 200));
    }
    await releaseUnpaidHold(env, existing.booking_reference, "checkout_not_reusable", now);
    await markCheckoutCreateFailed(env, existing.booking_reference);
  } else if (existing && existing.status === "payment_pending") {
    await releaseUnpaidHold(env, existing.booking_reference, "checkout_not_reusable", now);
    await markCheckoutCreateFailed(env, existing.booking_reference);
  } else if (existing) {
    return jsonResponse(
      {
        ok: false,
        code: "ALREADY_SUBMITTED",
        message: `This booking request was already received (reference ${existing.booking_reference}). Please check your email before booking again.`,
        reference: existing.booking_reference,
      },
      409,
    );
  }

  // Everything below creates a NEW hold and Checkout Session; idempotent retries returned above.
  const holdBlock = await newHoldBlock(env, client, { departureId: departure.id, seats, bookingSessionId: body.bookingSessionId, now });
  if (holdBlock) {
    await recordCheckoutAttempt(env, client, { departureId: departure.id, outcome: holdBlock.code === "RATE_LIMITED" ? "refused_rate" : "refused_holds", now });
    return abuseResponse(holdBlock);
  }
  const human = await verifyTurnstile(env, body.turnstileToken, clientIp(request));
  if (!human.ok) {
    await recordCheckoutAttempt(env, client, { departureId: departure.id, outcome: "refused_turnstile", now });
    console.warn(JSON.stringify({ turnstile_refused: true, code: human.code, reason: human.reason }));
    return jsonResponse(
      {
        ok: false,
        code: human.code,
        message:
          human.code === "TURNSTILE_UNAVAILABLE"
            ? "We couldn't run the security check just now. Please try again in a minute. No payment was taken."
            : "We couldn't verify this request. Please complete the security check and try again. No payment was taken.",
      },
      human.code === "TURNSTILE_UNAVAILABLE" ? 503 : 403,
    );
  }

  await replacePreviousCheckouts(env, body.bookingSessionId, idempotencyKey);

  const reference = createBookingReference(chaniaBookingCore);
  const nowIso = now.toISOString();
  const origin = siteBaseUrl(env);
  const attribution = body.attribution ?? {};
  const returnParams = new URLSearchParams({ ref: reference });
  for (const [key, value] of Object.entries(attribution)) returnParams.set(key, value);
  const successUrl = `${origin}${product.receivedPath}/?session_id={CHECKOUT_SESSION_ID}&${returnParams.toString()}`;
  const cancelParams = new URLSearchParams({ checkout: "cancelled", departure: departure.id });
  for (const [key, value] of Object.entries(attribution)) cancelParams.set(key, value);
  const cancelUrl = `${origin}${product.bookingPath}/?${cancelParams.toString()}`;

  const { sessionExpiresAt, holdExpiresAt } = checkoutTimes(env, now);

  const storagePayload = {
    productId: body.productId,
    departureId: departure.id,
    bookingSessionId: body.bookingSessionId,
    guests: body.guests,
    childrenAges: body.childrenAges,
    customer: body.customer,
    acknowledgements: body.acknowledgements,
    clientDisplayedTotalCents: body.clientDisplayedTotalCents ?? null,
    cruise: { date: departure.date, shipName: departure.shipName, shipSlug: departure.shipSlug, cruiseLine: departure.cruiseLine },
  };

  try {
    await insertBooking(env, {
      id: crypto.randomUUID(),
      booking_reference: reference,
      booking_session_id: body.bookingSessionId,
      destination_id: product.destinationId,
      product_id: product.id,
      product_name: product.name,
      cruise_date: departure.date,
      ship_name: departure.shipName,
      ship_slug: departure.shipSlug,
      guest_count: seats,
      adults: body.guests.adults,
      children: body.guests.children,
      infants: body.guests.infants,
      unit_amount_cents: Math.round(product.pricing.adultAmount * 100),
      amount_total_cents: quote.amountCents,
      currency: quote.currency,
      customer_name: body.customer.name.trim(),
      customer_email: body.customer.email.trim().toLowerCase(),
      customer_phone: body.customer.phone.trim(),
      operational_notes: body.customer.operationalNotes?.trim() || null,
      status: "payment_pending",
      payment_status: "unpaid",
      stripe_checkout_session_id: null,
      stripe_payment_intent_id: null,
      stripe_refund_id: null,
      idempotency_key: idempotencyKey,
      payload_json: JSON.stringify(storagePayload),
      passengers_encrypted: null,
      passengers_count: 0,
      passengers_redacted_at: null,
      departure_id: departure.id,
      seats,
      children_ages_json: JSON.stringify(body.childrenAges),
      supplier_reference: null,
      attribution_json: Object.keys(attribution).length ? JSON.stringify(attribution) : null,
      action_reason: null,
      last_payment_error: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
  } catch (err) {
    const raced = await getBookingByIdempotencyKey(env, idempotencyKey);
    if (raced) {
      const session = await racedSession(env, idempotencyKey);
      if (session) {
        return jsonResponse({
          ok: true,
          url: session.url,
          checkoutUrl: session.url,
          reference: session.reference,
          sessionId: session.id,
          status: "payment_pending",
          reused: true,
          preview: paymentsMode !== "live",
        });
      }
      return jsonResponse(
        { ok: false, code: "DUPLICATE_SUBMISSION", message: "This booking is already being processed. Please wait a moment and try again." },
        409,
      );
    }
    console.error("insert_booking_failed", String(err).slice(0, 200));
    return jsonResponse({ ok: false, code: "PERSIST", message: "Could not create booking. No payment was taken." }, 500);
  }

  await recordCheckoutClient(env, client, { bookingReference: reference, bookingSessionId: body.bookingSessionId, departureId: departure.id, now });
  await recordCheckoutAttempt(env, client, { departureId: departure.id, outcome: "created", now });

  const held = await acquireSeats(env, {
    departureId: departure.id,
    bookingReference: reference,
    seats,
    capacity,
    expiresAt: holdExpiresAt,
    now,
    resources,
  });
  if (!held) {
    await retireUnpaidBooking(env, reference, "cancelled", "sold_out_at_checkout");
    if (launch && !(await ownerLaunchState(env, product.id, departure.id)).released) {
      return jsonResponse({ ok: false, code: "NOT_RELEASED_FOR_SALE", message: "This departure is not open for booking yet. No payment was taken." }, 409);
    }
    const capNow = await sellableSeatCap(env, tour, departure, now, launch);
    if (capNow < 1 && (await seatsTaken(env, departure.id, now)) === 0) {
      const unavailable = resourcesUnavailable();
      return jsonResponse({ ok: false, code: unavailable.code, message: `${unavailable.message} No payment was taken.` }, 409);
    }
    const remaining = await seatsRemaining(env, departure.id, capNow, now);
    return jsonResponse(
      {
        ok: false,
        code: "SOLD_OUT",
        message:
          remaining > 0
            ? `Only ${remaining} seat${remaining === 1 ? "" : "s"} left on this departure. No payment was taken.`
            : "This departure is full. No payment was taken.",
        seatsRemaining: remaining,
      },
      409,
    );
  }

  const metadata: Record<string, string> = {
    booking_ref: reference,
    booking_session_id: body.bookingSessionId.slice(0, 40),
    product_id: product.id.slice(0, 40),
    destination: product.destinationId,
    departure_id: departure.id,
    cruise_date: departure.date,
    ship: departure.shipName.slice(0, 80),
    guest_count: String(seats),
    payments_mode: paymentsMode,
  };
  for (const [key, value] of Object.entries(attribution)) metadata[key] = value;

  const description = [product.name, departure.date, departure.shipName, `${seats} seat${seats === 1 ? "" : "s"}`].join(" · ");

  try {
    const stripe = createStripe(env);
    const overrides = checkoutSessionOverrides(env);
    const session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        payment_method_types: ["card"],
        client_reference_id: reference,
        customer_email: body.customer.email.trim().toLowerCase(),
        customer_creation: "if_required",
        line_items: lineItems(product, quote, description),
        metadata,
        ...(overrides.adaptivePricing ? { adaptive_pricing: overrides.adaptivePricing } : {}),
        payment_intent_data: {
          metadata,
          description: description.slice(0, 1000),
          ...(overrides.statementDescriptorSuffix
            ? { statement_descriptor_suffix: overrides.statementDescriptorSuffix }
            : {}),
        },
        expires_at: Math.floor(sessionExpiresAt.getTime() / 1000),
        success_url: successUrl,
        cancel_url: cancelUrl,
      },
      { idempotencyKey: `${idempotencyKey}:${reference}` },
    );

    if (!session.url) {
      await releaseUnpaidHold(env, reference, "stripe_no_url", now);
      await markCheckoutCreateFailed(env, reference);
      return jsonResponse({ ok: false, code: "STRIPE", message: "Stripe did not return a Checkout URL. No payment was taken." }, 502);
    }

    const paymentIntentId =
      typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
    await updateBookingStripeIds(env, reference, session.id, paymentIntentId);

    return jsonResponse({
      ok: true,
      url: session.url,
      checkoutUrl: session.url,
      reference,
      sessionId: session.id,
      status: "payment_pending",
      holdExpiresAt: holdExpiresAt.toISOString(),
      preview: paymentsMode !== "live",
    });
  } catch (err) {
    try {
      await releaseUnpaidHold(env, reference, "stripe_create_failed", now);
      await markCheckoutCreateFailed(env, reference);
    } catch (markErr) {
      console.error("mark_checkout_failed_error", String(markErr).slice(0, 200));
    }
    if (err instanceof StripeModeError) return jsonResponse({ ok: false, code: err.code, message: err.message }, 503);
    console.error("stripe_session_create_failed", String(err).slice(0, 300));
    return jsonResponse({ ok: false, code: "STRIPE", message: "Could not start secure payment. No payment was taken." }, 502);
  }
}
