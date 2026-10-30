/**
 * Seat-hold timing for Stripe Checkout.
 *
 * Stripe refuses a Checkout Session whose expires_at is less than 30 minutes away, so the session lives
 * 31 minutes (one minute of clock-skew margin). The seat hold outlives the session by a grace period
 * that covers a payment confirmed at the last moment (3D Secure finishing just before expiry) and webhook
 * delivery latency. Seats only count as taken while a hold is unexpired, so the grace is the only window
 * in which an abandoned checkout blocks a seat beyond the session itself.
 *
 * If a payment still completes after the hold lapsed, fulfilment re-acquires the seats when they are
 * free, and otherwise marks the booking action_required with a critical alert. Nothing is ever cancelled
 * or refunded automatically.
 */

export const CHECKOUT_SESSION_TTL_MS = 31 * 60_000;
export const DEFAULT_HOLD_GRACE_MS = 5 * 60_000;
const MIN_GRACE_MINUTES = 2;
const MAX_GRACE_MINUTES = 15;

export type HoldTimingEnv = {
  HOLD_GRACE_MINUTES?: string;
  PAYMENTS_MODE?: string;
  STAGING_TEST_DEPARTURES?: string;
  /**
   * STAGING TEST HOOK: hold lifetime in seconds (30–1800), shorter than the Checkout Session, so hold expiry
   * and payment-after-expiry can be exercised without waiting. Honoured only in Stripe TEST mode with TEST
   * departures enabled; ignored everywhere else.
   */
  STAGING_HOLD_TTL_SECONDS?: string;
};

export function holdGraceMs(env: HoldTimingEnv): number {
  const minutes = Number.parseInt(env.HOLD_GRACE_MINUTES ?? "", 10);
  if (!Number.isFinite(minutes)) return DEFAULT_HOLD_GRACE_MS;
  return Math.min(MAX_GRACE_MINUTES, Math.max(MIN_GRACE_MINUTES, minutes)) * 60_000;
}

export function stagingHoldTtlMs(env: HoldTimingEnv): number | null {
  if (String(env.PAYMENTS_MODE) !== "test" || env.STAGING_TEST_DEPARTURES !== "enabled") return null;
  const seconds = Number.parseInt(env.STAGING_HOLD_TTL_SECONDS ?? "", 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(1800, Math.max(30, seconds)) * 1000;
}

export function checkoutTimes(env: HoldTimingEnv, now: Date): { sessionExpiresAt: Date; holdExpiresAt: Date } {
  const sessionExpiresAt = new Date(now.getTime() + CHECKOUT_SESSION_TTL_MS);
  const stagingTtl = stagingHoldTtlMs(env);
  const holdExpiresAt = stagingTtl ? new Date(now.getTime() + stagingTtl) : new Date(sessionExpiresAt.getTime() + holdGraceMs(env));
  return { sessionExpiresAt, holdExpiresAt };
}
