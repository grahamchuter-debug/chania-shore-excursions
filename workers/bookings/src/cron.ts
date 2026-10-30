import { creteToday, minimumPaidSeatsFor, operateDecisionTime, saleCutoff } from "../../../shared/world-booking/departures";
import { APTERA_PRODUCT_ID } from "../../../shared/destinations/chania-products";
import { raiseOpsAlert } from "./alerts";
import { scheduledProduct } from "./catalogue";
import { getBookingByReference, retireUnpaidBooking, updateBookingState } from "./db";
import { deliverPendingOutbox } from "./email";
import { activePaidBookingRefs, departurePaidSummary, sweepExpiredHolds } from "./inventory";
import { syncBookingsToOps } from "./ops-sync";
import { checkDepartureViability, notifyAllocationChanges, type ViabilityReport } from "./vehicles";

export type CronReport = {
  holdsReleased: number;
  bookingsExpired: number;
  departuresBelowMinimum: string[];
  departuresAwaitingConfirmation: string[];
  allocationNotices: number;
  viability: ViabilityReport;
};

/** Closes unpaid bookings whose seat hold has lapsed (abandoned checkouts). */
export async function releaseAbandonedCheckouts(env: Env, now = new Date()): Promise<{ holds: number; bookings: number }> {
  const refs = await sweepExpiredHolds(env, now);
  let bookings = 0;
  for (const ref of refs) {
    if (await retireUnpaidBooking(env, ref, "cancelled", "hold_expired")) bookings += 1;
  }
  return { holds: refs.length, bookings };
}

/**
 * At the run/cancel decision point (operateDecisionHours before arrival), a departure below its
 * paid minimum (with nothing yet confirmed) is put in front of ops: each paid booking becomes
 * action_required and one alert is raised. Ops then either runs it anyway (confirm) or declines
 * each booking, which refunds in full through the existing decline flow. At the supplier cutoff,
 * a departure that met the minimum but is still unconfirmed raises a reminder.
 * Nothing is cancelled or refunded automatically.
 */
export async function checkMinimumsAtCutoff(
  env: Env,
  now = new Date(),
): Promise<{ belowMinimum: string[]; awaitingConfirmation: string[] }> {
  const scheduled = scheduledProduct(env, APTERA_PRODUCT_ID);
  const belowMinimum: string[] = [];
  const awaitingConfirmation: string[] = [];
  if (!scheduled) return { belowMinimum, awaitingConfirmation };
  const today = creteToday(now);

  for (const departure of scheduled.departures) {
    if (departure.date < today) continue;
    const decisionDue = now.getTime() >= operateDecisionTime(departure, scheduled.commercials).getTime();
    const cutoffReached = now.getTime() >= saleCutoff(departure, scheduled.commercials, false).getTime();
    if (!decisionDue && !cutoffReached) continue;
    const summary = await departurePaidSummary(env, departure.id);
    if (summary.paidBookings === 0 || summary.confirmedBookings > 0) continue;

    const minimum = minimumPaidSeatsFor(departure, scheduled.commercials);
    const refs = await activePaidBookingRefs(env, departure.id);
    if (summary.paidSeats < minimum) {
      belowMinimum.push(departure.id);
      for (const ref of refs) {
        const booking = await getBookingByReference(env, ref);
        if (!booking || booking.status === "action_required" || booking.status === "confirmed") continue;
        await updateBookingState(env, ref, { status: "action_required", action_reason: "minimum_not_met_at_cutoff" });
      }
      await raiseOpsAlert(env, {
        kind: "minimum_not_met_at_cutoff",
        severity: "critical",
        message: `${departure.date} (${departure.shipName}): ${summary.paidSeats} paying passengers, minimum ${minimum}. Run/cancel decision due now: run it anyway, or decline each booking to refund in full (${refs.join(", ")}).`,
        dedupeKey: `minimum_not_met:${departure.id}`,
        departureId: departure.id,
        detail: { paidSeats: summary.paidSeats, minimum, bookings: refs },
      });
    } else if (cutoffReached) {
      awaitingConfirmation.push(departure.id);
      await raiseOpsAlert(env, {
        kind: "cutoff_reached_unconfirmed",
        severity: "warning",
        message: `${departure.date} (${departure.shipName}) has ${summary.paidSeats} paying passengers (minimum ${minimum}) and reached the supplier cutoff without a confirmed booking. Confirm vehicle and guide with the supplier now.`,
        dedupeKey: `cutoff_unconfirmed:${departure.id}`,
        departureId: departure.id,
        detail: { paidSeats: summary.paidSeats, minimum, bookings: refs },
      });
    }
  }
  return { belowMinimum, awaitingConfirmation };
}

export async function runScheduledJobs(env: Env, now = new Date()): Promise<CronReport> {
  const report: CronReport = {
    holdsReleased: 0,
    bookingsExpired: 0,
    departuresBelowMinimum: [],
    departuresAwaitingConfirmation: [],
    allocationNotices: 0,
    viability: { belowMinimum: [], projectedLoss: [], sprinterUnconfirmed: [] },
  };
  try {
    const released = await releaseAbandonedCheckouts(env, now);
    report.holdsReleased = released.holds;
    report.bookingsExpired = released.bookings;
  } catch (err) {
    console.error("cron_sweep_failed", String(err).slice(0, 200));
  }
  try {
    const minimums = await checkMinimumsAtCutoff(env, now);
    report.departuresBelowMinimum = minimums.belowMinimum;
    report.departuresAwaitingConfirmation = minimums.awaitingConfirmation;
  } catch (err) {
    console.error("cron_minimum_check_failed", String(err).slice(0, 200));
  }
  try {
    report.allocationNotices = await notifyAllocationChanges(env);
  } catch (err) {
    console.error("cron_allocation_notice_failed", String(err).slice(0, 200));
  }
  try {
    report.viability = await checkDepartureViability(env, now);
  } catch (err) {
    console.error("cron_viability_check_failed", String(err).slice(0, 200));
  }
  try {
    await deliverPendingOutbox(env);
  } catch (err) {
    console.error("cron_outbox_failed", String(err).slice(0, 200));
  }
  try {
    await syncBookingsToOps(env);
  } catch (err) {
    console.error("cron_ops_sync_failed", String(err).slice(0, 200));
  }
  console.info(JSON.stringify({ cron: true, ...report }));
  return report;
}
