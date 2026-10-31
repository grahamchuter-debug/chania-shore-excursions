/**
 * Cloudflare Turnstile on checkout creation (server-side Siteverify), behind TURNSTILE_MODE.
 *
 *   TURNSTILE_MODE        "off" (default) | "enforce"
 *   TURNSTILE_SECRET_KEY  secret. Staging uses Cloudflare's published dummy secrets (always-pass
 *                         1x0000000000000000000000000000000AA, always-fail 2x0000000000000000000000000000000AA);
 *                         live payments refuse them.
 *   TURNSTILE_EXPECTED_HOSTNAMES  optional comma-separated list; when set, the hostname Siteverify reports
 *                         must be one of them.
 *
 * The widget renders with action "checkout"; a real secret must get that action back. Cloudflare's dummy
 * secrets report no action (and hostname example.com), so only they skip the action check.
 *
 * Only a request that would create a new hold is verified (an idempotent retry reuses its session).
 * Siteverify being unreachable or slower than SITEVERIFY_TIMEOUT_MS fails closed: no hold, no Checkout
 * Session, "no payment was taken". Tokens are single use (Siteverify answers timeout-or-duplicate).
 */

export type TurnstileEnv = {
  TURNSTILE_MODE?: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_EXPECTED_HOSTNAMES?: string;
  PAYMENTS_MODE?: string;
};

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const SITEVERIFY_TIMEOUT_MS = 5000;
export const TURNSTILE_ACTION = "checkout";

/** Cloudflare's published test secrets (developers.cloudflare.com/turnstile/troubleshooting/testing/). */
const DUMMY_SECRET = /^[123]x0+AA$/;

export type TurnstileOutcome = { ok: true } | { ok: false; code: "TURNSTILE_FAILED" | "TURNSTILE_UNAVAILABLE"; reason: string };

export function turnstileEnforced(env: TurnstileEnv): boolean {
  return (env.TURNSTILE_MODE ?? "off").trim().toLowerCase() === "enforce";
}

type SiteverifyResponse = { success?: boolean; "error-codes"?: string[]; hostname?: string; action?: string };

export async function verifyTurnstile(
  env: TurnstileEnv,
  token: string | null | undefined,
  remoteIp: string | null,
  fetcher: typeof fetch = fetch,
  timeoutMs: number = SITEVERIFY_TIMEOUT_MS,
): Promise<TurnstileOutcome> {
  if (!turnstileEnforced(env)) return { ok: true };
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return { ok: false, code: "TURNSTILE_UNAVAILABLE", reason: "secret_missing" };
  if (String(env.PAYMENTS_MODE) === "live" && DUMMY_SECRET.test(secret)) {
    return { ok: false, code: "TURNSTILE_UNAVAILABLE", reason: "test_secret_in_live" };
  }
  if (!token || token.length > 2048) return { ok: false, code: "TURNSTILE_FAILED", reason: "missing_token" };

  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (remoteIp) form.append("remoteip", remoteIp);
  form.append("idempotency_key", crypto.randomUUID());

  let outcome: SiteverifyResponse | null;
  try {
    const res = await fetcher(SITEVERIFY_URL, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
    outcome = (await res.json().catch(() => null)) as SiteverifyResponse | null;
    if (!res.ok && !outcome) return { ok: false, code: "TURNSTILE_UNAVAILABLE", reason: `http_${res.status}` };
  } catch (err) {
    console.warn("turnstile_siteverify_unreachable", String(err).slice(0, 120));
    return { ok: false, code: "TURNSTILE_UNAVAILABLE", reason: "unreachable" };
  }
  if (outcome?.success !== true) {
    return { ok: false, code: "TURNSTILE_FAILED", reason: (outcome?.["error-codes"] ?? ["rejected"]).join(",").slice(0, 80) };
  }
  const hostnames = (env.TURNSTILE_EXPECTED_HOSTNAMES ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (hostnames.length && !hostnames.includes((outcome.hostname ?? "").toLowerCase())) {
    return { ok: false, code: "TURNSTILE_FAILED", reason: "hostname_mismatch" };
  }
  if (!DUMMY_SECRET.test(secret) && outcome.action !== TURNSTILE_ACTION) {
    return { ok: false, code: "TURNSTILE_FAILED", reason: "action_mismatch" };
  }
  return { ok: true };
}
