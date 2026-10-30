/**
 * Vehicle allocation notices, private supplier costs and departure viability checks.
 *
 * Supplier costs come only from the SUPPLIER_COSTS_JSON Worker secret. They are used for admin
 * pages and internal ops alerts, and are never returned by public endpoints or put in customer email.
 * Everything here is alert-only: nothing is cancelled, refunded or sent to the supplier automatically.
 */
import {
  VEHICLE_LABELS,
  VEHICLE_SEATS,
  creteLocalToUtc,
  creteToday,
  minimumPaidSeatsFor,
  sprinterConfirmed,
  vehicleForSeats,
  type DepartureConfig,
  type VehicleKey,
} from "../../../shared/world-booking/departures";
import { APTERA_PRODUCT_ID } from "../../../shared/destinations/chania-products";
import { raiseOpsAlert } from "./alerts";
import { findDeparture, scheduledProduct, type CatalogueEnv } from "./catalogue";
import {
  departurePaidSummary,
  getAllocation,
  claimAllocationNotice,
  unnotifiedAllocationChanges,
  type DeparturePaidSummary,
} from "./inventory";

type VehicleEnv = CatalogueEnv & { DB: D1Database; SUPPLIER_COSTS_JSON?: string; OPS_ALERT_EMAIL?: string };

export type SupplierCosts = {
  currency: string;
  vehicleCents: Record<VehicleKey, number>;
  guideCents: number;
  admissionCentsPerSeat: number;
  tastingCentsPerSeat: number;
  stripeFeePercent: number;
  stripeFeeFixedCents: number;
};

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** Parses the private cost model. Returns null (and never throws) when it is missing or malformed. */
export function supplierCosts(env: { SUPPLIER_COSTS_JSON?: string }): SupplierCosts | null {
  const raw = env.SUPPLIER_COSTS_JSON?.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const vehicles = (parsed.vehicleCents ?? {}) as Record<string, unknown>;
    const minivan6 = nonNegativeInt(vehicles.minivan6);
    const sprinter10 = nonNegativeInt(vehicles.sprinter10);
    const sprinter19 = nonNegativeInt(vehicles.sprinter19);
    const guideCents = nonNegativeInt(parsed.guideCents);
    const percent = typeof parsed.stripeFeePercent === "number" && parsed.stripeFeePercent >= 0 ? parsed.stripeFeePercent : null;
    const fixed = nonNegativeInt(parsed.stripeFeeFixedCents);
    if (minivan6 == null || sprinter10 == null || sprinter19 == null || guideCents == null || percent == null || fixed == null) {
      return null;
    }
    return {
      currency: typeof parsed.currency === "string" ? parsed.currency : "EUR",
      vehicleCents: { minivan6, sprinter10, sprinter19 },
      guideCents,
      admissionCentsPerSeat: nonNegativeInt(parsed.admissionCentsPerSeat) ?? 0,
      tastingCentsPerSeat: nonNegativeInt(parsed.tastingCentsPerSeat) ?? 0,
      stripeFeePercent: percent,
      stripeFeeFixedCents: fixed,
    };
  } catch {
    return null;
  }
}

export function departureCostCents(costs: SupplierCosts, vehicle: VehicleKey, seats: number): number {
  return costs.vehicleCents[vehicle] + costs.guideCents + (costs.admissionCentsPerSeat + costs.tastingCentsPerSeat) * seats;
}

export type DepartureProjection = {
  vehicle: VehicleKey | null;
  revenueCents: number;
  stripeFeesCents: number;
  supplierCostCents: number | null;
  grossProfitCents: number | null;
};

/** Projected gross profit for the paid bookings on a departure, using the vehicle they need. */
export function projectDeparture(summary: DeparturePaidSummary, costs: SupplierCosts | null): DepartureProjection {
  const vehicle = vehicleForSeats(summary.paidSeats);
  const stripeFeesCents = costs
    ? Math.round((summary.revenueCents * costs.stripeFeePercent) / 100) + costs.stripeFeeFixedCents * summary.paidBookings
    : 0;
  if (!costs || !vehicle) {
    return { vehicle, revenueCents: summary.revenueCents, stripeFeesCents, supplierCostCents: null, grossProfitCents: null };
  }
  const supplierCostCents = departureCostCents(costs, vehicle, summary.paidSeats);
  return {
    vehicle,
    revenueCents: summary.revenueCents,
    stripeFeesCents,
    supplierCostCents,
    grossProfitCents: summary.revenueCents - stripeFeesCents - supplierCostCents,
  };
}

function label(vehicle: string | null): string {
  return vehicle && vehicle in VEHICLE_LABELS ? VEHICLE_LABELS[vehicle as VehicleKey] : "no vehicle";
}

function eur(cents: number): string {
  return `€${(cents / 100).toFixed(2)}`;
}

/**
 * Raises an admin notice whenever the vehicle needed for a departure's PAID seats changes
 * (6-seat -> 10-seat after a 7th seat is paid, or back to the minivan after cancellations).
 * Never contacts the supplier.
 */
export async function notifyAllocationChanges(env: VehicleEnv): Promise<number> {
  let raised = 0;
  for (const row of await unnotifiedAllocationChanges(env)) {
    const from = row.notified_vehicle;
    const to = row.paid_vehicle;
    if (!(await claimAllocationNotice(env, row.departure_id, from, to))) continue;
    const departure = findDeparture(env, row.departure_id);
    const firstAllocation = from == null && to === "minivan6";
    if (!firstAllocation) {
      const what =
        to == null
          ? `no paid seats remain (was ${label(from)})`
          : `paid seats now ${row.paid_seats}: allocation ${from ? `changed from ${label(from)} to` : "is"} ${label(to)}`;
      const sprinterMissing = to === "sprinter10" && departure != null && !sprinterConfirmed(departure);
      await raiseOpsAlert(env, {
        kind: "vehicle_allocation_changed",
        severity: sprinterMissing ? "critical" : to == null ? "info" : "warning",
        message: `${departure?.date ?? row.departure_id} (${departure?.shipName ?? "unknown ship"}): ${what}. Update the supplier booking yourself; nothing was sent to the supplier.${sprinterMissing ? " The 10-seat Sprinter is NOT confirmed for this date." : ""}`,
        dedupeKey: `vehicle_allocation:${row.departure_id}:${from ?? "none"}->${to ?? "none"}:${row.updated_at}`,
        departureId: row.departure_id,
        detail: { from, to, paidSeats: row.paid_seats, occupiedSeats: row.occupied_seats },
      });
      raised += 1;
    }
  }
  return raised;
}

export type ViabilityReport = { belowMinimum: string[]; projectedLoss: string[]; sprinterUnconfirmed: string[] };

/**
 * Alert-only checks at the early-warning points (T-7 days and T-72h by default):
 * below the paid minimum, projected loss on the vehicle the paid seats need, and 7+ seats
 * without a confirmed 10-seat Sprinter (checked at any time). Never cancels anything.
 */
export async function checkDepartureViability(env: VehicleEnv, now = new Date()): Promise<ViabilityReport> {
  const report: ViabilityReport = { belowMinimum: [], projectedLoss: [], sprinterUnconfirmed: [] };
  const scheduled = scheduledProduct(env, APTERA_PRODUCT_ID);
  if (!scheduled) return report;
  const costs = supplierCosts(env);
  const today = creteToday(now);

  for (const departure of scheduled.departures) {
    if (departure.date < today) continue;
    const arrival = creteLocalToUtc(departure.date, departure.portArrival).getTime();
    if (now.getTime() >= arrival) continue;
    const allocation = await getAllocation(env, departure.id);
    const occupied = allocation?.occupied_seats ?? 0;

    if (occupied > VEHICLE_SEATS.minivan6 && !sprinterConfirmed(departure)) {
      report.sprinterUnconfirmed.push(departure.id);
      await raiseOpsAlert(env, {
        kind: "sprinter_not_confirmed",
        severity: "critical",
        message: `${departure.date} (${departure.shipName}) has ${occupied} seats taken but the 10-seat Sprinter is not confirmed for this date. Secure the Sprinter with the supplier or decline bookings above 6 (full refund).`,
        dedupeKey: `sprinter_unconfirmed:${departure.id}:${occupied}`,
        departureId: departure.id,
        detail: { occupiedSeats: occupied, sprinter10: departure.supplier.vehicles.sprinter10 },
      });
    }

    const windows = scheduled.commercials.earlyWarningHours.filter((h) => now.getTime() >= arrival - h * 3_600_000);
    if (!windows.length) continue;
    const window = Math.min(...windows);
    const summary = await departurePaidSummary(env, departure.id);
    if (summary.paidBookings === 0) continue;

    const minimum = minimumPaidSeatsFor(departure, scheduled.commercials);
    if (summary.paidSeats < minimum) {
      report.belowMinimum.push(departure.id);
      await raiseOpsAlert(env, {
        kind: "below_minimum_warning",
        severity: "warning",
        message: `T-${window}h: ${departure.date} (${departure.shipName}) has ${summary.paidSeats} paying passengers, minimum ${minimum}. The run/cancel decision is due ${scheduled.commercials.operateDecisionHours}h before arrival. Nothing has been cancelled.`,
        dedupeKey: `below_minimum_warning:${departure.id}:T-${window}h`,
        departureId: departure.id,
        detail: { paidSeats: summary.paidSeats, minimum, windowHours: window },
      });
    }

    const projection = projectDeparture(summary, costs);
    if (projection.grossProfitCents != null && projection.grossProfitCents < 0) {
      report.projectedLoss.push(departure.id);
      await raiseOpsAlert(env, {
        kind: "projected_loss",
        severity: "warning",
        message: `T-${window}h: ${departure.date} (${departure.shipName}) projects a loss of ${eur(-projection.grossProfitCents)} on the ${label(projection.vehicle)} (${summary.paidSeats} paying, revenue ${eur(projection.revenueCents)}, est. Stripe ${eur(projection.stripeFeesCents)}, supplier ${eur(projection.supplierCostCents ?? 0)}). Alert only.`,
        dedupeKey: `projected_loss:${departure.id}:T-${window}h`,
        departureId: departure.id,
        detail: { ...projection, windowHours: window },
      });
    }
  }
  return report;
}

/** Confirm-form fields shared by the admin and the token review page. */
export function vehicleFormFieldsHtml(style = ""): string {
  const s = style ? ` style="${style}"` : "";
  return `<label class="label small" for="vehicle">Vehicle the supplier confirmed</label>
    <select id="vehicle" name="vehicle" required${s}>
      <option value="">Choose…</option>
      <option value="minivan6">${VEHICLE_LABELS.minivan6} (1–6 seats)</option>
      <option value="sprinter10">${VEHICLE_LABELS.sprinter10} (7–10 seats)</option>
      <option value="sprinter19">${VEHICLE_LABELS.sprinter19} (manual exception)</option>
    </select>
    <label class="small"><input type="checkbox" name="largeVehicleConsent" value="yes"> Customer agreed in writing to the 19-seat vehicle (manual exception only)</label>`;
}

export function vehicleStatusRows(departure: DepartureConfig): Array<[string, string]> {
  return [
    [VEHICLE_LABELS.minivan6, departure.supplier.vehicles.minivan6],
    [VEHICLE_LABELS.sprinter10, departure.supplier.vehicles.sprinter10],
    [VEHICLE_LABELS.sprinter19, "manual only (admin, with customer consent)"],
    ["Guide", `${departure.supplier.guide}${departure.supplier.guideReservationVerified ? "" : " (date match unverified)"}`],
  ];
}
