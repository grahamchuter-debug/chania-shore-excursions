import type { BookingCustomer, GuestCounts } from "../../../shared/world-booking/types";

/**
 * Structural check for scheduled-departure booking bodies. Runs before the shared business
 * validators, which assume correctly typed fields and would otherwise throw.
 * The cruise date and ship are never taken from the browser: they come from the departure.
 */

const MAX_BODY_CHARS = 20_000;
const MAX_GUESTS_FIELD = 20;

export const ATTRIBUTION_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "gclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "fbclid",
] as const;

export type Attribution = Partial<Record<(typeof ATTRIBUTION_KEYS)[number], string>>;

export type ScheduledCheckoutInput = {
  productId: string;
  departureId: string;
  bookingSessionId: string;
  guests: GuestCounts;
  /** Age in whole years of each child (2–11), in any order. Length must equal guests.children. */
  childrenAges: number[];
  customer: BookingCustomer;
  acknowledgements: { request: boolean; minimumNumbers: boolean; admissionExcluded: boolean };
  clientDisplayedTotalCents?: number;
  attribution?: Attribution;
  /** Cloudflare Turnstile response token (only checked when TURNSTILE_MODE=enforce). Not part of the idempotency key. */
  turnstileToken?: string;
};

type Shape = { ok: true; body: ScheduledCheckoutInput } | { ok: false; field: string };

export type CheckoutInputResult = Shape | { ok: false; field: "body"; tooLarge: true };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown, max: number, required = false): value is string {
  if (typeof value !== "string" || value.length > max) return false;
  return !required || value.trim().length > 0;
}

function isOptionalText(value: unknown, max: number): boolean {
  return value === undefined || value === null || isText(value, max);
}

function isGuestCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_GUESTS_FIELD;
}

/** Keeps only known campaign keys with short, non-personal values. */
export function sanitizeAttribution(raw: unknown): Attribution {
  if (!isRecord(raw)) return {};
  const out: Attribution = {};
  for (const key of ATTRIBUTION_KEYS) {
    const value = raw[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim().slice(0, 100);
    if (!trimmed || trimmed.includes("@") || !/^[\w\-.~:+%/ ]+$/.test(trimmed)) continue;
    out[key] = trimmed;
  }
  return out;
}

export function checkCheckoutShape(raw: unknown): Shape {
  if (!isRecord(raw)) return { ok: false, field: "body" };

  if (!isText(raw.productId, 100, true)) return { ok: false, field: "productId" };
  if (!isText(raw.departureId, 100, true)) return { ok: false, field: "departureId" };
  if (!isText(raw.bookingSessionId, 200, true)) return { ok: false, field: "bookingSessionId" };

  const guests = raw.guests;
  if (!isRecord(guests)) return { ok: false, field: "guests" };
  for (const key of ["adults", "children", "infants"] as const) {
    if (!isGuestCount(guests[key])) return { ok: false, field: `guests.${key}` };
  }

  const ages = raw.childrenAges ?? [];
  if (!Array.isArray(ages) || ages.length > MAX_GUESTS_FIELD) return { ok: false, field: "childrenAges" };
  for (const age of ages) {
    if (typeof age !== "number" || !Number.isInteger(age) || age < 0 || age > 17) return { ok: false, field: "childrenAges" };
  }

  const customer = raw.customer;
  if (!isRecord(customer)) return { ok: false, field: "customer" };
  if (!isText(customer.name, 200)) return { ok: false, field: "customer.name" };
  if (!isText(customer.email, 254)) return { ok: false, field: "customer.email" };
  if (!isText(customer.phone, 50)) return { ok: false, field: "customer.phone" };
  if (!isOptionalText(customer.operationalNotes, 2000)) return { ok: false, field: "customer.operationalNotes" };

  const ack = raw.acknowledgements;
  if (!isRecord(ack)) return { ok: false, field: "acknowledgements" };
  for (const key of ["request", "minimumNumbers", "admissionExcluded"] as const) {
    if (typeof ack[key] !== "boolean") return { ok: false, field: `acknowledgements.${key}` };
  }

  const total = raw.clientDisplayedTotalCents;
  if (total !== undefined && total !== null && !(typeof total === "number" && Number.isInteger(total))) {
    return { ok: false, field: "clientDisplayedTotalCents" };
  }
  if (!isOptionalText(raw.turnstileToken, 2048)) return { ok: false, field: "turnstileToken" };

  return {
    ok: true,
    body: {
      productId: raw.productId,
      departureId: raw.departureId,
      bookingSessionId: raw.bookingSessionId,
      guests: { adults: guests.adults as number, children: guests.children as number, infants: guests.infants as number },
      childrenAges: ages as number[],
      customer: {
        name: customer.name as string,
        email: customer.email as string,
        phone: customer.phone as string,
        operationalNotes: (customer.operationalNotes as string | undefined) ?? undefined,
      },
      acknowledgements: {
        request: ack.request as boolean,
        minimumNumbers: ack.minimumNumbers as boolean,
        admissionExcluded: ack.admissionExcluded as boolean,
      },
      clientDisplayedTotalCents: (total as number | undefined) ?? undefined,
      attribution: sanitizeAttribution(raw.attribution),
      turnstileToken: typeof raw.turnstileToken === "string" ? raw.turnstileToken : undefined,
    },
  };
}

export async function readCheckoutInput(request: Request): Promise<CheckoutInputResult> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, field: "body" };
  }
  if (text.length > MAX_BODY_CHARS) return { ok: false, field: "body", tooLarge: true };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, field: "body" };
  }
  return checkCheckoutShape(raw);
}

export function invalidCheckoutInputBody(result: Extract<CheckoutInputResult, { ok: false }>) {
  return {
    status: "tooLarge" in result ? 413 : 400,
    body: {
      ok: false as const,
      code: "INVALID_BODY",
      message: "Invalid booking request. No payment was taken.",
      field: result.field,
    },
  };
}
