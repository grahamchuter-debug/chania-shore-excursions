/**
 * Online booking switch for the site build. Defaults to "off": production builds render no
 * booking UI at all, and the protected Ancient Aptera page is unchanged.
 * "test" is only possible in a staging build (next.config.ts refuses it otherwise).
 */
export type BookingRuntime = "off" | "test" | "live";

function parseRuntime(raw: string | undefined): BookingRuntime {
  return raw === "test" || raw === "live" ? raw : "off";
}

export const BOOKING_RUNTIME: BookingRuntime = parseRuntime(process.env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME);

export const BOOKINGS_API_URL = (process.env.NEXT_PUBLIC_BOOKINGS_API_URL ?? "").replace(/\/$/, "");

export const bookingEnabled = BOOKING_RUNTIME !== "off" && BOOKINGS_API_URL !== "";

/** Cloudflare Turnstile site key (public). Empty: no widget, and the Worker must have TURNSTILE_MODE=off. */
export const TURNSTILE_SITE_KEY = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "").trim();

/**
 * Products sold online (definitions in booking-products.ts, imported by server components only so
 * product names and draft slugs never reach client bundles). Prices, departures, age bands and
 * inclusions come from the bookings API. `draft` products have no published page: their page exists
 * only in booking builds.
 */
export type BookingProductRef = {
  productId: string;
  excursionSlug: string;
  excursionPath: string;
  title: string;
  subtitle: string;
  description: string;
  bookingPath: string;
  receivedPath: string;
  draft: boolean;
};

export const ATTRIBUTION_PARAMS = [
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

/** Campaign parameters from the current URL only; nothing is stored. */
export function attributionFrom(search: string): Record<string, string> {
  const params = new URLSearchParams(search);
  const out: Record<string, string> = {};
  for (const key of ATTRIBUTION_PARAMS) {
    const value = params.get(key)?.trim();
    if (value && value.length <= 100 && !value.includes("@")) out[key] = value;
  }
  return out;
}

/** Appends the current page's campaign parameters to an internal link. */
export function withAttribution(path: string, search: string): string {
  const attribution = attributionFrom(search);
  const query = new URLSearchParams(attribution).toString();
  if (!query) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${query}`;
}
