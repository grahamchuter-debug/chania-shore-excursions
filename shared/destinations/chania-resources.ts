import type { DepartureConfig } from "../world-booking/departures";
import { TEST_POOL_ONE_GUIDE, TEST_POOL_ONE_VEHICLE } from "./chania-departures";

/**
 * Supplier resources shared by every Chania tour on a date: vehicles by size and guides by type.
 *
 * A departure can take seats only after it has exclusively claimed a vehicle (and, when the tour needs
 * one, a guide) from its pool; the Worker makes those claims in the same D1 transaction as the seat
 * hold, so two tours can never be given the same vehicle or guide.
 *
 * Counts here are CONFIRMED resources only. The supplier says up to 6 vehicles and 6 licensed guides a
 * day are possible with notice: that is potential, never inventory, so every real 2027 pool is zero
 * until the supplier confirms vehicles and guides for that date in writing.
 * The 19-seat Sprinter is never pooled (manual admin path with customer consent only).
 */

export type GuideKind = "licensed" | "english";

export type PoolCounts = {
  minivan6: number;
  sprinter10: number;
  licensedGuides: number;
  englishGuides: number;
};

export type ResourcePool = PoolCounts & {
  key: string;
  verified: boolean;
  source: string;
};

/** null = the tour never needs a guide; fromSeats = occupied seats at which a guide must be claimed. */
export type GuideRequirement = { kind: GuideKind; fromSeats: number } | null;

export const SUPPLIER_STATED_POTENTIAL = {
  vehiclesPerDay: 6,
  licensedGuidesPerDay: 6,
  note: "Owner-supplied written statement: up to 6 vehicles and 6 licensed guides per day with notice. Potential only, never inventory.",
} as const;

const NOT_CONFIRMED = "No supplier confirmation for this date yet.";

const TEST_POOLS: Readonly<Record<string, ResourcePool>> = {
  [TEST_POOL_ONE_GUIDE]: { key: TEST_POOL_ONE_GUIDE, minivan6: 2, sprinter10: 0, licensedGuides: 1, englishGuides: 0, verified: true, source: "TEST" },
  [TEST_POOL_ONE_VEHICLE]: { key: TEST_POOL_ONE_VEHICLE, minivan6: 1, sprinter10: 0, licensedGuides: 2, englishGuides: 0, verified: true, source: "TEST" },
  "TEST-POOL-FAL-GUIDE": { key: "TEST-POOL-FAL-GUIDE", minivan6: 1, sprinter10: 1, licensedGuides: 0, englishGuides: 1, verified: true, source: "TEST" },
  "TEST-POOL-FAL-NOGUIDE": { key: "TEST-POOL-FAL-NOGUIDE", minivan6: 1, sprinter10: 1, licensedGuides: 0, englishGuides: 0, verified: true, source: "TEST" },
};

/**
 * Confirmed 2027 pools by date. Empty on purpose: add a date only when the supplier has confirmed
 * its vehicles and guides in writing, with the reference in `source`.
 */
export const CHANIA_RESOURCE_POOLS_2027: Readonly<Record<string, ResourcePool>> = {};

/**
 * The pool a departure draws from. Real departures share the pool of their date; TEST rows without an
 * explicit pool get a private one mirroring their own vehicle and guide flags.
 */
export function resourcePoolFor(departure: DepartureConfig): ResourcePool {
  if (departure.resourcePool) {
    const pool = TEST_POOLS[departure.resourcePool] ?? CHANIA_RESOURCE_POOLS_2027[departure.resourcePool];
    if (pool) return pool;
  }
  if (departure.testOnly) {
    const v = departure.supplier.vehicles;
    return {
      key: `TEST-DEP-${departure.id}`,
      minivan6: v.minivan6 === "confirmed" ? 1 : 0,
      sprinter10: v.sprinter10 === "confirmed" || v.sprinter10 === "guaranteed" ? 1 : 0,
      licensedGuides: departure.supplier.guide === "confirmed" ? 1 : 0,
      englishGuides: 0,
      verified: true,
      source: "TEST",
    };
  }
  return (
    CHANIA_RESOURCE_POOLS_2027[departure.date] ?? {
      key: departure.date,
      minivan6: 0,
      sprinter10: 0,
      licensedGuides: 0,
      englishGuides: 0,
      verified: false,
      source: NOT_CONFIRMED,
    }
  );
}

export function guidesOfKind(pool: PoolCounts, kind: GuideKind): number {
  return kind === "licensed" ? pool.licensedGuides : pool.englishGuides;
}

/** Largest group the pool could serve on its own (ignores other departures' claims). */
export function poolSeatCap(pool: PoolCounts, guide: GuideRequirement): number {
  const vehicleSeats = pool.sprinter10 > 0 ? 10 : pool.minivan6 > 0 ? 6 : 0;
  if (!guide || guidesOfKind(pool, guide.kind) > 0) return vehicleSeats;
  return Math.min(vehicleSeats, guide.fromSeats - 1);
}
