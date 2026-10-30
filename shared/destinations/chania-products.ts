import { chaniaBookingCore } from "./chania";
import type { AgeBand, BookableProductConfig } from "../world-booking/types";
import { MAX_AUTO_SELL_SEATS, type DepartureCommercials } from "../world-booking/departures";

/** Owner-approved 2026-10-30: seat price (EUR) per occupied seat, standard Ancient Aptera admission included. */
export const APTERA_SEAT_PRICE_EUR = 169;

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
 * PROPOSED seat price (no child/infant policy is approved). Bands are kept so children's ages reach
 * the supplier for free child seats and for free child admission. Ages are inclusive.
 */
export const APTERA_AGE_BANDS: readonly AgeBand[] = [
  { id: "adult", label: "Adults (12+)", minAge: 12, maxAge: null, pricingStatus: "priced" },
  { id: "child", label: "Children (2–11)", minAge: 2, maxAge: 11, pricingStatus: "priced" },
  { id: "infant", label: "Infants (under 2)", minAge: 0, maxAge: 1, pricingStatus: "priced" },
];

export const APTERA_PRODUCT_ID = "ancient-aptera-chania-old-town";
export const AGIA_TRIADA_PRODUCT_ID = "agia-triada-prophet-elias-old-town";
export const FALASSARNA_PRODUCT_ID = "falassarna-honey-olive-oil-wine";

/** PROPOSED seat price (EUR), top of the owner's suggested range; not approved. */
export const AGIA_TRIADA_SEAT_PRICE_EUR = 154;
/** PROPOSED prices (EUR); under-18s skip the wine tasting (any non-alcoholic alternative is to be agreed with the venue). Not approved. */
export const FALASSARNA_ADULT_PRICE_EUR = 139;
export const FALASSARNA_CHILD_PRICE_EUR = 129;

/**
 * Falassarna: serving alcohol to under-18s is prohibited in Greece (Law 3730/2008 Art. 4 as replaced
 * by Law 5216/2025 Art. 5), so the adult band starts at 18 and 2–17s skip the wine tasting.
 */
export const FALASSARNA_AGE_BANDS: readonly AgeBand[] = [
  { id: "adult", label: "Adults (18+)", minAge: 18, maxAge: null, pricingStatus: "priced" },
  { id: "child", label: "Under-18s (2–17)", minAge: 2, maxAge: 17, pricingStatus: "priced" },
  { id: "infant", label: "Infants (under 2)", minAge: 0, maxAge: 1, pricingStatus: "priced" },
];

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
    // Owner-approved seat price (APTERA_COMMERCIALS.priceApproval).
    pricing: {
      model: "adult_child",
      currency: "EUR",
      adultAmount: APTERA_SEAT_PRICE_EUR,
      childAmount: APTERA_SEAT_PRICE_EUR,
      childPricingStatus: "priced",
      infantAmount: APTERA_SEAT_PRICE_EUR,
      infantPricingStatus: "priced",
      pricingNeedsConfirmation: false,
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
      "Cancellation terms (free ≥48h, 100% <48h, cruise-cancellation exception) are pending supplier reconfirmation and owner approval.",
      "The 72-hour run/cancel decision is owner-approved subject to final supplier agreement.",
      "Sale stays blocked until written guide coverage is confirmed for all 16 dates (APTERA_GUIDE_RELEASE_GATE).",
    ],
    supplierReferenceNotes: [
      "Supplier: local ground partner in Chania (named in the wowatour-ops supplier record). Wow A Tour forwards requests manually — no automated supplier email.",
      "Supplier states two licensed guides are reserved for the specified 2027 cruise dates, subject to vehicle availability and final booking confirmations. The exact date list the reservation covers is unverified.",
      "Supplier prefers confirmed departures 48h ahead; extra bookings to ~12h once guide and vehicle are secured.",
      "Child seats/boosters free when children's ages are supplied in advance.",
    ],
  },
  {
    id: AGIA_TRIADA_PRODUCT_ID,
    destinationId: chaniaBookingCore.id,
    slug: AGIA_TRIADA_PRODUCT_ID,
    name: "Agia Triada Monastery, Prophet Elias & Chania Old Town Shore Excursion",
    durationLabel: "Approximately 5 hours",
    bookingMode: "request",
    availability: "comingSoon",
    bookingPath: `/book/${AGIA_TRIADA_PRODUCT_ID}`,
    receivedPath: `/book/${AGIA_TRIADA_PRODUCT_ID}/received`,
    confirmedPath: `/book/${AGIA_TRIADA_PRODUCT_ID}/received`,
    productPath: "/shore-excursions/agia-triada-monastery-and-chania",
    pricing: {
      model: "adult_child",
      currency: "EUR",
      adultAmount: AGIA_TRIADA_SEAT_PRICE_EUR,
      childAmount: AGIA_TRIADA_SEAT_PRICE_EUR,
      childPricingStatus: "priced",
      infantAmount: AGIA_TRIADA_SEAT_PRICE_EUR,
      infantPricingStatus: "priced",
      pricingNeedsConfirmation: true,
    },
    ageBands: APTERA_AGE_BANDS,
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
      "The seat price is PROPOSED (owner range under review) and unapproved; public payment stays off until approved.",
      "Monastery admission is included in the seat price (cash at the gate, paid by the guide).",
      "Licensed guide per departure; 4 paying passengers minimum; 7–10 seats need the 10-seat vehicle confirmed.",
      "Cancellation terms pending supplier reconfirmation and owner approval.",
    ],
    supplierReferenceNotes: [
      "Same local ground partner as Ancient Aptera. Wow A Tour forwards requests manually.",
      "Runs on Tuesdays (Ancient Aptera is closed). Dates near Pentecost / feast days stay unsellable until the monastery confirms opening.",
    ],
  },
  {
    id: FALASSARNA_PRODUCT_ID,
    destinationId: chaniaBookingCore.id,
    slug: FALASSARNA_PRODUCT_ID,
    name: "Falassarna Beach, Honey, Olive Oil & Wine Shore Excursion",
    durationLabel: "About 6 to 6¾ hours (provisional)",
    bookingMode: "request",
    availability: "comingSoon",
    bookingPath: `/book/${FALASSARNA_PRODUCT_ID}`,
    receivedPath: `/book/${FALASSARNA_PRODUCT_ID}/received`,
    confirmedPath: `/book/${FALASSARNA_PRODUCT_ID}/received`,
    productPath: "/shore-excursions/falassarna-beach-honey-olive-oil-wine",
    pricing: {
      model: "adult_child",
      currency: "EUR",
      adultAmount: FALASSARNA_ADULT_PRICE_EUR,
      childAmount: FALASSARNA_CHILD_PRICE_EUR,
      childPricingStatus: "priced",
      infantAmount: FALASSARNA_CHILD_PRICE_EUR,
      infantPricingStatus: "priced",
      pricingNeedsConfirmation: true,
    },
    ageBands: FALASSARNA_AGE_BANDS,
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
      "Adult and under-18 prices are PROPOSED and unapproved; public payment stays off until approved.",
      "Tastings included. Wine tasting is for adults 18+ only; under-18s join the honey and olive oil tasting at a lower price.",
      "Driver-led below 10 passengers (no licensed guiding promised); an English-speaking guide joins at 10.",
      "Duration 6h00–6h40 is PROVISIONAL until the supplier sends a timed itinerary with venue transfer times.",
    ],
    supplierReferenceNotes: [
      "Same local ground partner. Venue names and transfer times are to be confirmed by the supplier.",
      "Only calls with a conservative return buffer at 6h40 are listed.",
    ],
  },
];

export const APTERA_COMMERCIALS: DepartureCommercials = {
  priceApproval: {
    approved: true,
    approvedBy: "owner",
    approvedAt: "2026-10-30",
    note: "Owner-approved 2026-10-30: €169 per occupied seat (adults, children and infants alike), standard Ancient Aptera admission included; minimum 4 paying, maximum 10 including children and infants; 4–6 seats on the six-seat minivan, 7–10 on the ten-seat Sprinter; seven-day profitability alert; full refund if we cancel for too few participants; direct Wow A Tour bookings only.",
  },
  minimumPaidSeats: 4,
  // Owner-approved 2026-10-30, subject to final supplier agreement: run/cancel decision 72h before arrival, early warning at 7 days.
  operateDecisionHours: 72,
  earlyWarningHours: [168, 72],
  supplierConfirmationCutoffHours: 48,
  lateBookingCutoffHours: 12,
  closedWeekdays: [2],
  closedWeekdayReason: "Ancient Aptera is closed on Tuesdays, so this excursion does not run on Tuesdays.",
  // Supplier timings: 15–20 min to Aptera, 90 min visit, 20–25 min to the Old Town, 2h walk, ~15 min back.
  tourDurationMinutes: 300,
  itineraryStatus: "supplier_stated",
};

/** Same proposed terms as Aptera; the monastery is open daily, so Tuesdays are allowed (and preferred). */
export const AGIA_TRIADA_COMMERCIALS: DepartureCommercials = {
  priceApproval: {
    approved: false,
    approvedBy: null,
    approvedAt: null,
    note: "PROPOSED €154 per occupied seat, monastery admission included. Not approved for sale.",
  },
  minimumPaidSeats: 4,
  operateDecisionHours: 72,
  earlyWarningHours: [168, 72],
  supplierConfirmationCutoffHours: 48,
  lateBookingCutoffHours: 12,
  closedWeekdays: [],
  closedWeekdayReason: "",
  // Supplier timings plus the Prophet Elias → Old Town transfer the sheet leaves out (10–15 min).
  tourDurationMinutes: 300,
  itineraryStatus: "supplier_stated",
};

export const FALASSARNA_COMMERCIALS: DepartureCommercials = {
  priceApproval: {
    approved: false,
    approvedBy: null,
    approvedAt: null,
    note: "PROPOSED €139 adult / €129 under-18 seat, tastings included. Not approved for sale.",
  },
  minimumPaidSeats: 4,
  operateDecisionHours: 72,
  earlyWarningHours: [168, 72],
  supplierConfirmationCutoffHours: 48,
  lateBookingCutoffHours: 12,
  closedWeekdays: [],
  closedWeekdayReason: "",
  // Upper end of the provisional 6h00–6h40 estimate.
  tourDurationMinutes: 400,
  itineraryStatus: "provisional",
};

/**
 * What the customer pays on site versus what the seat price includes. Public facts only:
 * no supplier rates. `paidOnSite` products need the admission acknowledgement at checkout.
 */
export type TourInclusions = {
  paidOnSite: boolean;
  checkoutAcknowledgement: string | null;
  summary: string;
};

export const CHANIA_TOUR_INCLUSIONS: Readonly<Record<string, TourInclusions>> = {
  [APTERA_PRODUCT_ID]: {
    paidOnSite: false,
    checkoutAcknowledgement: null,
    summary: "Ancient Aptera admission is included in the price. Under-18s enter free under Ministry of Culture rules.",
  },
  [AGIA_TRIADA_PRODUCT_ID]: {
    paidOnSite: false,
    checkoutAcknowledgement: null,
    summary: "Monastery admission is included. Shoulders and knees must be covered inside the monastery.",
  },
  [FALASSARNA_PRODUCT_ID]: {
    paidOnSite: false,
    checkoutAcknowledgement: null,
    summary: "Honey and olive oil tasting included for everyone. Wine tasting is for adults 18+ only (Greek law); under-18s join the honey and olive oil tasting and pay the lower child price.",
  },
};

/**
 * Agia Triada (Tzagarolon) monastery opening, from the Municipality of Chania tourism site and the
 * Greek National Tourism Organisation, checked 2026-10-30. Hours can change on feast days.
 */
export const AGIA_TRIADA_OPENING = {
  summer: "Daily 08:00–sunset",
  winter: "Daily 08:00–14:00 and 16:00–sunset",
  publishedAdmissionEur: 2.5,
  freeUnder: 18,
  sources: [
    "https://www.chaniatourism.gr/church-monastery/agia-triada-tsagkarolon-monastery/",
    "https://www.visitgreece.gr/en/experiences/religious-tourism/monasteries/monasteries-in-chania",
  ],
  checkedOn: "2026-10-30",
  status: "to_verify_for_2027",
} as const;

/**
 * Minimum-departure terms shown before payment, owner-approved 2026-10-30. Internally the 72-hour
 * decision point is subject to final supplier agreement; customers are told only the commitment.
 */
export const APTERA_MINIMUM_TERMS = {
  minimumPassengers: APTERA_COMMERCIALS.minimumPaidSeats,
  decisionHoursBeforeArrival: APTERA_COMMERCIALS.operateDecisionHours,
  decisionStatus: "approved" as "proposed" | "approved",
  approvedBy: "owner",
  approvedAt: "2026-10-30",
  internalCaveat: "72-hour decision point subject to final supplier agreement.",
  refundIfWeCancel: "If we cancel the departure because too few passengers have booked, or for any other reason, you receive a full refund.",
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
 * Ancient Aptera admission (official, Hellenic Ministry of Culture, checked 2026-10-30). Included in
 * the seat price: we pay it for adults; under-18s (and EU citizens under 25) enter free, so child and
 * infant seats carry no admission. 2027 prices and hours are not published yet — re-verify before launch.
 */
export const APTERA_ADMISSION = {
  includedInPrice: true,
  payOnSite: false,
  fullEur: 10,
  reducedEur: 5,
  freeCategories: "Under 18 (all visitors) and EU citizens under 25, among others",
  source: "http://odysseus.culture.gr/h/3/eh355.jsp?obj_id=15825",
  freeCategoriesSource: "https://www.culture.gov.gr/en/service/SitePages/view.aspx?iID=2695",
  checkedOn: "2026-10-30",
  status: "to_verify_for_2027",
} as const;

export function findChaniaBookingProduct(slugOrId: string): BookableProductConfig | undefined {
  const key = slugOrId.trim();
  return CHANIA_BOOKING_PRODUCTS.find((p) => p.slug === key || p.id === key);
}
