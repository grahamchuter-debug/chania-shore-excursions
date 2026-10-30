/**
 * Checkout abuse protection. Two layers, both server-side:
 *
 * 1. Workers Rate Limiting bindings (RL_AVAILABILITY_IP, RL_CHECKOUT_IP, RL_CHECKOUT_EMAIL): cheap burst
 *    limits per Cloudflare location, keyed by keyed hashes. When a binding is missing (unit tests, a config
 *    without it) or errors, that layer allows the request and the D1 layer still applies.
 * 2. D1 caps, checked only when a request would create a NEW seat hold (an idempotent retry that reuses
 *    an open Checkout Session never counts): checkout holds created per hour per connection and per email,
 *    concurrent unpaid holds per connection and per email, and unpaid seats one connection may hold on a
 *    single departure. Holds from the same browser booking session are excluded, because a new checkout
 *    replaces them.
 *
 * Limits are sized so one family (a single booking of up to 10 seats), card-decline retries inside
 * Stripe Checkout, the back button and several families behind one ship or hotel connection all pass.
 * The Stripe webhook never goes through this module.
 */
import { jsonResponse } from "./cors";

export type AbuseEnv = {
  DB: D1Database;
  RL_AVAILABILITY_IP?: RateLimit;
  RL_CHECKOUT_IP?: RateLimit;
  RL_CHECKOUT_EMAIL?: RateLimit;
  /** HMAC key for the IP / email hashes (secret). Without it the hashes are still keyed, with a fixed key. */
  RATE_LIMIT_SALT?: string;
  /** "enforce" (default) | "off". "off" is honoured only outside live payments. */
  ABUSE_PROTECTION?: string;
  CHECKOUT_LIMIT_IP_HOURLY?: string;
  CHECKOUT_LIMIT_EMAIL_HOURLY?: string;
  MAX_ACTIVE_HOLDS_PER_IP?: string;
  MAX_ACTIVE_HOLDS_PER_EMAIL?: string;
  MAX_HELD_SEATS_PER_IP_PER_DEPARTURE?: string;
  PAYMENTS_MODE?: string;
};

export const ABUSE_DEFAULTS = {
  checkoutPerIpHourly: 20,
  checkoutPerEmailHourly: 10,
  activeHoldsPerIp: 4,
  activeHoldsPerEmail: 2,
  heldSeatsPerIpPerDeparture: 10,
} as const;

/** Technical abuse data (hashes and counters) is deleted after this. */
export const ABUSE_DATA_TTL_MS = 48 * 60 * 60_000;

const FALLBACK_KEY = "chania-bookings-abuse-guard";

export function abuseProtectionEnabled(env: Pick<AbuseEnv, "ABUSE_PROTECTION" | "PAYMENTS_MODE">): boolean {
  if (String(env.PAYMENTS_MODE) === "live") return true;
  return (env.ABUSE_PROTECTION ?? "enforce").trim().toLowerCase() !== "off";
}

function intSetting(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function abuseLimits(env: AbuseEnv) {
  return {
    checkoutPerIpHourly: intSetting(env.CHECKOUT_LIMIT_IP_HOURLY, ABUSE_DEFAULTS.checkoutPerIpHourly, 5, 500),
    checkoutPerEmailHourly: intSetting(env.CHECKOUT_LIMIT_EMAIL_HOURLY, ABUSE_DEFAULTS.checkoutPerEmailHourly, 3, 200),
    activeHoldsPerIp: intSetting(env.MAX_ACTIVE_HOLDS_PER_IP, ABUSE_DEFAULTS.activeHoldsPerIp, 2, 100),
    activeHoldsPerEmail: intSetting(env.MAX_ACTIVE_HOLDS_PER_EMAIL, ABUSE_DEFAULTS.activeHoldsPerEmail, 1, 20),
    // Never below one full booking (10 seats), so a single family is never refused.
    heldSeatsPerIpPerDeparture: intSetting(env.MAX_HELD_SEATS_PER_IP_PER_DEPARTURE, ABUSE_DEFAULTS.heldSeatsPerIpPerDeparture, 10, 100),
  };
}

export function clientIp(request: Request): string | null {
  const ip = request.headers.get("CF-Connecting-IP")?.trim();
  return ip ? ip.slice(0, 64) : null;
}

async function hmacHex(key: string, value: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(value));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export async function identifierHash(env: Pick<AbuseEnv, "RATE_LIMIT_SALT">, kind: "ip" | "email", value: string | null): Promise<string | null> {
  const normalised = value?.trim().toLowerCase();
  if (!normalised) return null;
  return hmacHex(env.RATE_LIMIT_SALT?.trim() || FALLBACK_KEY, `${kind}:${normalised}`);
}

export type AbuseBlock = { code: "RATE_LIMITED" | "TOO_MANY_HOLDS"; message: string; retryAfterSeconds: number };

const BURST_MESSAGE = "Too many booking attempts from your connection in a short time. Please wait a minute and try again. No payment was taken.";

export function abuseResponse(block: AbuseBlock): Response {
  const response = jsonResponse({ ok: false, code: block.code, message: block.message }, 429);
  response.headers.set("retry-after", String(block.retryAfterSeconds));
  return response;
}

async function underBurstLimit(binding: RateLimit | undefined, key: string | null, label: string): Promise<boolean> {
  if (!binding || !key) return true;
  try {
    const { success } = await binding.limit({ key });
    return success;
  } catch (err) {
    console.warn("rate_limit_binding_error", JSON.stringify({ binding: label, error: String(err).slice(0, 120) }));
    return true;
  }
}

/** Availability is read-only but runs several D1 queries per call: a generous per-connection burst limit. */
export async function availabilityBurstBlock(request: Request, env: AbuseEnv): Promise<AbuseBlock | null> {
  if (!abuseProtectionEnabled(env)) return null;
  const ipHash = await identifierHash(env, "ip", clientIp(request));
  if (await underBurstLimit(env.RL_AVAILABILITY_IP, ipHash && `availability:${ipHash}`, "RL_AVAILABILITY_IP")) return null;
  console.warn(JSON.stringify({ rate_limited: true, route: "availability", layer: "binding" }));
  return { code: "RATE_LIMITED", message: "Too many requests from your connection. Please wait a minute and try again.", retryAfterSeconds: 60 };
}

export type CheckoutClient = { ipHash: string | null; emailHash: string | null };

export async function checkoutClient(request: Request, env: AbuseEnv, email: string): Promise<CheckoutClient> {
  return { ipHash: await identifierHash(env, "ip", clientIp(request)), emailHash: await identifierHash(env, "email", email) };
}

/** Burst limits on every checkout POST, before any Stripe or D1 write. */
export async function checkoutBurstBlock(env: AbuseEnv, client: CheckoutClient): Promise<AbuseBlock | null> {
  if (!abuseProtectionEnabled(env)) return null;
  const ipOk = await underBurstLimit(env.RL_CHECKOUT_IP, client.ipHash && `checkout-ip:${client.ipHash}`, "RL_CHECKOUT_IP");
  const emailOk = ipOk && (await underBurstLimit(env.RL_CHECKOUT_EMAIL, client.emailHash && `checkout-email:${client.emailHash}`, "RL_CHECKOUT_EMAIL"));
  if (ipOk && emailOk) return null;
  console.warn(JSON.stringify({ rate_limited: true, route: "checkout", layer: "binding", key: ipOk ? "email" : "ip" }));
  return { code: "RATE_LIMITED", message: BURST_MESSAGE, retryAfterSeconds: 60 };
}

async function count(env: AbuseEnv, sql: string, ...params: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...params).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

const ACTIVE_HOLD_JOIN = `FROM checkout_clients c
  JOIN seat_holds h ON h.booking_reference = c.booking_reference
  WHERE h.status = 'held' AND h.expires_at > ?1 AND c.booking_session_id <> ?2`;

/**
 * D1 caps for a request that would create a new hold. `bookingSessionId` holds are excluded (they are
 * about to be replaced), so a customer changing their party or date is never blocked by their own hold.
 */
export async function newHoldBlock(
  env: AbuseEnv,
  client: CheckoutClient,
  args: { departureId: string; seats: number; bookingSessionId: string; now: Date },
): Promise<AbuseBlock | null> {
  if (!abuseProtectionEnabled(env)) return null;
  const limits = abuseLimits(env);
  const nowIso = args.now.toISOString();
  const hourAgo = new Date(args.now.getTime() - 60 * 60_000).toISOString();
  const tooMany = (reason: string): AbuseBlock => {
    console.warn(JSON.stringify({ rate_limited: true, route: "checkout", layer: "d1", reason }));
    return {
      code: "TOO_MANY_HOLDS",
      message:
        "There are already several unfinished checkouts from your connection or email address. Please finish or close them (unpaid checkouts expire within about 35 minutes), or send us an enquiry. No payment was taken.",
      retryAfterSeconds: 300,
    };
  };

  if (client.ipHash) {
    const hourly = await count(env, `SELECT COUNT(*) AS n FROM checkout_attempts WHERE ip_hash = ? AND created_at > ? AND outcome = 'created'`, client.ipHash, hourAgo);
    if (hourly >= limits.checkoutPerIpHourly) {
      console.warn(JSON.stringify({ rate_limited: true, route: "checkout", layer: "d1", reason: "ip_hourly" }));
      return { code: "RATE_LIMITED", message: "Too many booking attempts from your connection this hour. Please try again later or send us an enquiry. No payment was taken.", retryAfterSeconds: 900 };
    }
    const active = await count(env, `SELECT COUNT(*) AS n ${ACTIVE_HOLD_JOIN} AND c.ip_hash = ?3`, nowIso, args.bookingSessionId, client.ipHash);
    if (active >= limits.activeHoldsPerIp) return tooMany("ip_active_holds");
    const seatsHere = await count(
      env,
      `SELECT COALESCE(SUM(h.seats), 0) AS n ${ACTIVE_HOLD_JOIN} AND c.ip_hash = ?3 AND c.departure_id = ?4`,
      nowIso,
      args.bookingSessionId,
      client.ipHash,
      args.departureId,
    );
    if (seatsHere + args.seats > limits.heldSeatsPerIpPerDeparture) return tooMany("ip_departure_share");
  }
  if (client.emailHash) {
    const hourly = await count(env, `SELECT COUNT(*) AS n FROM checkout_attempts WHERE email_hash = ? AND created_at > ? AND outcome = 'created'`, client.emailHash, hourAgo);
    if (hourly >= limits.checkoutPerEmailHourly) {
      console.warn(JSON.stringify({ rate_limited: true, route: "checkout", layer: "d1", reason: "email_hourly" }));
      return { code: "RATE_LIMITED", message: "Too many booking attempts for this email address this hour. Please try again later or send us an enquiry. No payment was taken.", retryAfterSeconds: 900 };
    }
    const active = await count(env, `SELECT COUNT(*) AS n ${ACTIVE_HOLD_JOIN} AND c.email_hash = ?3`, nowIso, args.bookingSessionId, client.emailHash);
    if (active >= limits.activeHoldsPerEmail) return tooMany("email_active_holds");
  }
  return null;
}

export type AttemptOutcome = "created" | "reused" | "refused_rate" | "refused_holds" | "refused_turnstile" | "sold_out";

export async function recordCheckoutAttempt(
  env: AbuseEnv,
  client: CheckoutClient,
  args: { departureId: string | null; outcome: AttemptOutcome; now: Date },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO checkout_attempts (id, ip_hash, email_hash, departure_id, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), client.ipHash, client.emailHash, args.departureId, args.outcome, args.now.toISOString())
      .run();
  } catch (err) {
    console.warn("checkout_attempt_record_failed", String(err).slice(0, 120));
  }
}

export async function recordCheckoutClient(
  env: AbuseEnv,
  client: CheckoutClient,
  args: { bookingReference: string; bookingSessionId: string; departureId: string; now: Date },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO checkout_clients (booking_reference, booking_session_id, departure_id, ip_hash, email_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(args.bookingReference, args.bookingSessionId, args.departureId, client.ipHash, client.emailHash, args.now.toISOString())
      .run();
  } catch (err) {
    console.warn("checkout_client_record_failed", String(err).slice(0, 120));
  }
}

/** Cron: technical abuse data only. Bookings, holds and payments are never touched. */
export async function purgeAbuseData(env: Pick<AbuseEnv, "DB">, now = new Date()): Promise<{ attempts: number; clients: number }> {
  const cutoff = new Date(now.getTime() - ABUSE_DATA_TTL_MS).toISOString();
  const [attempts, clients] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM checkout_attempts WHERE created_at < ?`).bind(cutoff),
    env.DB.prepare(`DELETE FROM checkout_clients WHERE created_at < ?`).bind(cutoff),
  ]);
  return { attempts: attempts?.meta.changes ?? 0, clients: clients?.meta.changes ?? 0 };
}
