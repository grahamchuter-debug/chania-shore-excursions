import { chaniaBookingCore } from "../../../shared/destinations/chania";
import { CHANIA_TOUR_INCLUSIONS, findChaniaBookingProduct } from "../../../shared/destinations/chania-products";
import { findChaniaDeparture, findChaniaTour } from "../../../shared/destinations/chania-tours";
import { departureCapacity } from "../../../shared/world-booking/departures";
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
  STATEMENT_DESCRIPTOR_DISPLAY?: string;
  /** Where new-booking operations emails go (default: the product's notificationEmail). */
  OPS_NOTIFY_EMAIL?: string;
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
  const departure = booking.departure_id ? findChaniaDeparture(booking.departure_id, { includeTestOnly: true })?.departure : undefined;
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
  const departure = booking.departure_id ? findChaniaDeparture(booking.departure_id, { includeTestOnly: true })?.departure : undefined;
  if (departure) {
    rows.push({ label: "Port", value: "Souda Cruise Port (Chania)" });
    if (audience === "ops") {
      rows.push({ label: "Departure ID", value: departure.id });
      rows.push({ label: "Ship in port", value: `${departure.portArrival}–${departure.portDeparture} (${departure.timesSource})` });
    }
  }
  rows.push({ label: "Seats", value: `${booking.seats ?? booking.guest_count} (every guest, including infants, needs a seat)` });
  rows.push({ label: "Group", value: "Small-group vehicle, maximum 10 passengers" });
  const ages = childrenAges(booking);
  if (ages.length) rows.push({ label: "Children's ages", value: ages.join(", ") });
  const inclusions = CHANIA_TOUR_INCLUSIONS[booking.product_id];
  if (inclusions) rows.push({ label: "Included", value: inclusions.summary });
  if (audience === "ops" && departure) {
    const confirmation = departure.supplier.vehicleConfirmation;
    rows.push({
      label: "Vehicle status",
      value: `6-seat minivan ${departure.supplier.vehicles.minivan6}; 10-seat Sprinter ${departure.supplier.vehicles.sprinter10}; online cap ${departureCapacity(departure)}${
        confirmation
          ? ` (${confirmation.flexible ? "one flexible vehicle, " : ""}${confirmation.source}; written reference ${confirmation.writtenReference ?? "none"}${
              !confirmation.writtenReference && confirmation.writtenCopyStatus ? `, ${confirmation.writtenCopyStatus}` : ""
            })`
          : ""
      }`,
    });
    rows.push({
      label: "Guide status",
      value:
        departure.launchControl === "owner_approval"
          ? "licensed guide per the owner's commercial approval (owner confirmed — supplier correspondence retained externally); assign per booking"
          : departure.supplier.guideReservationVerified
            ? "written coverage confirmed"
            : `${departure.supplier.guide} (no written coverage for this date)`,
    });
  }
  if (audience === "ops" && booking.supplier_reference) rows.push({ label: "Supplier reference", value: booking.supplier_reference });
  if (audience === "ops" && booking.supplier_vehicle) rows.push({ label: "Vehicle confirmed", value: booking.supplier_vehicle });
  if (audience === "ops" && booking.status === "action_required") {
    rows.push({ label: "ACTION REQUIRED", value: booking.action_reason ?? "see alert" });
  }
  return rows;
}

/**
 * Payment details for the acknowledgement email, which is the customer's record of payment.
 * Stripe's own receipt emails are not relied on (the account setting cannot be verified via the API).
 */
/** STATEMENT_DESCRIPTOR_DISPLAY is only set once the descriptor customers see has been verified. */
export function paymentRows(booking: BookingRow, env: Pick<Env, "STATEMENT_DESCRIPTOR_DISPLAY">): BookingSummaryRow[] {
  const paidOn = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", day: "numeric", month: "long", year: "numeric" }).format(
    new Date(booking.updated_at || Date.now()),
  );
  const rows: BookingSummaryRow[] = [
    { label: "Payment date", value: paidOn },
    { label: "Charged by", value: "Wow A Tour Limited" },
  ];
  const descriptor = env.STATEMENT_DESCRIPTOR_DISPLAY?.trim();
  if (descriptor) rows.push({ label: "Card statement", value: descriptor });
  if (booking.stripe_payment_intent_id) rows.push({ label: "Payment reference", value: booking.stripe_payment_intent_id });
  return rows;
}

function opsActionSteps(booking: BookingRow): string[] {
  const commercials = findChaniaTour(booking.product_id)?.commercials;
  const minimum = commercials?.minimumPaidSeats ?? 4;
  const cutoffHours = commercials?.supplierConfirmationCutoffHours ?? 48;
  const steps = [
    `Check paid seats on this departure against the minimum of ${minimum} paying passengers (infants included) and the confirmed vehicle.`,
    "Vehicle: 1–6 seats = 6-seat minivan; 7–10 = 10-seat Sprinter (must be confirmed for the date). Never move to the 19-seat vehicle without the customer's consent.",
    "Ask the supplier to confirm vehicle and guide for this departure; record their reference and the vehicle when you confirm.",
    "Confirm the booking (sends the customer confirmation) or decline it (refunds in full automatically).",
    `Departures must be confirmed with the supplier ${cutoffHours} hours before the ship arrives.`,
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

    const commercials = findChaniaTour(booking.product_id)?.commercials;
    const customer = requestedCustomerEmail({
      reference: booking.booking_reference,
      product,
      cruise,
      guests,
      amountLabel,
      customerName: enteredCustomerName(booking),
      brand: destinationBrand,
      extraRows: [...departureRows(booking, "customer"), ...paymentRows(booking, env)],
      departureTerms: commercials
        ? { minimumPassengers: commercials.minimumPaidSeats, decisionHoursBeforeArrival: commercials.operateDecisionHours }
        : undefined,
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
        to: env.OPS_NOTIFY_EMAIL?.trim() || product.supplier.notificationEmail,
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
