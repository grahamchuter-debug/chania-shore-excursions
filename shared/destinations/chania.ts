/**
 * Chania destination booking core (World 2.0 request-to-book).
 */
import type { DestinationBookingCore } from "../world-booking/types";

export const chaniaBookingCore = {
  id: "chania",
  siteName: "Chania Shore Excursions",
  siteHostname: "chaniashoreexcursions.com",
  siteUrl: "https://chaniashoreexcursions.com",
  // Same interim support mailbox as Villefranche until a brand mailbox exists.
  bookingEmail: "info@wowatour.com",
  originatingSite: "chaniashoreexcursions.com",
  originatingPort: "Souda Bay (Chania), Crete",
  bookingRefPrefix: "W2CHQ",
  sessionKeyPrefix: "w2-booking",
  sessionKeyVersion: 1,
  currencyCode: "EUR",
  bookableWindow: {
    start: "2026-11-01",
    end: "2027-12-31",
  },
  schedulePortSlug: "chania",
  customShipSlug: "not-listed",
  contactPath: "/enquire",
  termsPath: "/terms",
  privacyPath: "/privacy",
} as const satisfies DestinationBookingCore;
