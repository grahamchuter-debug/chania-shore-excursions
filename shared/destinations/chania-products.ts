import { chaniaBookingCore } from "./chania";
import type { AgeBand, BookableProductConfig } from "../world-booking/types";
import type { DepartureCommercials } from "../world-booking/departures";

/**
 * Operational routing: the Wow A Tour mailbox, same model as Cadiz/Corfu.
 * Automated ACTION REQUIRED emails go to Wow A Tour — never directly to the supplier.
 */
const OPERATIONS = {
  id: "wow-a-tour-operations",
  displayName: "Wow A Tour",
  notificationEmail: "info@wowatour.com",
  routingStatus: "production_ready" as const,
};

/**
 * Age bands are PROPOSED (owner decision). Every guest, infants included, takes a minivan seat.
 * Ages are inclusive; children's ages are collected so the supplier can fit the right child seat.
 */
export const APTERA_AGE_BANDS: readonly AgeBand[] = [
  { id: "adult", label: "Adults (12+)", minAge: 12, maxAge: null, pricingStatus: "priced" },
  { id: "child", label: "Children (2–11)", minAge: 2, maxAge: 11, pricingStatus: "priced" },
  { id: "infant", label: "Infants (under 2)", minAge: 0, maxAge: 1, pricingStatus: "priced" },
];

export const APTERA_PRODUCT_ID = "ancient-aptera-chania-old-town";

export const CHANIA_BOOKING_PRODUCTS: readonly BookableProductConfig[] = [
  {
    id: APTERA_PRODUCT_ID,
    destinationId: chaniaBookingCore.id,
    slug: APTERA_PRODUCT_ID,
    name: "Ancient Aptera & Chania Old Town Shore Excursion",
    durationLabel: "Approximately 5 hours",
    bookingMode: "request",
    availability: "comingSoon",
    bookingPath: `/book/${APTERA_PRODUCT_ID}`,
    receivedPath: `/book/${APTERA_PRODUCT_ID}/received`,
    confirmedPath: `/book/${APTERA_PRODUCT_ID}/received`,
    productPath: "/shore-excursions/ancient-aptera-excursion",
    // PROPOSED / UNAPPROVED retail prices. Public payment is gated on APTERA_COMMERCIALS.priceApproval.
    pricing: {
      model: "adult_child",
      currency: "EUR",
      adultAmount: 139,
      childAmount: 119,
      childPricingStatus: "priced",
      infantAmount: 49,
      infantPricingStatus: "priced",
      pricingNeedsConfirmation: true,
    },
    ageBands: APTERA_AGE_BANDS,
    capacity: {
      minGuests: 1,
      maxGuestsPerBooking: 6,
      maxGuestsPerBookingSource: "approved",
      supplierGroupSize: 6,
      maxGuestsPerGuide: null,
    },
    requiredCustomerFields: ["name", "email", "phone"],
    requiredPassengerFields: [],
    supplier: OPERATIONS,
    paymentSettlement: "charge_refund",
    schedulePortSlug: "chania",
    pendingCommercialRules: [
      "Retail prices are PROPOSED and unapproved; public payment stays off until approved.",
      "Every guest including infants takes one of the 6 minivan seats.",
      "Departures need minimum paid seats and supplier vehicle confirmation before they are guaranteed.",
      "Cancellation terms (free ≥48h, 100% <48h, cruise-cancellation exception) are pending supplier reconfirmation and owner approval.",
      "Ancient Aptera admission is not included; guests pay at the site.",
    ],
    supplierReferenceNotes: [
      "Supplier: local ground partner in Chania (named in the wowatour-ops supplier record). Wow A Tour forwards requests manually — no automated supplier email.",
      "Supplier states two licensed guides are reserved for the specified 2027 cruise dates, subject to vehicle availability and final booking confirmations. The exact date list the reservation covers is unverified.",
      "Supplier prefers confirmed departures 48h ahead; extra bookings to ~12h once guide and vehicle are secured.",
      "Child seats/boosters free when children's ages are supplied in advance.",
    ],
  },
];

export const APTERA_COMMERCIALS: DepartureCommercials = {
  priceApproval: {
    approved: false,
    approvedBy: null,
    approvedAt: null,
    note: "PROPOSED €139 adult / €119 child (2–11) / €49 infant seat (under 2). Not approved for sale.",
  },
  minimumPaidSeats: 4,
  supplierConfirmationCutoffHours: 48,
  lateBookingCutoffHours: 12,
  closedWeekdays: [2],
  closedWeekdayReason: "Ancient Aptera is closed on Tuesdays, so this excursion does not run on Tuesdays.",
};

/** Customer-facing terms are not shown or agreed until approvalStatus is "approved". */
export const APTERA_CANCELLATION_TERMS = {
  approvalStatus: "pending_supplier_reconfirmation" as "pending_supplier_reconfirmation" | "approved",
  proposed: [
    "Free cancellation up to 48 hours before the port arrival time.",
    "Cancellations within 48 hours: 100% charge.",
    "If your cruise line cancels or changes the Chania call, you receive a full refund.",
  ],
} as const;

/**
 * Ancient Aptera admission (official, Hellenic Ministry of Culture, checked 2026-10-30).
 * 2027 prices and hours are not published yet — re-verify before launch.
 */
export const APTERA_ADMISSION = {
  includedInPrice: false,
  payOnSite: true,
  fullEur: 10,
  reducedEur: 5,
  source: "http://odysseus.culture.gr/h/3/eh355.jsp?obj_id=15825",
  checkedOn: "2026-10-30",
  status: "to_verify_for_2027",
} as const;

export function findChaniaBookingProduct(slugOrId: string): BookableProductConfig | undefined {
  const key = slugOrId.trim();
  return CHANIA_BOOKING_PRODUCTS.find((p) => p.slug === key || p.id === key);
}
