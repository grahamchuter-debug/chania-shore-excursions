/**
 * Actionable operations alerts, on top of the existing `ops_alert` log convention.
 *
 * Every alert is logged (Workers Observability). New warning/critical alerts are also stored in
 * D1 (ops_alerts, deduplicated) and queued as an internal email to OPS_ALERT_EMAIL through the
 * existing outbox. Raising an alert never throws into the caller.
 */
import { enqueueEmailOutbox } from "./db";

export type AlertSeverity = "info" | "warning" | "critical";

export type AlertKind =
  | "unmatched_payment"
  | "paid_without_inventory"
  | "paid_departure_unavailable"
  | "paid_after_checkout_closed"
  | "webhook_error"
  | "email_delivery_failed"
  | "payment_failed"
  | "minimum_not_met_at_cutoff"
  | "booking_fulfilment_failed"
  | "refund_failed"
  | "cutoff_reached_unconfirmed"
  | "vehicle_allocation_changed"
  | "sprinter_not_confirmed"
  | "below_minimum_warning"
  | "projected_loss"
  | "webhook_missed"
  | "late_payment_reacquired"
  | "supplier_departure_declined"
  | "supplier_alternative_proposed";

type AlertEnv = { DB: D1Database; OPS_ALERT_EMAIL?: string; PAYMENTS_MODE?: string };

export type OpsAlertInput = {
  kind: AlertKind;
  severity: AlertSeverity;
  message: string;
  dedupeKey: string;
  bookingReference?: string | null;
  departureId?: string | null;
  stripeObjectId?: string | null;
  detail?: Record<string, unknown>;
};

const NEXT_STEP: Partial<Record<AlertKind, string>> = {
  unmatched_payment:
    "A Stripe payment for this site has no matching booking. Find it in Stripe, then refund it or create the booking manually.",
  paid_without_inventory:
    "Payment succeeded but no seat was available. Ask the supplier for another vehicle, or decline the booking to refund in full.",
  paid_departure_unavailable:
    "Payment succeeded for a departure that is no longer on sale. Confirm with the supplier or decline to refund in full.",
  paid_after_checkout_closed:
    "Payment succeeded on a checkout that had already been closed. Check seats, then confirm or decline to refund.",
  webhook_error: "Stripe will retry the webhook. If this repeats, check the Worker logs and the booking in D1.",
  email_delivery_failed: "An email was not delivered. Retry from the outbox or contact the customer directly.",
  minimum_not_met_at_cutoff:
    "Minimum numbers were not reached by the cutoff. Either run the departure anyway (confirm each booking) or decline each booking, which refunds in full.",
  booking_fulfilment_failed: "Payment may be taken without the booking being marked paid. Check Stripe and D1.",
  refund_failed: "A refund could not be created. Refund manually in Stripe and record it.",
  vehicle_allocation_changed:
    "Update the vehicle on the supplier booking (6-seat minivan for 1–6, 10-seat Sprinter for 7–10). No supplier message is sent automatically.",
  sprinter_not_confirmed:
    "Get the 10-seat Sprinter confirmed in writing for this date, or decline the bookings that do not fit the 6-seat minivan (full refund). Never move to the 19-seat vehicle without customer consent.",
  below_minimum_warning:
    "Early warning only. Decide by the run/cancel point whether to run the departure anyway; if cancelled, decline each booking to refund in full.",
  projected_loss:
    "Early warning only. Review the departure economics; running at a loss is an owner decision.",
  webhook_missed:
    "The booking was reconciled from Stripe. Check Stripe → Developers → Webhooks for failed deliveries to the bookings endpoint and the Worker logs.",
  late_payment_reacquired:
    "No action needed if the seats look right: the payment arrived after the seat hold lapsed and the seats were still free, so they were secured.",
  supplier_departure_declined:
    "The supplier declined this departure. Offer the customer an alternative tour or issue a full refund. Do not treat the decline as an automatic refund.",
  supplier_alternative_proposed:
    "The supplier proposed a different arrangement. Review it with the customer before confirming or refunding.",
};

export async function raiseOpsAlert(env: AlertEnv, alert: OpsAlertInput): Promise<boolean> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  console.error(
    "ops_alert",
    JSON.stringify({
      kind: alert.kind,
      severity: alert.severity,
      reference: alert.bookingReference ?? null,
      departureId: alert.departureId ?? null,
      stripeObjectId: alert.stripeObjectId ?? null,
      message: alert.message,
    }),
  );
  try {
    const result = await env.DB.prepare(
      `INSERT INTO ops_alerts (id, kind, severity, booking_reference, departure_id, stripe_object_id, message, detail_json, dedupe_key, status, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL)
       ON CONFLICT(dedupe_key) DO NOTHING`,
    )
      .bind(
        id,
        alert.kind,
        alert.severity,
        alert.bookingReference ?? null,
        alert.departureId ?? null,
        alert.stripeObjectId ?? null,
        alert.message.slice(0, 500),
        alert.detail ? JSON.stringify(alert.detail).slice(0, 4000) : null,
        alert.dedupeKey.slice(0, 300),
        now,
      )
      .run();
    const inserted = (result.meta.changes ?? 0) > 0;
    if (inserted && alert.severity !== "info") {
      const to = (env.OPS_ALERT_EMAIL || "info@wowatour.com").trim();
      const lines = [
        `Alert: ${alert.kind} (${alert.severity})`,
        alert.message,
        alert.bookingReference ? `Booking reference: ${alert.bookingReference}` : "",
        alert.departureId ? `Departure: ${alert.departureId}` : "",
        alert.stripeObjectId ? `Stripe object: ${alert.stripeObjectId}` : "",
        `Payments mode: ${env.PAYMENTS_MODE ?? "unknown"}`,
        "",
        `Next step: ${NEXT_STEP[alert.kind] ?? "Investigate in the booking admin and Stripe."}`,
      ].filter((line, i, all) => line !== "" || all[i - 1] !== "");
      await enqueueEmailOutbox(env, {
        bookingReference: `ALERT-${id}`,
        kind: "ops_alert",
        payload: {
          to,
          subject: `[Chania bookings] ${alert.severity.toUpperCase()}: ${alert.kind}${alert.bookingReference ? ` — ${alert.bookingReference}` : ""}`,
          heading: "Chania booking alert",
          text: lines.join("\n"),
        },
      });
    }
    return inserted;
  } catch (err) {
    console.error("ops_alert_persist_failed", JSON.stringify({ kind: alert.kind, error: String(err).slice(0, 200) }));
    return false;
  }
}

export type OpsAlertRow = {
  id: string;
  kind: string;
  severity: AlertSeverity;
  booking_reference: string | null;
  departure_id: string | null;
  stripe_object_id: string | null;
  message: string;
  detail_json: string | null;
  dedupe_key: string;
  status: string;
  created_at: string;
  resolved_at: string | null;
};

export async function listOpenAlerts(env: { DB: D1Database }, limit = 100): Promise<OpsAlertRow[]> {
  const result = await env.DB.prepare(
    `SELECT * FROM ops_alerts WHERE status = 'open' ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(limit)
    .all<OpsAlertRow>();
  return result.results ?? [];
}
