/**
 * Online booking products. Import from server components only: client components receive a product
 * as a prop, so product names and draft slugs stay out of client JavaScript.
 */
import type { BookingProductRef } from "@/lib/booking-runtime";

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

const ALL_BOOKING_PRODUCTS: readonly BookingProductRef[] = [APTERA_BOOKING, AGIA_TRIADA_BOOKING, FALASSARNA_BOOKING];

/**
 * A live build sells only the owner-approved products in CHANIA_BOOKING_LIVE_PRODUCTS (validated, with the
 * approval file, by next.config.ts); drafts never. Off and test builds keep every product.
 */
function productsForBuild(): readonly BookingProductRef[] {
  if (process.env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME !== "live") return ALL_BOOKING_PRODUCTS;
  const approved = (process.env.CHANIA_BOOKING_LIVE_PRODUCTS ?? "").split(",").map((s) => s.trim());
  return ALL_BOOKING_PRODUCTS.filter((p) => !p.draft && approved.includes(p.productId));
}

export const BOOKING_PRODUCTS: readonly BookingProductRef[] = productsForBuild();

/** Whether this build sells `product` online. */
export function bookingProductOnSale(product: BookingProductRef): boolean {
  return BOOKING_PRODUCTS.includes(product);
}

export const BOOKING_SLUGS = BOOKING_PRODUCTS.map((p) => p.productId);

export function bookingProductBySlug(slug: string): BookingProductRef | undefined {
  return BOOKING_PRODUCTS.find((p) => p.productId === slug);
}

/** The online-booking product attached to a published excursion page, if any. */
export function bookingProductForExcursion(excursionSlug: string): BookingProductRef | undefined {
  return BOOKING_PRODUCTS.find((p) => !p.draft && p.excursionSlug === excursionSlug);
}
