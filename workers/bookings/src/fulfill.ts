import type Stripe from "stripe";
import {
  getBookingByCheckoutSessionId,
  getBookingByPaymentIntentId,
  getBookingByReference,
  retireUnpaidBooking,
  updateBookingState,
  type BookingRow,
} from "./db";
import { departureCapacity, departureSaleBlock, onlineSeatCap, statusAfterPaymentSuccess } from "../../../shared/world-booking";
import { raiseOpsAlert, type AlertKind } from "./alerts";
import { allowUnapprovedPriceInTest, claimContext, scheduledProduct, workerRuntime, type CatalogueEnv } from "./catalogue";
import { acquireSeats, convertHoldToPaid, departurePaidSummary, getHold, releaseSeats, releaseUnpaidHold } from "./inventory";
import { notifyAllocationChanges } from "./vehicles";
import { launchStateFor } from "./owner-approvals";

type DbEnv = { DB: D1Database };
type FulfilEnv = DbEnv & CatalogueEnv & { OPS_ALERT_EMAIL?: string };

const DESTINATION_ID = "chania";

export function isPaidLifecycle(status: string): boolean {
  return (
    status === "requested" ||
    status === "supplier_confirmation_pending" ||
    status === "confirmed" ||
    status === "action_required" ||
    status === "supplier_declined" ||
    status === "refund_pending" ||
    status === "refunded"
  );
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

type SeatProblem = { kind: AlertKind; reason: string; message: string };

/**
 * Secures the paid booking's seats and re-checks the departure is still on sale.
 * Returns null when everything is in order, otherwise the problem to put in front of ops.
 */
async function secureSeatsForPayment(env: FulfilEnv, booking: BookingRow, now: Date): Promise<SeatProblem | null> {
  if (!booking.departure_id) return null;
  const scheduled = scheduledProduct(env, booking.product_id);
  const departure = scheduled?.departures.find((d) => d.id === booking.departure_id);
  if (!scheduled || !departure) {
    await releaseUnpaidHold(env, booking.booking_reference, "departure_missing_at_payment", now);
    return {
      kind: "paid_departure_unavailable",
      reason: "departure_not_in_catalogue",
      message: `Paid booking ${booking.booking_reference} is for departure ${booking.departure_id}, which is no longer in the catalogue.`,
    };
  }

  const launch = await launchStateFor(env, scheduled.product.id, departure);
  // A revoked approval must not strand a paid customer's seats: fall back to the coded cap and let the
  // sale-block check below put the booking in front of ops.
  const capacity = launch?.grant ? onlineSeatCap(departure, launch) : departureCapacity(departure);
  const resources = claimContext(scheduled.tour, departure, launch);
  const priorHold = await getHold(env, booking.booking_reference);
  const lateArrival = !priorHold || priorHold.status === "released" || (priorHold.status === "held" && priorHold.expires_at <= now.toISOString());
  let converted = await convertHoldToPaid(env, { bookingReference: booking.booking_reference, capacity, now, resources });
  if (converted === "paid" && lateArrival) {
    await raiseOpsAlert(env, {
      kind: "late_payment_reacquired",
      severity: "info",
      message: `Payment for ${booking.booking_reference} arrived after its seat hold lapsed; the ${booking.seats ?? booking.guest_count} seat(s) were still free and are now secured.`,
      dedupeKey: `late_payment_reacquired:${booking.booking_reference}`,
      bookingReference: booking.booking_reference,
      departureId: booking.departure_id,
    });
  }
  if (converted === "no_hold") {
    const acquired = await acquireSeats(env, {
      departureId: departure.id,
      bookingReference: booking.booking_reference,
      seats: booking.seats ?? booking.guest_count,
      capacity,
      expiresAt: now,
      now,
      status: "paid",
      resources,
    });
    converted = acquired ? "paid" : "no_inventory";
  }
  if (converted === "no_inventory") {
    return {
      kind: "paid_without_inventory",
      reason: "no_seat_at_payment",
      message: `Payment received for ${booking.booking_reference} (${booking.seats ?? booking.guest_count} seats, ${departure.date}) but the departure no longer has room.`,
    };
  }

  const summary = await departurePaidSummary(env, departure.id);
  const block = departureSaleBlock({
    departure,
    commercials: scheduled.commercials,
    runtime: workerRuntime(env),
    now,
    operating: summary.confirmedBookings > 0,
    allowUnapprovedPriceInTest: allowUnapprovedPriceInTest(env),
    ownerLaunch: launch,
  });
  if (!block) return null;
  if (block.code === "PAST_CUTOFF" || block.code === "PAST_DATE") {
    return {
      kind: "paid_after_checkout_closed",
      reason: `paid_after_cutoff:${block.code}`,
      message: `Payment for ${booking.booking_reference} completed after sales closed for ${departure.date} (${block.code}). Seats are held; confirm with the supplier or decline to refund.`,
    };
  }
  return {
    kind: "paid_departure_unavailable",
    reason: `departure_not_sellable:${block.code}`,
    message: `Payment for ${booking.booking_reference} completed but departure ${departure.date} is not on sale (${block.code}). Seats are held; confirm with the supplier or decline to refund.`,
  };
}

/**
 * Marks a booking paid. The lead passenger name entered at checkout is never replaced:
 * Stripe's customer_details.name is the cardholder, who is often someone else (or blank).
 * A payment that cannot be matched to a seat becomes action_required and raises an alert;
 * it is never silently dropped or auto-confirmed.
 */
export async function fulfillPaidBooking(
  env: FulfilEnv,
  booking: BookingRow,
  extras?: { paymentIntentId?: string | null; customerPhone?: string | null; customerEmail?: string | null },
  now = new Date(),
): Promise<BookingRow> {
  if (isPaidLifecycle(booking.status) && booking.payment_status === "paid") {
    return booking;
  }
  if (booking.status === "confirmed" || booking.status === "supplier_declined" || booking.status === "refunded") {
    return booking;
  }

  const problem = await secureSeatsForPayment(env, booking, now);

  await updateBookingState(env, booking.booking_reference, {
    status: problem ? "action_required" : statusAfterPaymentSuccess("request"),
    payment_status: "paid",
    stripe_payment_intent_id: extras?.paymentIntentId ?? null,
    customer_phone: nonEmpty(extras?.customerPhone),
    customer_email: nonEmpty(extras?.customerEmail)?.toLowerCase() ?? null,
    action_reason: problem ? problem.reason : null,
  });

  if (problem) {
    await raiseOpsAlert(env, {
      kind: problem.kind,
      severity: "critical",
      message: problem.message,
      dedupeKey: `${problem.kind}:${booking.booking_reference}`,
      bookingReference: booking.booking_reference,
      departureId: booking.departure_id,
      stripeObjectId: extras?.paymentIntentId ?? null,
    });
  }
  try {
    await notifyAllocationChanges(env);
  } catch (err) {
    console.error("allocation_notice_failed", String(err).slice(0, 200));
  }
  return (await getBookingByReference(env, booking.booking_reference)) ?? booking;
}

export async function resolveBookingFromSession(env: DbEnv, session: Stripe.Checkout.Session): Promise<BookingRow | null> {
  if (session.id) {
    const bySession = await getBookingByCheckoutSessionId(env, session.id);
    if (bySession) return bySession;
  }
  const ref = session.client_reference_id ?? session.metadata?.booking_ref ?? null;
  if (ref) return getBookingByReference(env, ref);
  return null;
}

export function sessionBelongsToThisSite(session: { metadata?: Stripe.Metadata | null }): boolean {
  return session.metadata?.destination === DESTINATION_ID;
}

export type FulfilOutcome =
  | { outcome: "not_paid" }
  | { outcome: "unmatched" }
  | { outcome: "fulfilled"; booking: BookingRow };

export async function fulfillCheckoutSession(
  env: FulfilEnv,
  session: Stripe.Checkout.Session,
  now = new Date(),
): Promise<FulfilOutcome> {
  if (session.payment_status !== "paid") return { outcome: "not_paid" };
  const booking = await resolveBookingFromSession(env, session);
  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
  if (!booking) {
    await raiseOpsAlert(env, {
      kind: "unmatched_payment",
      severity: "critical",
      message: `Stripe Checkout ${session.id} was paid (${session.amount_total ?? "?"} ${session.currency ?? ""}) but no booking matches it.`,
      dedupeKey: `unmatched_payment:${session.id}`,
      bookingReference: session.client_reference_id ?? session.metadata?.booking_ref ?? null,
      departureId: session.metadata?.departure_id ?? null,
      stripeObjectId: paymentIntentId ?? session.id,
    });
    return { outcome: "unmatched" };
  }
  const fulfilled = await fulfillPaidBooking(
    env,
    booking,
    {
      paymentIntentId,
      customerPhone: session.customer_details?.phone ?? null,
      customerEmail: session.customer_details?.email ?? null,
    },
    now,
  );
  return { outcome: "fulfilled", booking: fulfilled };
}

/** Checkout Session expired unpaid: release the seats and close the booking. */
export async function expireCheckoutSession(env: DbEnv, session: Stripe.Checkout.Session, now = new Date()): Promise<void> {
  const booking = await resolveBookingFromSession(env, session);
  if (!booking || booking.status !== "payment_pending") return;
  await releaseUnpaidHold(env, booking.booking_reference, "checkout_expired", now);
  await retireUnpaidBooking(env, booking.booking_reference, "cancelled", "checkout_expired");
}

export async function markPaymentFailedFromSession(env: DbEnv, session: Stripe.Checkout.Session): Promise<void> {
  const booking = await resolveBookingFromSession(env, session);
  if (!booking) return;
  if (isPaidLifecycle(booking.status) && booking.payment_status === "paid") return;
  await releaseUnpaidHold(env, booking.booking_reference, "async_payment_failed");
  await retireUnpaidBooking(env, booking.booking_reference, "payment_failed", "async_payment_failed");
}

/**
 * A card attempt failed inside Checkout. The session stays open so the customer can retry with
 * another card; the booking keeps its hold and only records the error.
 */
export async function recordPaymentAttemptFailure(env: FulfilEnv, intent: Stripe.PaymentIntent): Promise<void> {
  let booking = await getBookingByPaymentIntentId(env, intent.id);
  if (!booking && intent.metadata?.booking_ref) {
    booking = await getBookingByReference(env, intent.metadata.booking_ref);
  }
  const error = intent.last_payment_error;
  const summary = [error?.code, error?.decline_code].filter(Boolean).join(":") || "payment_failed";
  if (!booking) return;
  if (isPaidLifecycle(booking.status) && booking.payment_status === "paid") return;
  await updateBookingState(env, booking.booking_reference, {
    stripe_payment_intent_id: intent.id,
    last_payment_error: summary.slice(0, 200),
  });
  await raiseOpsAlert(env, {
    kind: "payment_failed",
    severity: "info",
    message: `Card attempt failed for ${booking.booking_reference} (${summary}). Checkout remains open for retry.`,
    dedupeKey: `payment_failed:${intent.id}:${summary}`,
    bookingReference: booking.booking_reference,
    departureId: booking.departure_id,
    stripeObjectId: intent.id,
  });
}

export async function markRefundedFromCharge(
  env: DbEnv,
  paymentIntentId: string,
  fullyRefunded: boolean,
): Promise<void> {
  const booking = await getBookingByPaymentIntentId(env, paymentIntentId);
  if (!booking) return;
  await updateBookingState(env, booking.booking_reference, {
    status: booking.status === "supplier_declined" ? "supplier_declined" : fullyRefunded ? "refunded" : booking.status,
    payment_status: fullyRefunded ? "refunded" : "refund_pending",
  });
  if (fullyRefunded) await releaseSeats(env, booking.booking_reference, "refunded");
}
