import { chaniaBookingCore } from "./chania";
import type { AgeBand, BookableProductConfig } from "../world-booking/types";
import { MAX_AUTO_SELL_SEATS, type DepartureCommercials } from "../world-booking/departures";

/** PROPOSED seat price (EUR), awaiting final approval for production. */
export const APTERA_SEAT_PRICE_EUR = 154;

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
 * One price per occupied seat: adults, children and infants all take a seat and all pay the same
 * PROPOSED seat price. Bands are kept so children's ages reach the supplier for free child seats.
 * Ages are inclusive.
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
    // PROPOSED / UNAPPROVED seat price. Public payment is gated on APTERA_COMMERCIALS.priceApproval.
    pricing: {
      model: "adult_child",
      currency: "EUR",
      adultAmount: APTERA_SEAT_PRICE_EUR,
      childAmount: APTERA_SEAT_PRICE_EUR,
      childPricingStatus: "priced",
      infantAmount: APTERA_SEAT_PRICE_EUR,
      infantPricingStatus: "priced",
      pricingNeedsConfirmation: true,
    },
    ageBands: APTERA_AGE_BANDS,
    // A single booking can never exceed the largest auto-sold vehicle; the per-departure seat cap
    // (6 or 10, from supplier vehicle confirmations) is enforced atomically by the Worker.
    capacity: {
      minGuests: 1,
      maxGuestsPerBooking: MAX_AUTO_SELL_SEATS,
      maxGuestsPerBookingSource: "approved",
      supplierGroupSize: MAX_AUTO_SELL_SEATS,
      maxGuestsPerGuide: null,
    },
    requiredCustomerFields: ["name", "email", "phone"],
    requiredPassengerFields: [],
    supplier: OPERATIONS,
    paymentSettlement: "charge_refund",
    schedulePortSlug: "chania",
    pendingCommercialRules: [
      "The €154 seat price is PROPOSED and unapproved; public payment stays off until approved.",
      "Every guest including infants takes a seat and pays the seat price. Small group, maximum 10 passengers.",
      "Departures need 4 paying passengers and supplier vehicle + guide confirmation before they are guaranteed.",
      "7–10 seats need the 10-seat vehicle confirmed for the date; otherwise sales stop at 6.",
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
    note: "PROPOSED €154 per occupied seat (adults, children and infants alike). Not approved for sale.",
  },
  minimumPaidSeats: 4,
  // PROPOSED (owner approval item): run/cancel decision 72h before arrival, early warning at 7 days and 72h.
  operateDecisionHours: 72,
  earlyWarningHours: [168, 72],
  supplierConfirmationCutoffHours: 48,
  lateBookingCutoffHours: 12,
  closedWeekdays: [2],
  closedWeekdayReason: "Ancient Aptera is closed on Tuesdays, so this excursion does not run on Tuesdays.",
};

/**
 * Minimum-departure terms shown before payment. The full refund when we cancel is an owner
 * decision; the 72-hour decision point is PROPOSED (approval item).
 */
export const APTERA_MINIMUM_TERMS = {
  minimumPassengers: APTERA_COMMERCIALS.minimumPaidSeats,
  decisionHoursBeforeArrival: APTERA_COMMERCIALS.operateDecisionHours,
  decisionStatus: "proposed" as "proposed" | "approved",
  refundIfWeCancel: "If we cancel the departure for any reason, including too few passengers, you receive a full refund.",
} as const;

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
