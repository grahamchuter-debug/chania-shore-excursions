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
import { raiseOpsAlert } from "./alerts";
import { findDeparture, scheduledProducts, type CatalogueEnv } from "./catalogue";
import { warningHoursFor } from "./channels";
import {
  departurePaidSummary,
  getAllocation,
  claimAllocationNotice,
  unnotifiedAllocationChanges,
  type DeparturePaidSummary,
} from "./inventory";

type VehicleEnv = CatalogueEnv & { DB: D1Database; SUPPLIER_COSTS_JSON?: string; OPS_ALERT_EMAIL?: string };

/** Per-product private costs. Per-guest amounts are what WE pay (admissions, tastings) by age band. */
export type ProductCosts = {
  guideCents: number;
  /** Occupied seats from which the guide is needed (1 = always; 10 = Falassarna English-speaking guide). */
  guideFromSeats: number;
  perAdultCents: number;
  perChildCents: number;
  perInfantCents: number;
};

/** Private channel economics (never public): retail and net per product, commission %, and whether verified. */
export type ChannelEconomics = {
  status: "verified" | "assumed";
  commissionPercent: number;
  retailCents: Record<string, number>;
  netCents: Record<string, number>;
};

export type SupplierCosts = {
  currency: string;
  vehicleCents: Record<VehicleKey, number>;
  guideCents: number;
  admissionCentsPerSeat: number;
  tastingCentsPerSeat: number;
  stripeFeePercent: number;
  stripeFeeFixedCents: number;
  products: Record<string, ProductCosts>;
  channels: Record<string, ChannelEconomics>;
};

export type PartyCounts = { adults: number; children: number; infants: number };

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function parseProducts(raw: unknown): Record<string, ProductCosts> {
  const out: Record<string, ProductCosts> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, value] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
    const guideCents = nonNegativeInt(value?.guideCents);
    const guideFromSeats = nonNegativeInt(value?.guideFromSeats);
    if (guideCents == null || guideFromSeats == null) continue;
    out[id] = {
      guideCents,
      guideFromSeats: Math.max(1, guideFromSeats),
      perAdultCents: nonNegativeInt(value.perAdultCents) ?? 0,
      perChildCents: nonNegativeInt(value.perChildCents) ?? 0,
      perInfantCents: nonNegativeInt(value.perInfantCents) ?? 0,
    };
  }
  return out;
}

function centsMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = nonNegativeInt(v);
    if (n != null) out[k] = n;
  }
  return out;
}

function parseChannels(raw: unknown): Record<string, ChannelEconomics> {
  const out: Record<string, ChannelEconomics> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, value] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
    const pct = value?.commissionPercent;
    if (typeof pct !== "number" || pct < 0 || pct >= 100) continue;
    out[id] = {
      status: value.status === "verified" ? "verified" : "assumed",
      commissionPercent: pct,
      retailCents: centsMap(value.retailCents),
      netCents: centsMap(value.netCents),
    };
  }
  return out;
}

/** Costs for one product; falls back to the flat (Aptera) fields for older secrets. */
export function productCosts(costs: SupplierCosts, productId: string): ProductCosts {
  return (
    costs.products[productId] ?? {
      guideCents: costs.guideCents,
      guideFromSeats: 1,
      perAdultCents: costs.admissionCentsPerSeat + costs.tastingCentsPerSeat,
      perChildCents: costs.admissionCentsPerSeat + costs.tastingCentsPerSeat,
      perInfantCents: costs.admissionCentsPerSeat + costs.tastingCentsPerSeat,
    }
  );
}

/** Supplier cost of a departure for a product: vehicle + guide when needed + per-guest admissions/tastings. */
export function productDepartureCostCents(costs: SupplierCosts, productId: string, vehicle: VehicleKey, party: PartyCounts): number {
  const p = productCosts(costs, productId);
  const seats = party.adults + party.children + party.infants;
  const guide = seats >= p.guideFromSeats ? p.guideCents : 0;
  return costs.vehicleCents[vehicle] + guide + p.perAdultCents * party.adults + p.perChildCents * party.children + p.perInfantCents * party.infants;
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
      products: parseProducts(parsed.products),
      channels: parseChannels(parsed.channels),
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
export function projectDeparture(summary: DeparturePaidSummary, costs: SupplierCosts | null, productId?: string): DepartureProjection {
  const vehicle = vehicleForSeats(summary.paidSeats);
  const stripeFeesCents = costs
    ? Math.round((summary.revenueCents * costs.stripeFeePercent) / 100) + costs.stripeFeeFixedCents * summary.paidBookings
    : 0;
  if (!costs || !vehicle) {
    return { vehicle, revenueCents: summary.revenueCents, stripeFeesCents, supplierCostCents: null, grossProfitCents: null };
  }
  const supplierCostCents = productId
    ? productDepartureCostCents(costs, productId, vehicle, { adults: summary.adults, children: summary.children, infants: summary.infants })
    : departureCostCents(costs, vehicle, summary.paidSeats);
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
      const flexibleDownsize =
        from === "sprinter10" && to === "minivan6" && departure?.supplier.vehicleConfirmation?.flexible === true
          ? " The supplier confirmed this vehicle can be resized: ask them to switch to the 6-seat minivan if that still suits the booking."
          : "";
      await raiseOpsAlert(env, {
        kind: "vehicle_allocation_changed",
        severity: sprinterMissing ? "critical" : to == null ? "info" : "warning",
        message: `${departure?.date ?? row.departure_id} (${departure?.shipName ?? "unknown ship"}): ${what}. Update the supplier booking yourself; nothing was sent to the supplier.${sprinterMissing ? " The 10-seat Sprinter is NOT confirmed for this date." : ""}${flexibleDownsize}`,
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
  const costs = supplierCosts(env);
  const today = creteToday(now);

  for (const scheduled of scheduledProducts(env)) {
    const warningHours = warningHoursFor(scheduled.commercials);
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

      const windows = warningHours.filter((w) => now.getTime() >= arrival - w.hours * 3_600_000);
      if (!windows.length) continue;
      const window = windows.reduce((a, b) => (b.hours < a.hours ? b : a));
      const summary = await departurePaidSummary(env, departure.id);
      if (summary.paidBookings === 0) continue;

      const minimum = minimumPaidSeatsFor(departure, scheduled.commercials);
      if (summary.paidSeats < minimum) {
        report.belowMinimum.push(departure.id);
        await raiseOpsAlert(env, {
          kind: "below_minimum_warning",
          severity: "warning",
          message: `T-${window.hours}h (${window.reason}): ${scheduled.product.name}, ${departure.date} (${departure.shipName}) has ${summary.paidSeats} paying passengers, minimum ${minimum}. The run/cancel decision is due ${scheduled.commercials.operateDecisionHours}h before arrival. Nothing has been cancelled.`,
          dedupeKey: `below_minimum_warning:${departure.id}:T-${window.hours}h`,
          departureId: departure.id,
          detail: { paidSeats: summary.paidSeats, minimum, windowHours: window.hours, reason: window.reason },
        });
      }

      const projection = projectDeparture(summary, costs, scheduled.product.id);
      if (projection.grossProfitCents != null && projection.grossProfitCents < 0) {
        report.projectedLoss.push(departure.id);
        await raiseOpsAlert(env, {
          kind: "projected_loss",
          severity: "warning",
          message: `T-${window.hours}h: ${scheduled.product.name}, ${departure.date} (${departure.shipName}) projects a loss of ${eur(-projection.grossProfitCents)} on the ${label(projection.vehicle)} (${summary.paidSeats} paying, revenue ${eur(projection.revenueCents)}, est. Stripe ${eur(projection.stripeFeesCents)}, supplier incl. guide/admissions/tastings ${eur(projection.supplierCostCents ?? 0)}). Alert only.`,
          dedupeKey: `projected_loss:${departure.id}:T-${window.hours}h`,
          departureId: departure.id,
          detail: { ...projection, windowHours: window.hours },
        });
      }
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
  const confirmation = departure.supplier.vehicleConfirmation;
  return [
    [VEHICLE_LABELS.minivan6, departure.supplier.vehicles.minivan6],
    [VEHICLE_LABELS.sprinter10, departure.supplier.vehicles.sprinter10],
    [VEHICLE_LABELS.sprinter19, "manual only (admin, with customer consent)"],
    ...(confirmation
      ? ([
          [
            "Vehicle confirmation",
            `SUPPLIER CONFIRMED${confirmation.flexible ? " — one vehicle, resizable minivan ↔ Sprinter" : ""} (${confirmation.source})`,
          ],
          [
            "Written reference",
            confirmation.writtenReference ?? confirmation.writtenCopyStatus ?? "none recorded",
          ],
        ] as Array<[string, string]>)
      : []),
    [
      "Guide",
      departure.launchControl === "owner_approval"
        ? "per the owner's commercial approval; assign per booking"
        : `${departure.supplier.guide}${departure.supplier.guideReservationVerified ? "" : " (date coverage unverified)"}`,
    ],
  ];
}
