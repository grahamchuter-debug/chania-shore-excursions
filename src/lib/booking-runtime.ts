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

/**
 * Products sold online. Prices, departures, age bands and inclusions come from the bookings API,
 * not the bundle. `draft` products have no published page: their page exists only in booking builds.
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

function product(productId: string, excursionSlug: string, title: string, subtitle: string, description: string, draft = false): BookingProductRef {
  return {
    productId,
    excursionSlug,
    excursionPath: `/shore-excursions/${excursionSlug}/`,
    title,
    subtitle,
    description,
    bookingPath: `/book/${productId}/`,
    receivedPath: `/book/${productId}/received/`,
    draft,
  };
}

export const APTERA_BOOKING = product(
  "ancient-aptera-chania-old-town",
  "ancient-aptera-excursion",
  "Ancient Aptera & Chania Old Town Shore Excursion",
  "Guided small group · maximum 10 passengers · from Souda Cruise Port",
  "Secure booking page for the Ancient Aptera & Chania Old Town small-group shore excursion from Souda Cruise Port.",
);

export const AGIA_TRIADA_BOOKING = product(
  "agia-triada-prophet-elias-old-town",
  "agia-triada-monastery-and-chania",
  "Agia Triada Monastery, Prophet Elias & Chania Old Town Shore Excursion",
  "Guided small group · maximum 10 passengers · selected Tuesdays from Souda Cruise Port",
  "Secure booking page for the Agia Triada Monastery, Prophet Elias viewpoint and Chania Old Town small-group shore excursion from Souda Cruise Port.",
);

export const FALASSARNA_BOOKING = product(
  "falassarna-honey-olive-oil-wine",
  "falassarna-beach-honey-olive-oil-wine",
  "Falassarna Beach, Honey, Olive Oil & Wine Shore Excursion",
  "Small group with an English-speaking driver · maximum 10 passengers · long port calls only",
  "Secure booking page for the Falassarna beach, honey, olive oil and wine small-group shore excursion from Souda Cruise Port.",
  true,
);

export const BOOKING_PRODUCTS: readonly BookingProductRef[] = [APTERA_BOOKING, AGIA_TRIADA_BOOKING, FALASSARNA_BOOKING];

export const BOOKING_SLUGS = BOOKING_PRODUCTS.map((p) => p.productId);

export function bookingProductBySlug(slug: string): BookingProductRef | undefined {
  return BOOKING_PRODUCTS.find((p) => p.productId === slug);
}

/** The online-booking product attached to a published excursion page, if any. */
export function bookingProductForExcursion(excursionSlug: string): BookingProductRef | undefined {
  return BOOKING_PRODUCTS.find((p) => !p.draft && p.excursionSlug === excursionSlug);
}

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
