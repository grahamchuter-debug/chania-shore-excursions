import type { BookableProductConfig, BookingCruiseContext, DestinationBookingCore, GuestCounts } from "./types";
import { CUSTOMER_EMAIL } from "./copy";
import {
  firstNameFromFullName,
  formatHumanBookingDate,
  type BookingSummaryRow,
  type CustomerEmailShellInput,
  type EmailStatusTone,
  type OpsEmailShellInput,
} from "./email-shell";
import { partySize, usesFlatGuestPricing } from "./pricing";

export type RequestReceiptContent = {
  subject: string;
  customerHeading: string;
  bodyLines: string[];
  shell: CustomerEmailShellInput;
};

export type OperationalRequestEmail = {
  subject: string;
  body: string;
  shell: OpsEmailShellInput;
};

export function guestCommunicationLines(product: BookableProductConfig, guests: GuestCounts): string[] {
  if (usesFlatGuestPricing(product)) {
    const n = partySize(guests);
    return [`Guests: ${n}`];
  }
  return [
    `Adults: ${guests.adults}`,
    `Children: ${guests.children}`,
    `Infants: ${guests.infants}`,
  ];
}

export function guestCountLabel(product: BookableProductConfig, guests: GuestCounts): string {
  if (usesFlatGuestPricing(product)) {
    const n = partySize(guests);
    return n === 1 ? "1 guest" : `${n} guests`;
  }
  const parts = [
    guests.adults ? `${guests.adults} adult${guests.adults === 1 ? "" : "s"}` : null,
    guests.children ? `${guests.children} child${guests.children === 1 ? "" : "ren"}` : null,
    guests.infants ? `${guests.infants} infant${guests.infants === 1 ? "" : "s"}` : null,
  ].filter(Boolean);
  return parts.join(", ") || "0 guests";
}

function destinationBrandFromCore(core: Pick<DestinationBookingCore, "siteName" | "siteUrl" | "bookingEmail" | "contactPath">): CustomerEmailShellInput["brand"] {
  return {
    siteName: core.siteName,
    siteUrl: core.siteUrl,
    bookingEmail: core.bookingEmail,
    contactPath: core.contactPath,
  };
}

export { destinationBrandFromCore };

function baseSummaryRows(input: {
  reference: string;
  productName: string;
  cruise: BookingCruiseContext;
  guestsLabel: string;
  amountLabel?: string;
  extraRows?: BookingSummaryRow[];
}): BookingSummaryRow[] {
  const rows: BookingSummaryRow[] = [
    { label: "Booking reference", value: input.reference },
    { label: "Excursion", value: input.productName },
    { label: "Port arrival date", value: formatHumanBookingDate(input.cruise.date) },
    { label: "Cruise ship", value: input.cruise.shipName },
    { label: "Guests", value: input.guestsLabel },
    ...(input.extraRows ?? []),
  ];
  if (input.amountLabel) {
    rows.push({ label: "Amount paid", value: input.amountLabel });
  }
  return rows;
}

/**
 * Payment receipt + booking acknowledgement. Must never claim supplier confirmation
 * or give joining instructions: the departure still needs minimum numbers and the
 * local partner's vehicle/guide confirmation.
 */
export function requestedCustomerEmail(input: {
  reference: string;
  product: BookableProductConfig;
  cruise: BookingCruiseContext;
  guests: GuestCounts;
  amountLabel: string;
  customerName?: string;
  brand: CustomerEmailShellInput["brand"];
  extraRows?: BookingSummaryRow[];
  /** Minimum-departure terms; when given, the email states them exactly. */
  departureTerms?: { minimumPassengers: number; decisionHoursBeforeArrival: number };
}): RequestReceiptContent {
  const terms = input.departureTerms;
  const firstName = firstNameFromFullName(input.customerName ?? "");
  const guestsLabel = guestCountLabel(input.product, input.guests);
  const shell: CustomerEmailShellInput = {
    brand: input.brand,
    preheader: "Payment received — your booking is provisional until we confirm it.",
    eyebrow: input.brand.siteName,
    headline: "We've received your booking request and payment",
    statusLabel: "Payment received · Provisional, not yet confirmed",
    statusTone: "awaiting",
    introParagraphs: [
      `Thanks ${firstName}. We've received your booking request and your payment.`,
      "This email is your booking acknowledgement and record of payment. Your booking is provisional: it is not a confirmation of your excursion.",
    ],
    summaryRows: baseSummaryRows({
      reference: input.reference,
      productName: input.product.name,
      cruise: input.cruise,
      guestsLabel,
      amountLabel: input.amountLabel,
      extraRows: input.extraRows,
    }),
    infoPanel: {
      title: "What happens next",
      paragraphs: [
        terms
          ? `This small-group departure runs once it has at least ${terms.minimumPassengers} paying passengers and our local partner confirms the vehicle and guide for your date. We'll confirm whether your departure runs no later than ${terms.decisionHoursBeforeArrival} hours before your ship's arrival.`
          : "This small-group departure runs once the minimum number of guests is reached and our local partner confirms the vehicle and guide for your date.",
        "We'll email you again when your places are confirmed. Meeting point and joining instructions are sent with that confirmation — please don't rely on any other arrangements until then.",
        "If we cancel the departure because too few passengers have booked, or for any other reason, you receive a full refund of the amount you paid, to your original payment method.",
      ],
    },
  };

  return {
    subject: CUSTOMER_EMAIL.requestedSubject,
    customerHeading: shell.headline,
    bodyLines: [
      ...shell.introParagraphs,
      ...shell.summaryRows.map((row) => `${row.label}: ${row.value}`),
      ...(shell.infoPanel?.paragraphs ?? []),
    ],
    shell,
  };
}

/**
 * Internal Wow A Tour operations email.
 * Routed to product.supplier.notificationEmail — never hardcoded in UI, never the supplier directly.
 */
export function supplierRequestEmail(input: {
  reference: string;
  product: BookableProductConfig;
  cruise: BookingCruiseContext;
  guests: GuestCounts;
  customer?: { name: string; email: string; phone: string };
  amountLabel?: string;
  operationalNotes?: string;
  reviewUrl?: string;
  /** Count only — never pass passport numbers into email builders. */
  passengerDetailsCount?: number;
  extraRows?: BookingSummaryRow[];
  destinationLabel?: string;
  actionSteps?: string[];
}): OperationalRequestEmail {
  const guestsLabel = guestCountLabel(input.product, input.guests);
  const summaryRows: BookingSummaryRow[] = [
    { label: "Reference", value: input.reference },
    { label: "Excursion", value: input.product.name },
    { label: "Date", value: formatHumanBookingDate(input.cruise.date) },
    { label: "Ship", value: input.cruise.shipName },
    { label: "Guests", value: guestsLabel },
    ...(input.extraRows ?? []),
  ];

  if (input.customer) {
    summaryRows.push(
      { label: "Customer", value: input.customer.name },
      { label: "Email", value: input.customer.email },
      { label: "Mobile / WhatsApp", value: input.customer.phone || "Not supplied" },
    );
  }

  if (input.amountLabel) {
    summaryRows.push({ label: "Payment", value: `${input.amountLabel} paid` });
  }

  if ((input.passengerDetailsCount ?? 0) > 0) {
    summaryRows.push({
      label: "Passenger details required",
      value: `${input.passengerDetailsCount} guest${input.passengerDetailsCount === 1 ? "" : "s"} — available securely in Review booking (not emailed).`,
    });
  }

  if (input.operationalNotes?.trim()) {
    summaryRows.push({ label: "Customer notes", value: input.operationalNotes.trim() });
  }

  const destinationLabel = input.destinationLabel ?? `${input.product.name} — new booking request`;
  const shell: OpsEmailShellInput = {
    destinationLabel,
    headline: "New booking request",
    statusLabel: "Paid · Supplier confirmation required",
    summaryRows,
    actionSteps: input.actionSteps ?? [
      "Check availability with the local supplier.",
      "Confirm the booking if available.",
      "Decline and refund if unavailable.",
    ],
    reviewUrl: input.reviewUrl,
  };

  const bodyLines = [
    shell.destinationLabel,
    shell.headline,
    shell.statusLabel,
    "",
    ...summaryRows.flatMap((row) => [row.label, row.value, ""]),
    "ACTION REQUIRED",
    ...shell.actionSteps.map((step, index) => `${index + 1}. ${step}`),
  ];
  if (input.reviewUrl) {
    bodyLines.push("", "Review booking:", input.reviewUrl);
  }

  return {
    subject: `ACTION REQUIRED — ${input.product.name} booking request — ${input.reference}`,
    body: bodyLines.join("\n").trim(),
    shell,
  };
}

export function confirmedCustomerEmail(input: {
  reference: string;
  product: BookableProductConfig;
  cruise: BookingCruiseContext;
  guests: GuestCounts;
  amountLabel: string;
  customerName?: string;
  meetingInstructions?: string | null;
  brand: CustomerEmailShellInput["brand"];
  extraRows?: BookingSummaryRow[];
}): RequestReceiptContent {
  const firstName = firstNameFromFullName(input.customerName ?? "");
  const guestsLabel = guestCountLabel(input.product, input.guests);
  const meetingCopy = input.meetingInstructions?.trim()
    ? input.meetingInstructions.trim()
    : "We'll send your meeting and joining information separately before your excursion.";

  const shell: CustomerEmailShellInput = {
    brand: input.brand,
    preheader: `Your ${input.product.name} places are confirmed.`,
    eyebrow: input.brand.siteName,
    headline: "Your shore excursion is confirmed",
    statusLabel: "Confirmed",
    statusTone: "confirmed",
    introParagraphs: [`Great news, ${firstName} — your places are confirmed.`],
    summaryRows: baseSummaryRows({
      reference: input.reference,
      productName: input.product.name,
      cruise: input.cruise,
      guestsLabel,
      amountLabel: input.amountLabel,
      extraRows: input.extraRows,
    }),
    closingParagraphs: [
      meetingCopy,
      "If your cruise schedule changes, reply to this email with your booking reference and we'll help.",
    ],
  };

  return {
    subject: CUSTOMER_EMAIL.confirmedSubject,
    customerHeading: shell.headline,
    bodyLines: [
      shell.introParagraphs[0],
      ...shell.summaryRows.map((row) => `${row.label}: ${row.value}`),
      meetingCopy,
    ],
    shell,
  };
}

export function declinedCustomerEmail(input: {
  reference: string;
  product: BookableProductConfig;
  cruise: BookingCruiseContext;
  guests: GuestCounts;
  amountLabel: string;
  customerName?: string;
  refundState?: "refunded" | "refund_pending";
  brand: CustomerEmailShellInput["brand"];
}): RequestReceiptContent {
  const guestsLabel = guestCountLabel(input.product, input.guests);
  const refunded = input.refundState !== "refund_pending";
  const statusLabel = refunded ? "Refunded" : "Refund initiated";
  const statusTone: EmailStatusTone = "declined";
  const refundLine = refunded
    ? `We've refunded ${input.amountLabel} in full to your original payment method.`
    : `We've initiated a full refund of ${input.amountLabel} to your original payment method.`;

  const shell: CustomerEmailShellInput = {
    brand: input.brand,
    preheader: `An update on your ${input.product.name} request.`,
    eyebrow: input.brand.siteName,
    headline: "We're sorry — we couldn't confirm your excursion",
    statusLabel,
    statusTone,
    introParagraphs: [
      "We're sorry — we could not confirm this excursion for your date.",
      refundLine,
      "Your bank or card provider may take a few working days to show the refund on your statement.",
    ],
    summaryRows: [
      { label: "Booking reference", value: input.reference },
      { label: "Excursion", value: input.product.name },
      { label: "Port arrival date", value: formatHumanBookingDate(input.cruise.date) },
      { label: "Cruise ship", value: input.cruise.shipName },
      { label: "Guests", value: guestsLabel },
      { label: "Refund amount", value: input.amountLabel },
    ],
    closingParagraphs: [
      "We're sorry we couldn't make this one work.",
      `If you'd like help finding an alternative, reply to this email or contact us at ${input.brand.bookingEmail}.`,
    ],
  };

  return {
    subject: CUSTOMER_EMAIL.declinedSubject,
    customerHeading: shell.headline,
    bodyLines: [
      shell.introParagraphs.join(" "),
      ...shell.summaryRows.map((row) => `${row.label}: ${row.value}`),
    ],
    shell,
  };
}

export function refundInitiatedCustomerEmail(
  reference: string,
  product: BookableProductConfig,
  cruise: BookingCruiseContext,
  guests: GuestCounts,
  amountLabel: string,
  brand: CustomerEmailShellInput["brand"],
): RequestReceiptContent {
  return declinedCustomerEmail({
    reference,
    product,
    cruise,
    guests,
    amountLabel,
    refundState: "refund_pending",
    brand,
  });
}
