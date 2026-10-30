/**
 * Per-session Stripe Checkout settings that would otherwise come from account-wide defaults.
 *
 * STRIPE_ADAPTIVE_PRICING: "off" (default) charges in EUR only — no Stripe-converted local-currency
 *   price (which adds a 2–4% conversion fee for the customer). "account_default" leaves the
 *   Dashboard setting in charge.
 * STRIPE_STATEMENT_DESCRIPTOR_SUFFIX: optional card-statement suffix (e.g. "CHANIA"). Stripe appends it to
 *   the account's shortened descriptor prefix as "PREFIX* SUFFIX" (max 22 characters in total). With
 *   no prefix set on the account, Stripe truncates the full descriptor to 10 characters first, so only
 *   enable this after the account prefix has been set.
 */

/** Room left for a suffix after the longest prefix we would set ("WOWATOUR", 8) plus "* " (2). */
export const MAX_DESCRIPTOR_SUFFIX_LENGTH = 12;

type SessionOptionsEnv = { STRIPE_ADAPTIVE_PRICING?: string; STRIPE_STATEMENT_DESCRIPTOR_SUFFIX?: string };

export type CheckoutSessionOverrides = {
  adaptivePricing: { enabled: false } | null;
  statementDescriptorSuffix: string | null;
};

export function validDescriptorSuffix(raw: string | undefined): string | null {
  const value = raw?.trim().toUpperCase() ?? "";
  if (!value) return null;
  if (value.length > MAX_DESCRIPTOR_SUFFIX_LENGTH) return null;
  if (!/^[A-Z0-9 .\-]+$/.test(value) || !/[A-Z]/.test(value)) return null;
  return value;
}

export function checkoutSessionOverrides(env: SessionOptionsEnv): CheckoutSessionOverrides {
  const adaptive = (env.STRIPE_ADAPTIVE_PRICING ?? "off").trim().toLowerCase();
  const rawSuffix = env.STRIPE_STATEMENT_DESCRIPTOR_SUFFIX;
  const suffix = validDescriptorSuffix(rawSuffix);
  if (rawSuffix?.trim() && !suffix) {
    console.warn("statement_descriptor_suffix_ignored", JSON.stringify({ length: rawSuffix.trim().length }));
  }
  return {
    adaptivePricing: adaptive === "account_default" ? null : { enabled: false },
    statementDescriptorSuffix: suffix,
  };
}
