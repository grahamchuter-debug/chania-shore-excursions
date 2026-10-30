import { describe, expect, it } from "vitest";
import { liveReadinessGaps } from "../src/live-gate";
import { assertStripeLiveSecret, assertStripeTestSecret, isLiveStripeSecret } from "../src/stripe-guard";

describe("Stripe key guards", () => {
  it("accepts full or restricted keys only in their own mode", () => {
    expect(assertStripeTestSecret("sk_test_abc")).toBe("sk_test_abc");
    expect(assertStripeTestSecret("rk_test_abc")).toBe("rk_test_abc");
    expect(() => assertStripeTestSecret("sk_live_abc")).toThrow(/live Stripe secret/);
    expect(() => assertStripeTestSecret("rk_live_abc")).toThrow(/live Stripe secret/);
    expect(() => assertStripeTestSecret("pk_test_abc")).toThrow(/sk_test_ or rk_test_/);

    expect(assertStripeLiveSecret("sk_live_abc")).toBe("sk_live_abc");
    expect(assertStripeLiveSecret("rk_live_abc")).toBe("rk_live_abc");
    expect(() => assertStripeLiveSecret("sk_test_abc")).toThrow(/TEST Stripe secret/);
    expect(() => assertStripeLiveSecret("rk_test_abc")).toThrow(/TEST Stripe secret/);
    expect(() => assertStripeLiveSecret("pk_live_abc")).toThrow(/sk_live_ or rk_live_/);
    expect(isLiveStripeSecret("rk_live_abc")).toBe(true);
  });

  it("still reports the live code flag as a gap with a restricted live key", () => {
    const gaps = liveReadinessGaps({ PAYMENTS_MODE: "live", STRIPE_SECRET_KEY: "rk_live_abc", STRIPE_WEBHOOK_SECRET: "whsec_x" }, null);
    expect(gaps).toContain("live_code_flag");
    expect(gaps).not.toContain("stripe_live_secret");
  });
});
