import { jsonResponse } from "../cors";
import { confirmBooking, declineBooking } from "../operator-actions";
import { includeTestDepartures } from "../catalogue";
import { enqueueEmailOutbox, retireUnpaidBooking } from "../db";
import { deliverOutboxForBooking, emailDeliveryMode, maskEmail } from "../email";
import { releaseUnpaidHold } from "../inventory";
import { createStripe } from "../stripe";

function operatorAllowed(request: Request, env: Env): boolean {
  if (String(env.PAYMENTS_MODE) === "live") return false;
  const expected = env.OPERATOR_TOKEN?.trim() || env.OPERATOR_TEST_TOKEN?.trim();
  if (!expected) return false;
  const header = request.headers.get("X-Chania-Operator-Token")?.trim();
  return Boolean(header && header === expected);
}

async function readBody(
  request: Request,
): Promise<{ reference: string | null; supplierReference: string | null; vehicle: string | null; largeVehicleConsent: boolean }> {
  const body = (await request.json().catch(() => null)) as {
    reference?: unknown;
    supplierReference?: unknown;
    vehicle?: unknown;
    largeVehicleConsent?: unknown;
  } | null;
  const reference = typeof body?.reference === "string" ? body.reference.trim() : "";
  const supplierReference = typeof body?.supplierReference === "string" ? body.supplierReference : null;
  const vehicle = typeof body?.vehicle === "string" ? body.vehicle : null;
  return { reference: reference || null, supplierReference, vehicle, largeVehicleConsent: body?.largeVehicleConsent === true };
}

export async function handleOperatorConfirm(request: Request, env: Env): Promise<Response> {
  if (!operatorAllowed(request, env)) {
    return jsonResponse({ ok: false, code: "OPERATOR_FORBIDDEN", message: "Operator confirm requires authentication." }, 403);
  }
  const { reference, supplierReference, vehicle, largeVehicleConsent } = await readBody(request);
  if (!reference) return jsonResponse({ ok: false, code: "REFERENCE", message: "Booking reference is required." }, 400);

  const result = await confirmBooking(env, reference, { source: "header" }, { supplierReference, vehicle, largeVehicleConsent });
  if (!result.ok) {
    return jsonResponse({ ok: false, code: result.code, message: result.message }, result.httpStatus);
  }
  return jsonResponse({
    ok: true,
    reference: result.reference,
    status: result.status,
    payment_status: result.payment_status,
    refunded: false,
    duplicate: result.duplicate ?? false,
  });
}

/**
 * STAGING TEST HOOK: releases unpaid holds on TEST departures (expiring their open Stripe TEST sessions)
 * so live API checks can clean up without waiting for holds to lapse. Refused unless Stripe TEST mode
 * with TEST departures enabled, and only with the operator token. Paid bookings are never touched.
 */
export async function handleReleaseTestHolds(request: Request, env: Env): Promise<Response> {
  if (String(env.PAYMENTS_MODE) !== "test" || !includeTestDepartures(env)) {
    return jsonResponse({ ok: false, code: "NOT_AVAILABLE", message: "Only available on staging (Stripe TEST mode)." }, 404);
  }
  if (!operatorAllowed(request, env)) {
    return jsonResponse({ ok: false, code: "OPERATOR_FORBIDDEN", message: "Requires the operator token." }, 403);
  }
  const rows = await env.DB.prepare(
    `SELECT b.booking_reference AS ref, b.stripe_checkout_session_id AS session_id
     FROM bookings b JOIN seat_holds h ON h.booking_reference = b.booking_reference
     WHERE b.status = 'payment_pending' AND h.status = 'held' AND b.departure_id LIKE 'TEST-%'
     LIMIT 200`,
  ).all<{ ref: string; session_id: string | null }>();
  let released = 0;
  let sessionsExpired = 0;
  const stripe = createStripe(env);
  for (const row of rows.results ?? []) {
    if (row.session_id) {
      try {
        const session = await stripe.checkout.sessions.retrieve(row.session_id);
        if (session.status === "complete") continue;
        if (session.status === "open") {
          await stripe.checkout.sessions.expire(session.id);
          sessionsExpired += 1;
        }
      } catch (err) {
        console.warn("release_test_hold_expire_failed", row.ref, String(err).slice(0, 120));
      }
    }
    if (await releaseUnpaidHold(env, row.ref, "staging_test_cleanup")) released += 1;
    await retireUnpaidBooking(env, row.ref, "cancelled", "staging_test_cleanup");
  }
  return jsonResponse({ ok: true, released, sessionsExpired });
}

/**
 * STAGING TEST HOOK: queues one internal test email to OPS_ALERT_EMAIL and delivers it through the
 * configured provider, returning the outbox outcome. Stripe TEST mode with TEST departures only.
 */
export async function handleTestEmail(request: Request, env: Env): Promise<Response> {
  if (String(env.PAYMENTS_MODE) !== "test" || !includeTestDepartures(env)) {
    return jsonResponse({ ok: false, code: "NOT_AVAILABLE", message: "Only available on staging (Stripe TEST mode)." }, 404);
  }
  if (!operatorAllowed(request, env)) {
    return jsonResponse({ ok: false, code: "OPERATOR_FORBIDDEN", message: "Requires the operator token." }, 403);
  }
  const reference = `EMAILTEST-${crypto.randomUUID().slice(0, 8)}`;
  const to = (env.OPS_ALERT_EMAIL || "info@wowatour.com").trim();
  await enqueueEmailOutbox(env, {
    bookingReference: reference,
    kind: "ops_alert",
    payload: {
      to,
      subject: `[Chania bookings STAGING] Email delivery test ${reference}`,
      heading: "Chania bookings: staging email delivery test",
      text: [
        "This is a test message from the STAGING Chania bookings Worker (Stripe TEST mode).",
        `Provider: ${emailDeliveryMode(env)}. Reference: ${reference}.`,
        "No booking, customer or payment is involved. Please reply to the developer or tell the owner that it arrived.",
      ].join("\n"),
    },
  });
  await deliverOutboxForBooking(env, reference);
  const row = await env.DB.prepare(`SELECT status, attempts, last_error, provider_message_id, sent_at FROM email_outbox WHERE booking_reference = ?`)
    .bind(reference)
    .first<{ status: string; attempts: number; last_error: string | null; provider_message_id: string | null; sent_at: string | null }>();
  return jsonResponse({ ok: row?.status === "sent", reference, provider: emailDeliveryMode(env), to: maskEmail(to), outbox: row });
}

export async function handleOperatorDecline(request: Request, env: Env): Promise<Response> {
  if (!operatorAllowed(request, env)) {
    return jsonResponse({ ok: false, code: "OPERATOR_FORBIDDEN", message: "Operator decline requires authentication." }, 403);
  }
  const { reference } = await readBody(request);
  if (!reference) return jsonResponse({ ok: false, code: "REFERENCE", message: "Booking reference is required." }, 400);

  const result = await declineBooking(env, reference, { source: "header" });
  if (!result.ok) {
    return jsonResponse({ ok: false, code: result.code, message: result.message }, result.httpStatus);
  }
  return jsonResponse({
    ok: true,
    reference: result.reference,
    status: result.status,
    payment_status: result.payment_status,
    refundId: result.refundId,
    refundStatus: result.refundStatus,
    refunded: result.refunded,
    amountRefundedCents: result.amountRefundedCents,
    duplicate: result.duplicate ?? false,
  });
}
