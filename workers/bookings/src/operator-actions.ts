import { paymentActionAfterDecline } from "../../../shared/world-booking";
import { findChaniaBookingProduct } from "../../../shared/destinations/chania-products";
import { getBookingByReference, updateBookingState } from "./db";
import { deliverOutboxForBooking } from "./email";
import { fulfillPaidBooking } from "./fulfill";
import { formatMajorMoneyForEmail } from "./logic";
import { enqueueConfirmationEmail, enqueueDeclineEmail } from "./notify";
import { recordOperatorAudit } from "./operator-tokens";
import { syncBookingsToOps } from "./ops-sync";
import { createStripe } from "./stripe";
import { StripeModeError } from "./stripe-guard";
import { raiseOpsAlert } from "./alerts";
import { departurePaidSummary, forcePaidHold, releaseSeats } from "./inventory";
import { VEHICLE_LABELS, VEHICLE_SEATS, type VehicleKey } from "../../../shared/world-booking/departures";
import { notifyAllocationChanges } from "./vehicles";

export type OperatorActionSource = "header" | "token" | "access";

export type OperatorActionContext = {
  source: OperatorActionSource;
  tokenId?: string | null;
  actor?: string | null;
};

export type ConfirmBookingResult =
  | { ok: true; reference: string; status: string; payment_status: string; duplicate?: boolean }
  | { ok: false; code: string; message: string; httpStatus: number };

export type DeclineBookingResult =
  | {
      ok: true;
      reference: string;
      status: string;
      payment_status: string;
      refundId?: string | null;
      refundStatus?: string | null;
      refunded?: boolean;
      amountRefundedCents?: number | null;
      duplicate?: boolean;
    }
  | { ok: false; code: string; message: string; httpStatus: number };

function guestsFromBooking(booking: Awaited<ReturnType<typeof getBookingByReference>> & object) {
  return {
    adults: booking.adults || booking.guest_count,
    children: booking.children,
    infants: booking.infants,
  };
}

async function syncPaidBookingFromStripe(env: Env, booking: NonNullable<Awaited<ReturnType<typeof getBookingByReference>>>) {
  if (!booking.stripe_checkout_session_id) return booking;
  try {
    const stripe = createStripe(env);
    const session = await stripe.checkout.sessions.retrieve(booking.stripe_checkout_session_id);
    if (session.payment_status === "paid") {
      const paymentIntentId =
        typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
      return (await fulfillPaidBooking(env, booking, { paymentIntentId })) ?? booking;
    }
  } catch (err) {
    if (err instanceof StripeModeError) throw err;
    console.warn("operator_stripe_retrieve_failed", String(err));
  }
  return booking;
}

export function normaliseSupplierReference(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 120);
  return trimmed || null;
}

export function normaliseVehicle(raw: unknown): VehicleKey | null {
  return typeof raw === "string" && raw in VEHICLE_SEATS ? (raw as VehicleKey) : null;
}

/**
 * Confirming a booking means the supplier has confirmed a specific vehicle for the departure:
 * the operator records the supplier's reference and the vehicle, which must fit every paid seat.
 * The 19-seat vehicle is a manual path that also needs the customer's recorded consent.
 */
async function vehicleProblem(
  env: Env,
  booking: NonNullable<Awaited<ReturnType<typeof getBookingByReference>>>,
  vehicle: VehicleKey,
  largeVehicleConsent: boolean,
): Promise<string | null> {
  if (vehicle === "sprinter19" && !largeVehicleConsent) {
    return "The 19-seat vehicle is a manual exception: record the customer's consent before confirming it.";
  }
  if (!booking.departure_id) return null;
  const summary = await departurePaidSummary(env, booking.departure_id);
  const seats = Math.max(summary.paidSeats, booking.seats ?? booking.guest_count);
  if (VEHICLE_SEATS[vehicle] < seats) {
    return `The ${VEHICLE_LABELS[vehicle]} cannot carry the ${seats} paid seats on this departure. Choose a larger vehicle confirmed by the supplier.`;
  }
  return null;
}

export async function confirmBooking(
  env: Env,
  reference: string,
  ctx: OperatorActionContext,
  options: { supplierReference?: string | null; vehicle?: string | null; largeVehicleConsent?: boolean } = {},
): Promise<ConfirmBookingResult> {
  const supplierReference = normaliseSupplierReference(options.supplierReference);
  if (!supplierReference) {
    return {
      ok: false,
      code: "SUPPLIER_REFERENCE_REQUIRED",
      message: "Enter the supplier's confirmation reference before confirming.",
      httpStatus: 400,
    };
  }
  const vehicle = normaliseVehicle(options.vehicle);
  if (!vehicle) {
    return {
      ok: false,
      code: "VEHICLE_REQUIRED",
      message: "Choose the vehicle the supplier confirmed (6-seat minivan or 10-seat Sprinter) before confirming.",
      httpStatus: 400,
    };
  }
  let booking = await getBookingByReference(env, reference);
  if (!booking) {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "confirm",
      result: "not_found",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return { ok: false, code: "NOT_FOUND", message: "Booking not found.", httpStatus: 404 };
  }

  if (booking.status === "confirmed") {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "confirm",
      result: "duplicate",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return {
      ok: true,
      reference: booking.booking_reference,
      status: booking.status,
      payment_status: booking.payment_status,
      duplicate: true,
    };
  }

  if (booking.status === "supplier_declined" || booking.payment_status === "refunded") {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "confirm",
      result: "already_declined",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return {
      ok: false,
      code: "ALREADY_DECLINED",
      message: "This booking was declined and refunded. It cannot be confirmed.",
      httpStatus: 409,
    };
  }

  try {
    booking = await syncPaidBookingFromStripe(env, booking);
  } catch (err) {
    if (err instanceof StripeModeError) {
      return { ok: false, code: err.code, message: err.message, httpStatus: 503 };
    }
    throw err;
  }

  if (booking.payment_status !== "paid") {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "confirm",
      result: "not_paid",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return {
      ok: false,
      code: "NOT_PAID",
      message: "Payment is not confirmed yet. Cannot confirm the excursion.",
      httpStatus: 409,
    };
  }

  if (
    booking.status !== "requested" &&
    booking.status !== "supplier_confirmation_pending" &&
    booking.status !== "action_required"
  ) {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "confirm",
      result: `blocked_status_${booking.status}`,
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return {
      ok: false,
      code: "INVALID_STATUS",
      message: "This booking is not awaiting supplier confirmation.",
      httpStatus: 409,
    };
  }

  const problem = await vehicleProblem(env, booking, vehicle, options.largeVehicleConsent === true);
  if (problem) {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "confirm",
      result: "vehicle_rejected",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
      detail: vehicle,
    });
    return { ok: false, code: "VEHICLE_TOO_SMALL", message: problem, httpStatus: 409 };
  }

  if (booking.status === "action_required" && booking.departure_id) {
    // The operator has secured capacity with the supplier outside the configured inventory.
    await forcePaidHold(env, {
      departureId: booking.departure_id,
      bookingReference: booking.booking_reference,
      seats: booking.seats ?? booking.guest_count,
    });
  }
  await updateBookingState(env, booking.booking_reference, {
    status: "confirmed",
    supplier_reference: supplierReference,
    supplier_vehicle: vehicle,
    action_reason: null,
  });
  const updated = await getBookingByReference(env, booking.booking_reference);
  if (updated) {
    await enqueueConfirmationEmail(env, updated);
    await deliverOutboxForBooking(env, updated.booking_reference);
  }

  await recordOperatorAudit(env, {
    bookingReference: reference,
    actionType: "confirm",
    result: "confirmed",
    source: ctx.source,
    tokenId: ctx.tokenId,
    actor: ctx.actor,
    detail: `supplier_ref:${supplierReference};vehicle:${vehicle}${options.largeVehicleConsent ? ";customer_consent:large_vehicle" : ""}`,
  });
  await syncBookingsToOps(env, { reference: booking.booking_reference });

  return {
    ok: true,
    reference: booking.booking_reference,
    status: updated?.status ?? "confirmed",
    payment_status: updated?.payment_status ?? "paid",
  };
}

export async function declineBooking(
  env: Env,
  reference: string,
  ctx: OperatorActionContext,
): Promise<DeclineBookingResult> {
  let booking = await getBookingByReference(env, reference);
  if (!booking) {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "decline",
      result: "not_found",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return { ok: false, code: "NOT_FOUND", message: "Booking not found.", httpStatus: 404 };
  }

  const product = findChaniaBookingProduct(booking.product_id);
  const settlement = product?.paymentSettlement ?? "charge_refund";
  if (paymentActionAfterDecline(settlement) !== "refund") {
    return { ok: false, code: "SETTLEMENT", message: "This product does not refund on decline.", httpStatus: 409 };
  }

  if (booking.payment_status === "refunded" || booking.stripe_refund_id) {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "decline",
      result: "duplicate",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
      detail: booking.stripe_refund_id,
    });
    return {
      ok: true,
      reference: booking.booking_reference,
      status: booking.status === "confirmed" ? booking.status : "supplier_declined",
      payment_status: booking.payment_status === "refunded" ? "refunded" : booking.payment_status,
      refundId: booking.stripe_refund_id,
      refunded: booking.payment_status === "refunded",
      duplicate: true,
    };
  }

  if (booking.status === "confirmed") {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "decline",
      result: "already_confirmed",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return {
      ok: false,
      code: "ALREADY_CONFIRMED",
      message: "This booking is already confirmed. Use manual support if a refund is still required.",
      httpStatus: 409,
    };
  }

  let paymentIntentId = booking.stripe_payment_intent_id;
  try {
    booking = await syncPaidBookingFromStripe(env, booking);
    paymentIntentId = booking.stripe_payment_intent_id ?? paymentIntentId;
  } catch (err) {
    if (err instanceof StripeModeError) {
      return { ok: false, code: err.code, message: err.message, httpStatus: 503 };
    }
    throw err;
  }

  if (booking.payment_status !== "paid" && booking.payment_status !== "refund_pending") {
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "decline",
      result: "not_paid",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
    });
    return {
      ok: false,
      code: "NOT_PAID",
      message: "Payment is not confirmed yet. Cannot refund.",
      httpStatus: 409,
    };
  }

  if (!paymentIntentId) {
    return { ok: false, code: "NO_PAYMENT", message: "No Stripe payment to refund.", httpStatus: 409 };
  }

  try {
    const stripe = createStripe(env);
    const refund = await stripe.refunds.create(
      {
        payment_intent: paymentIntentId,
        reason: "requested_by_customer",
        metadata: {
          booking_ref: booking.booking_reference,
          product_id: booking.product_id,
          destination: booking.destination_id,
        },
      },
      { idempotencyKey: `refund:${booking.booking_reference}` },
    );

    await updateBookingState(env, booking.booking_reference, {
      status: "supplier_declined",
      payment_status: refund.status === "succeeded" ? "refunded" : "refund_pending",
      stripe_payment_intent_id: paymentIntentId,
      stripe_refund_id: refund.id,
      action_reason: null,
    });
    await releaseSeats(env, booking.booking_reference, "declined_refunded");
    await notifyAllocationChanges(env).catch((err) => console.error("allocation_notice_failed", String(err).slice(0, 200)));

    const updated = await getBookingByReference(env, booking.booking_reference);
    if (updated) {
      await enqueueDeclineEmail(
        env,
        updated,
        formatMajorMoneyForEmail(Math.round((refund.amount ?? updated.amount_total_cents) / 100), updated.currency),
      );
      await deliverOutboxForBooking(env, updated.booking_reference);
    }

    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "decline",
      result: refund.status === "succeeded" ? "refunded" : "refund_pending",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
      detail: refund.id,
    });
    await syncBookingsToOps(env, { reference: booking.booking_reference });

    return {
      ok: true,
      reference: booking.booking_reference,
      status: updated?.status ?? "supplier_declined",
      payment_status: updated?.payment_status ?? "refunded",
      refundId: refund.id,
      refundStatus: refund.status,
      refunded: refund.status === "succeeded",
      amountRefundedCents: refund.amount,
    };
  } catch (err) {
    if (err instanceof StripeModeError) {
      return { ok: false, code: err.code, message: err.message, httpStatus: 503 };
    }
    console.error("operator_refund_failed", String(err));
    await recordOperatorAudit(env, {
      bookingReference: reference,
      actionType: "decline",
      result: "refund_failed",
      source: ctx.source,
      tokenId: ctx.tokenId,
      actor: ctx.actor,
      detail: String(err).slice(0, 200),
    });
    await raiseOpsAlert(env, {
      kind: "refund_failed",
      severity: "critical",
      message: `Refund for ${booking.booking_reference} could not be created: ${String(err).slice(0, 160)}`,
      dedupeKey: `refund_failed:${booking.booking_reference}`,
      bookingReference: booking.booking_reference,
      departureId: booking.departure_id,
      stripeObjectId: paymentIntentId,
    });
    return { ok: false, code: "REFUND", message: "Could not create Stripe refund.", httpStatus: 502 };
  }
}

export { guestsFromBooking };
