import { chaniaBookingCore } from "../../../shared/destinations/chania";
import { APTERA_COMMERCIALS, findChaniaBookingProduct } from "../../../shared/destinations/chania-products";
import { findApteraDeparture } from "../../../shared/destinations/chania-departures";
import type { BookingSummaryRow } from "../../../shared/world-booking/email-shell";
import {
  confirmedCustomerEmail,
  declinedCustomerEmail,
  destinationBrandFromCore,
  renderCustomerBookingEmailHtml,
  renderCustomerBookingEmailText,
  renderOpsRequestEmailHtml,
  renderOpsRequestEmailText,
  requestedCustomerEmail,
  supplierRequestEmail,
  supplierRoutingIsPlaceholder,
} from "../../../shared/world-booking";
import { enteredCustomerName } from "./customer-name";
import type { BookingRow } from "./db";
import { enqueueEmailOutbox } from "./db";
import { deliverOutboxForBooking } from "./email";
import { formatMajorMoneyForEmail } from "./logic";
import {
  buildAdminBookingUrl,
  buildOperatorReviewUrl,
  createOperatorReviewToken,
  operatorPortalBaseUrl,
} from "./operator-tokens";

type NotifyEnv = {
  DB: D1Database;
  PAYMENTS_MODE?: string;
  OPERATOR_PORTAL_BASE_URL?: string;
  SITE_BASE_URL?: string;
};

const destinationBrand = destinationBrandFromCore(chaniaBookingCore);

function guestsFromBooking(booking: BookingRow) {
  return {
    adults: booking.adults || booking.guest_count,
    children: booking.children,
    infants: booking.infants,
  };
}

function cruiseFromBooking(booking: BookingRow) {
  const departure = booking.departure_id ? findApteraDeparture(booking.departure_id, { includeTestOnly: true }) : undefined;
  return {
    date: booking.cruise_date,
    shipName: booking.ship_name,
    shipSlug: booking.ship_slug || "not-listed",
    cruiseLine: departure?.cruiseLine ?? "",
    isCustomShip: booking.ship_slug === "not-listed",
    scheduleMatched: Boolean(departure),
  };
}

function childrenAges(booking: BookingRow): number[] {
  try {
    const parsed = JSON.parse(booking.children_ages_json ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((n) => typeof n === "number") : [];
  } catch {
    return [];
  }
}

/** Departure facts shown in every email. Joining point and timings are only sent on confirmation. */
export function departureRows(booking: BookingRow, audience: "customer" | "ops"): BookingSummaryRow[] {
  const rows: BookingSummaryRow[] = [];
  const departure = booking.departure_id ? findApteraDeparture(booking.departure_id, { includeTestOnly: true }) : undefined;
  if (departure) {
    rows.push({ label: "Port", value: "Souda Cruise Port (Chania)" });
    if (audience === "ops") {
      rows.push({ label: "Departure ID", value: departure.id });
      rows.push({ label: "Ship in port", value: `${departure.portArrival}–${departure.portDeparture} (${departure.timesSource})` });
    }
  }
  rows.push({ label: "Seats", value: `${booking.seats ?? booking.guest_count} (every guest, including infants, needs a seat)` });
  const ages = childrenAges(booking);
  if (ages.length) rows.push({ label: "Children's ages", value: ages.join(", ") });
  if (audience === "ops" && booking.supplier_reference) rows.push({ label: "Supplier reference", value: booking.supplier_reference });
  if (audience === "ops" && booking.status === "action_required") {
    rows.push({ label: "ACTION REQUIRED", value: booking.action_reason ?? "see alert" });
  }
  return rows;
}

function opsActionSteps(booking: BookingRow): string[] {
  const steps = [
    `Check paid seats on this departure against the minimum of ${APTERA_COMMERCIALS.minimumPaidSeats} paid guests and the confirmed vehicle capacity.`,
    "Ask the supplier to confirm vehicle and guide for this departure; record their reference when you confirm.",
    "Confirm the booking (sends the customer confirmation) or decline it (refunds in full automatically).",
    `Departures must be confirmed with the supplier ${APTERA_COMMERCIALS.supplierConfirmationCutoffHours} hours before the ship arrives.`,
  ];
  if (booking.status === "action_required") {
    steps.unshift(`This booking needs attention before anything else: ${booking.action_reason ?? "see the ops alert"}.`);
  }
  return steps;
}

/**
 * Enqueue ops + customer request emails after trusted payment fulfilment.
 * Safe to call on webhook retries: unique (reference, kind) prevents duplicates.
 */
export async function enqueuePostPaymentNotifications(env: NotifyEnv, booking: BookingRow): Promise<void> {
  try {
    const product = findChaniaBookingProduct(booking.product_id);
    if (!product) {
      console.error("ops_alert", { kind: "unknown_product_after_payment", reference: booking.booking_reference });
      return;
    }

    const amountLabel = formatMajorMoneyForEmail(Math.round(booking.amount_total_cents / 100), booking.currency);
    const guests = guestsFromBooking(booking);
    const cruise = cruiseFromBooking(booking);

    const customer = requestedCustomerEmail({
      reference: booking.booking_reference,
      product,
      cruise,
      guests,
      amountLabel,
      customerName: enteredCustomerName(booking),
      brand: destinationBrand,
      extraRows: departureRows(booking, "customer"),
    });
    const insertedCustomer = await enqueueEmailOutbox(env, {
      bookingReference: booking.booking_reference,
      kind: "customer_requested",
      payload: {
        to: booking.customer_email,
        subject: customer.subject,
        heading: customer.customerHeading,
        text: renderCustomerBookingEmailText(customer.shell),
        html: renderCustomerBookingEmailHtml(customer.shell),
      },
    });

    if (supplierRoutingIsPlaceholder(product) || !product.supplier.notificationEmail) {
      console.error("ops_alert", {
        kind: "supplier_routing_unready",
        reference: booking.booking_reference,
        productId: product.id,
        message: "Payment recorded. Operational email was not queued because routing is not production-ready.",
      });
      return;
    }

    let reviewUrl: string | undefined;
    const portalBase = operatorPortalBaseUrl(env);
    if (portalBase && String(env.PAYMENTS_MODE) === "live") {
      // Token review is disabled in live mode; link to the Access-protected admin instead.
      reviewUrl = buildAdminBookingUrl(portalBase, booking.booking_reference);
    } else if (portalBase) {
      const token = await createOperatorReviewToken(env, booking.booking_reference);
      reviewUrl = buildOperatorReviewUrl(portalBase, booking.booking_reference, token);
    } else {
      console.warn("operator_portal_base_missing", { reference: booking.booking_reference });
    }

    const passengerDetailsCount = booking.passengers_count ?? 0;

    const ops = supplierRequestEmail({
      reference: booking.booking_reference,
      product,
      cruise,
      guests,
      customer: {
        name: enteredCustomerName(booking),
        email: booking.customer_email,
        phone: booking.customer_phone,
      },
      amountLabel,
      operationalNotes: booking.operational_notes ?? undefined,
      reviewUrl,
      passengerDetailsCount,
      extraRows: departureRows(booking, "ops"),
      destinationLabel:
        booking.status === "action_required"
          ? `${product.name} — PAID, ACTION REQUIRED`
          : `${product.name} — new paid booking request`,
      actionSteps: opsActionSteps(booking),
    });
    const insertedOps = await enqueueEmailOutbox(env, {
      bookingReference: booking.booking_reference,
      kind: "ops_request",
      payload: {
        to: product.supplier.notificationEmail,
        subject: ops.subject,
        heading: booking.status === "action_required" ? "PAID BOOKING — ACTION REQUIRED" : "NEW CHANIA BOOKING REQUEST",
        text: renderOpsRequestEmailText(ops.shell),
        html: renderOpsRequestEmailHtml(ops.shell),
      },
    });

    console.info(
      JSON.stringify({
        email_outbox_enqueued: true,
        reference: booking.booking_reference,
        customerRequested: insertedCustomer,
        opsRequest: insertedOps,
        reviewLinkIncluded: Boolean(reviewUrl),
      }),
    );
  } catch (err) {
    console.error("ops_alert", JSON.stringify({ kind: "notification_failed", reference: booking.booking_reference, error: String(err).slice(0, 200) }));
  }
}

export async function enqueueConfirmationEmail(env: NotifyEnv, booking: BookingRow): Promise<void> {
  try {
    const product = findChaniaBookingProduct(booking.product_id);
    if (!product) return;
    const mail = confirmedCustomerEmail({
      reference: booking.booking_reference,
      product,
      cruise: cruiseFromBooking(booking),
      guests: guestsFromBooking(booking),
      amountLabel: formatMajorMoneyForEmail(Math.round(booking.amount_total_cents / 100), booking.currency),
      customerName: enteredCustomerName(booking),
      brand: destinationBrand,
      extraRows: departureRows(booking, "customer"),
    });
    await enqueueEmailOutbox(env, {
      bookingReference: booking.booking_reference,
      kind: "customer_confirmed",
      payload: {
        to: booking.customer_email,
        subject: mail.subject,
        heading: mail.customerHeading,
        text: renderCustomerBookingEmailText(mail.shell),
        html: renderCustomerBookingEmailHtml(mail.shell),
      },
    });
  } catch (err) {
    console.error("ops_alert", { kind: "confirmation_email_enqueue_failed", error: String(err) });
  }
}

export async function enqueueDeclineEmail(env: NotifyEnv, booking: BookingRow, amountLabel: string): Promise<void> {
  try {
    const product = findChaniaBookingProduct(booking.product_id);
    if (!product) return;
    const mail = declinedCustomerEmail({
      reference: booking.booking_reference,
      product,
      cruise: cruiseFromBooking(booking),
      guests: guestsFromBooking(booking),
      amountLabel,
      customerName: enteredCustomerName(booking),
      refundState: booking.payment_status === "refunded" ? "refunded" : "refund_pending",
      brand: destinationBrand,
    });
    await enqueueEmailOutbox(env, {
      bookingReference: booking.booking_reference,
      kind: "customer_declined",
      payload: {
        to: booking.customer_email,
        subject: mail.subject,
        heading: mail.customerHeading,
        text: renderCustomerBookingEmailText(mail.shell),
        html: renderCustomerBookingEmailHtml(mail.shell),
      },
    });
  } catch (err) {
    console.error("ops_alert", { kind: "decline_email_enqueue_failed", error: String(err) });
  }
}

export { deliverOutboxForBooking };
