/**
 * Admin: email delivery test (behind Cloudflare Access, like the rest of /admin). Works in any payments mode,
 * so the owner can prove production delivery before the live switch. It sends one internal message, always
 * to the Wow A Tour inbox (never a configurable or customer address), at most once per 10 minutes, and
 * records who sent it in operator_audit_log.
 */
import { includeTestDepartures } from "../catalogue";
import { enqueueEmailOutbox } from "../db";
import { WOW_A_TOUR_INBOX, deliverOutboxForBooking, emailDeliveryMode, emailSendingEnabled } from "../email";
import { recordOperatorAudit } from "../operator-tokens";
import { errorPage, escapeHtml, htmlPage, readForm } from "./admin";

export const EMAIL_TEST_PATH = "/admin/email-test";
export const EMAIL_TEST_INTERVAL_MS = 10 * 60 * 1000;

type OutboxRow = { booking_reference: string; status: string; attempts: number; last_error: string | null; provider_message_id: string | null; created_at: string; sent_at: string | null };

function environmentLabel(env: Env): "STAGING" | "PRODUCTION" {
  return includeTestDepartures(env) ? "STAGING" : "PRODUCTION";
}

/** Why a test cannot be sent right now, or null when it can. */
export function emailTestBlock(env: Env): string | null {
  if (emailDeliveryMode(env) === "sink") return "EMAIL_DELIVERY is \"sink\": nothing would leave the Worker. Set EMAIL_DELIVERY=cloudflare first.";
  if (!emailSendingEnabled(env)) return "EMAIL_SENDING_ENABLED is not \"true\".";
  if (emailDeliveryMode(env) === "cloudflare" && !env.EMAIL) return "The send_email binding EMAIL is missing.";
  return null;
}

async function recentTests(env: Env): Promise<OutboxRow[]> {
  return (
    (
      await env.DB.prepare(
        `SELECT booking_reference, status, attempts, last_error, provider_message_id, created_at, sent_at FROM email_outbox
         WHERE booking_reference LIKE 'EMAILTEST-%' ORDER BY created_at DESC LIMIT 5`,
      ).all<OutboxRow>()
    ).results ?? []
  );
}

export async function emailTestPage(env: Env, actor: string, notice: string | null = null): Promise<Response> {
  const block = emailTestBlock(env);
  const rows = await recentTests(env);
  const table = rows.length
    ? `<table><thead><tr><th>Reference</th><th>Status</th><th>Queued (UTC)</th><th>Sent</th><th>Provider id</th><th>Error</th></tr></thead><tbody>${rows
        .map(
          (r) => `<tr><td class="mono">${escapeHtml(r.booking_reference)}</td><td>${escapeHtml(r.status)}</td><td class="small">${escapeHtml(r.created_at)}</td><td class="small">${escapeHtml(r.sent_at ?? "")}</td><td class="mono small">${escapeHtml(r.provider_message_id ?? "")}</td><td class="small">${escapeHtml(r.last_error ?? "")}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<p class="muted">No test emails yet.</p>`;
  return htmlPage(
    "Email delivery test",
    `${notice ? `<div class="panel panel-ok">${escapeHtml(notice)}</div>` : ""}
    <div class="card">
      <div class="eyebrow">Chania booking admin · ${environmentLabel(env)}</div>
      <h1>Email delivery test</h1>
      <p class="muted">Sends one internal message to <strong>${escapeHtml(WOW_A_TOUR_INBOX)}</strong> through the configured provider (now: <strong>${escapeHtml(emailDeliveryMode(env))}</strong>, sending ${emailSendingEnabled(env) ? "enabled" : "disabled"}). No booking, customer or payment is involved. At most one test every 10 minutes. "Sent" means the provider accepted it; confirm receipt in the inbox.</p>
      ${
        block
          ? `<div class="panel panel-danger">${escapeHtml(block)}</div>`
          : `<form method="POST" action="${EMAIL_TEST_PATH}">
        <label class="small"><input type="checkbox" name="confirmSend" value="yes" required> Send one test email to ${escapeHtml(WOW_A_TOUR_INBOX)}</label>
        <div class="actions"><button class="btn btn-primary" type="submit">Send test email</button></div>
      </form>`
      }
    </div>
    <div class="card"><h2>Recent tests</h2>${table}</div>`,
    actor,
  );
}

export async function sendEmailTest(request: Request, env: Env, actor: string, now = new Date()): Promise<Response> {
  const form = await readForm(request);
  if (form.get("confirmSend") !== "yes") return errorPage("Confirmation required", "Tick the box to send the test email.", 400, actor);
  const block = emailTestBlock(env);
  if (block) return errorPage("Email test unavailable", block, 409, actor);
  const since = new Date(now.getTime() - EMAIL_TEST_INTERVAL_MS).toISOString();
  const recent = await env.DB.prepare(`SELECT COUNT(*) AS n FROM email_outbox WHERE booking_reference LIKE 'EMAILTEST-%' AND created_at > ?`)
    .bind(since)
    .first<{ n: number }>();
  if (Number(recent?.n ?? 0) > 0) return errorPage("Please wait", "A test email was sent in the last 10 minutes. Check the inbox before sending another.", 429, actor);

  const label = environmentLabel(env);
  const reference = `EMAILTEST-${crypto.randomUUID().slice(0, 8)}`;
  await enqueueEmailOutbox(env, {
    bookingReference: reference,
    kind: "ops_alert",
    payload: {
      to: WOW_A_TOUR_INBOX,
      subject: `[Chania bookings ${label}] Email delivery test ${reference}`,
      heading: `Chania bookings: ${label.toLowerCase()} email delivery test`,
      text: [
        `This is a test message from the ${label} Chania bookings Worker, sent from the admin by ${actor}.`,
        `Provider: ${emailDeliveryMode(env)}. Reference: ${reference}.`,
        "No booking, customer or payment is involved.",
      ].join("\n"),
    },
  });
  await deliverOutboxForBooking(env, reference);
  const row = await env.DB.prepare(`SELECT status, provider_message_id FROM email_outbox WHERE booking_reference = ?`)
    .bind(reference)
    .first<{ status: string; provider_message_id: string | null }>();
  await recordOperatorAudit(env, {
    bookingReference: reference,
    actionType: "email_test",
    result: row?.status ?? "unknown",
    source: "access",
    detail: `${label} test to ${WOW_A_TOUR_INBOX} via ${emailDeliveryMode(env)}`,
    actor,
  });
  const notice =
    row?.status === "sent"
      ? `Accepted by the provider: ${reference}. Now search the inbox for "${reference}" (Gmail: in:anywhere ${reference}).`
      : `Not sent (${row?.status ?? "unknown"}): ${reference}. See the table below and the Worker logs.`;
  return emailTestPage(env, actor, notice);
}
