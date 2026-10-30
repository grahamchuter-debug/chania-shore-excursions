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

/** The one product sold online. Prices and departures come from the bookings API, not the bundle. */
export const APTERA_BOOKING = {
  productId: "ancient-aptera-chania-old-town",
  excursionSlug: "ancient-aptera-excursion",
  title: "Ancient Aptera & Chania Old Town Shore Excursion",
  bookingPath: "/book/ancient-aptera-chania-old-town/",
  receivedPath: "/book/ancient-aptera-chania-old-town/received/",
} as const;

export const BOOKING_SLUGS = ["ancient-aptera-chania-old-town"] as const;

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
