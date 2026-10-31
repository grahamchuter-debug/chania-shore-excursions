/**
 * Transactional email: persist the booking first, enqueue an outbox row, then attempt send.
 * Send failure must never lose the booking or change payment state.
 *
 * EMAIL_DELIVERY selects the provider:
 *   "cloudflare"  Cloudflare Email Sending through the `send_email` binding EMAIL (same pattern as the
 *                 shared wowatour-enquiries Worker, which sends from enquiries@chaniashoreexcursions.com).
 *                 The binding's allowed_destination_addresses / allowed_sender_addresses are enforced by
 *                 Cloudflare as well, so staging can only ever reach the addresses listed there.
 *   "resend"      Resend HTTP API (RESEND_API_KEY), the sister-site pattern.
 *   "sink"        record the routed email as delivered without calling any provider.
 */
import { raiseOpsAlert } from "./alerts";
import type { EmailOutboxKind, EmailOutboxRow } from "./db";
import {
  claimEmailOutboxForSend,
  getRetryableEmailOutbox,
  markEmailOutboxFailed,
  markEmailOutboxSent,
} from "./db";

type EmailEnv = {
  /** Cloudflare Email Sending binding (send_email). Required when EMAIL_DELIVERY=cloudflare. */
  EMAIL?: SendEmail;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  EMAIL_FROM_NAME?: string;
  EMAIL_SENDING_ENABLED?: string;
  /** "cloudflare" | "resend" (default) | "sink". */
  EMAIL_DELIVERY?: string;
  /** Non-live only: comma-separated recipients that may receive mail as addressed. */
  EMAIL_RECIPIENT_ALLOWLIST?: string;
  /** Non-live only: where every other recipient's mail is redirected. */
  EMAIL_TEST_REDIRECT?: string;
  PAYMENTS_MODE?: string;
  OPS_ALERT_EMAIL?: string;
  DB: D1Database;
};

export const WOW_A_TOUR_INBOX = "info@wowatour.com";

export type RoutedRecipient = { to: string; redirectedFrom: string | null };

/** Log-safe form of an address: first character and domain only. */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf("@");
  return at > 0 ? `${address[0]}***${address.slice(at)}` : "***";
}

/**
 * Outside live payments, mail may only reach Wow A Tour-controlled addresses: anything not on
 * the allowlist is redirected to EMAIL_TEST_REDIRECT. Customers and suppliers are never emailed
 * from staging.
 */
export function routeRecipient(env: Pick<EmailEnv, "PAYMENTS_MODE" | "EMAIL_RECIPIENT_ALLOWLIST" | "EMAIL_TEST_REDIRECT">, to: string): RoutedRecipient {
  const address = to.trim().toLowerCase();
  if (String(env.PAYMENTS_MODE) === "live") return { to: address, redirectedFrom: null };
  const allow = (env.EMAIL_RECIPIENT_ALLOWLIST || WOW_A_TOUR_INBOX)
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (allow.includes(address)) return { to: address, redirectedFrom: null };
  const redirect = (env.EMAIL_TEST_REDIRECT || WOW_A_TOUR_INBOX).trim().toLowerCase();
  if (!allow.includes(redirect)) return { to: WOW_A_TOUR_INBOX, redirectedFrom: address };
  return { to: redirect, redirectedFrom: address };
}

export type EmailDeliveryMode = "cloudflare" | "resend" | "sink";

export function emailDeliveryMode(env: Pick<EmailEnv, "EMAIL_DELIVERY">): EmailDeliveryMode {
  if (env.EMAIL_DELIVERY === "sink") return "sink";
  if (env.EMAIL_DELIVERY === "cloudflare") return "cloudflare";
  return "resend";
}

function senderAddress(env: EmailEnv): { email: string; name: string } {
  const raw = (env.EMAIL_FROM ?? "").trim();
  if (!raw) throw new Error("EMAIL_FROM is required (verified sender address)");
  const bracketed = raw.match(/^(.*)<([^>]+)>\s*$/);
  if (bracketed) return { email: bracketed[2].trim(), name: bracketed[1].trim().replace(/^"|"$/g, "") };
  return { email: raw, name: (env.EMAIL_FROM_NAME ?? "Chania Shore Excursions").trim() };
}

/** Cloudflare Email Sending. Errors carry no addresses: only the error code or class name is kept. */
export async function sendViaCloudflare(
  env: EmailEnv,
  args: { to: string; subject: string; text: string; html: string },
): Promise<ProviderSendResult> {
  if (!env.EMAIL) return { accepted: false, error: "EMAIL send_email binding is not configured" };
  let from: { email: string; name: string };
  try {
    from = senderAddress(env);
  } catch (err) {
    return { accepted: false, error: String(err) };
  }
  try {
    const sent = await env.EMAIL.send({ from, to: args.to, subject: args.subject, text: args.text, html: args.html });
    return { accepted: true, messageId: sent?.messageId || `cloudflare:${crypto.randomUUID()}` };
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    const label = typeof code === "string" ? code : err instanceof Error ? `${err.name}: ${err.message}` : "send_failed";
    console.error(JSON.stringify({ email_provider_error: true, provider: "cloudflare", error: maskAddresses(label).slice(0, 200) }));
    return { accepted: false, error: `cloudflare: ${maskAddresses(label).slice(0, 300)}` };
  }
}

function maskAddresses(text: string): string {
  return text.replace(/[^\s<>"'@]+@[^\s<>"'@]+/g, (m) => maskEmail(m));
}

export type ProviderSendResult = { accepted: true; messageId: string } | { accepted: false; error: string };

export function emailSendingEnabled(env: { EMAIL_SENDING_ENABLED?: string }): boolean {
  return String(env.EMAIL_SENDING_ENABLED ?? "false") === "true";
}

/** Verified sister-site sender: bookings@notifications.wowatour.com */
export function formatEmailFrom(env: EmailEnv): string {
  const address = (env.EMAIL_FROM ?? "").trim();
  if (!address) {
    throw new Error("EMAIL_FROM is required (verified sender address)");
  }
  const name = (env.EMAIL_FROM_NAME ?? "Chania Shore Excursions").trim();
  if (address.includes("<")) return address;
  return `${name} <${address}>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderEmailHtml(heading: string, lines: string[]): string {
  const body = lines.map((line) => (line ? `<p style="margin:0 0 8px;">${escapeHtml(line)}</p>` : "<p style=\"margin:0 0 8px;\">&nbsp;</p>")).join("");
  return `<!DOCTYPE html>
<html><body style="font-family:system-ui,sans-serif;line-height:1.45;color:#111;">
  <h1 style="font-size:22px;margin:0 0 16px;">${escapeHtml(heading)}</h1>
  ${body}
</body></html>`;
}

export async function sendViaResend(
  env: EmailEnv,
  args: { to: string; subject: string; text: string; html: string },
): Promise<ProviderSendResult> {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    return { accepted: false, error: "RESEND_API_KEY is not configured" };
  }

  let from: string;
  try {
    from = formatEmailFrom(env);
  } catch (err) {
    return { accepted: false, error: String(err) };
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [args.to],
      subject: args.subject,
      text: args.text,
      html: args.html,
    }),
  });

  const body = (await response.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
    name?: string;
    error?: { message?: string };
  };

  if (!response.ok) {
    console.error(JSON.stringify({ email_provider_error: true, status: response.status }));
    const msg = body.error?.message || body.message || body.name || `Resend HTTP ${response.status}`;
    return { accepted: false, error: String(msg).slice(0, 400) };
  }

  if (!body.id) {
    return { accepted: false, error: "Resend accepted but returned no message id" };
  }

  return { accepted: true, messageId: body.id };
}

async function deliverOneRow(env: EmailEnv, row: EmailOutboxRow): Promise<void> {
  if (!emailSendingEnabled(env)) {
    console.info(
      JSON.stringify({
        email_deferred_sending_disabled: true,
        kind: row.kind,
        bookingReference: row.booking_reference,
      }),
    );
    return;
  }

  const claimed = await claimEmailOutboxForSend(env, row.id);
  if (!claimed) return;

  let payload: { to?: string; subject?: string; text?: string; html?: string; heading?: string };
  try {
    payload = JSON.parse(row.payload_json || "{}") as typeof payload;
  } catch {
    await markEmailOutboxFailed(env, row.id, "invalid_payload");
    return;
  }

  const to = payload.to?.trim();
  const subject = payload.subject?.trim();
  const text = payload.text ?? "";
  if (!to || !subject) {
    await markEmailOutboxFailed(env, row.id, "missing_to_or_subject");
    return;
  }

  const html = payload.html || renderEmailHtml(payload.heading || subject, text.split("\n"));
  const routed = routeRecipient(env, to);
  const routedSubject = routed.redirectedFrom ? `[STAGING → for ${routed.redirectedFrom}] ${subject}` : subject;

  try {
    if (emailDeliveryMode(env) === "sink") {
      const sinkId = `sink:${routed.to}:${crypto.randomUUID()}`;
      await markEmailOutboxSent(env, row.id, sinkId);
      console.info(
        JSON.stringify({
          email_sink: true,
          kind: row.kind,
          bookingReference: row.booking_reference,
          routedTo: maskEmail(routed.to),
          redirected: Boolean(routed.redirectedFrom),
          subject,
        }),
      );
      return;
    }
    const provider = emailDeliveryMode(env);
    const result =
      provider === "cloudflare"
        ? await sendViaCloudflare(env, { to: routed.to, subject: routedSubject, text, html })
        : await sendViaResend(env, { to: routed.to, subject: routedSubject, text, html });
    if (!result.accepted) {
      await markEmailOutboxFailed(env, row.id, result.error);
      await alertEmailFailure(env, row, result.error);
      return;
    }
    await markEmailOutboxSent(env, row.id, result.messageId);
    console.info(
      JSON.stringify({
        email_sent: true,
        provider,
        kind: row.kind,
        bookingReference: row.booking_reference,
        providerMessageId: result.messageId,
        redirected: Boolean(routed.redirectedFrom),
      }),
    );
  } catch (err) {
    await markEmailOutboxFailed(env, row.id, String(err));
    await alertEmailFailure(env, row, String(err));
  }
}

async function alertEmailFailure(env: EmailEnv, row: EmailOutboxRow, error: string): Promise<void> {
  if (row.kind === "ops_alert") {
    // An alert email cannot alert about itself; the log line is the record.
    console.error("ops_alert", JSON.stringify({ kind: "alert_email_failed", outboxId: row.id, error: error.slice(0, 200) }));
    return;
  }
  await raiseOpsAlert(env, {
    kind: "email_delivery_failed",
    severity: "warning",
    message: `Email "${row.kind}" was not delivered: ${error.slice(0, 200)}`,
    dedupeKey: `email_failed:${row.id}`,
    bookingReference: row.booking_reference,
  });
}

/** Retries every pending/failed outbox row (cron). */
export async function deliverPendingOutbox(env: EmailEnv): Promise<void> {
  const rows = await getRetryableEmailOutbox(env, null);
  for (const row of rows) {
    if (row.attempts >= 5) continue;
    await deliverOneRow(env, row);
  }
}

export async function deliverOutboxForBooking(env: EmailEnv, bookingReference: string): Promise<void> {
  const rows = await getRetryableEmailOutbox(env, bookingReference);
  for (const row of rows) {
    await deliverOneRow(env, row);
  }
}

export type { EmailOutboxKind };
