/**
 * Personalised request-to-book details for one sailing. Public facts only:
 * no supplier names, costs, product codes or margins.
 */
export const ENQ_CHQ_Z8Q987 = {
  enquiryRef: "ENQ-CHQ-Z8Q987",
  path: "/request/enq-chq-z8q987",
  productSlug: "agia-triada-monastery-and-chania",
  bookingProductId: "agia-triada-prophet-elias-old-town",
  departureId: "AGT-2028-04-06",
  bookingPath: "/book/agia-triada-prophet-elias-old-town/?departure=AGT-2028-04-06&adults=2",
  productTitle: "Agia Triada Monastery & Chania",
  proposedRetailEur: 154,
  proposedMinimumPaying: 4,
  ship: "Sun Princess",
  travelDate: "2028-04-06",
  travelDateLabel: "Thursday 6 April 2028",
  portCallLabel: "Souda Bay, 07:00–17:00",
  guests: "2",
  guestsLabel: "2 passengers",
  cruiseDateAndShip: "Thursday 6 April 2028, Sun Princess, Souda Bay 07:00–17:00",
  defaultMessage:
    "Please confirm Agia Triada Monastery & Chania for Sun Princess on Thursday 6 April 2028 (Souda Bay 07:00–17:00) for 2 passengers. Enquiry ENQ-CHQ-Z8Q987. I understand the proposed shared price is €154 per person, the proposed commercial minimum is 4 paying passengers, and the reservation is conditional until the local partner confirms. Payment is not taken until booking opens.",
} as const;

export const PERSONALISED_REQUEST_PATHS = [ENQ_CHQ_Z8Q987.path] as const;
