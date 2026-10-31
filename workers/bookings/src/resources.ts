/**
 * Exclusive supplier resource claims (vehicles by size, guides by type) shared across Chania tours.
 *
 * Every statement here is conditional and is meant to run inside the same D1 batch (one transaction)
 * as the seat write it supports:
 *   pool sync -> drop lapsed claims -> claim/upgrade vehicle -> claim guide -> seat write -> guard
 * The guard aborts the batch when the seat write did not happen, so claims are never left behind by a
 * failed booking, and the claim counts are always checked against the pool inside the transaction.
 */
import type { GuideRequirement, ResourcePool } from "../../../shared/destinations/chania-resources";
import { VEHICLE_SEATS } from "../../../shared/world-booking/departures";

type DbEnv = { DB: D1Database };

export type ClaimContext = {
  pool: ResourcePool;
  guide: GuideRequirement;
  /** Owner-controlled departure: a new hold is written only while the owner's release is in force. */
  ownerRelease?: { productId: string };
};

/** Seats a claimed vehicle provides (SQL expression over a `resource` column). */
export const CLAIMED_VEHICLE_SEATS_SQL = `CASE resource WHEN 'minivan6' THEN ${VEHICLE_SEATS.minivan6} WHEN 'sprinter10' THEN ${VEHICLE_SEATS.sprinter10} ELSE 0 END`;

/** Occupied seats on departure ?1, excluding booking ?2, as of ?4. */
const OCCUPIED_EXCLUDING = `(SELECT COALESCE(SUM(seats), 0) FROM seat_holds
  WHERE departure_id = ?1 AND booking_reference <> ?2 AND (status = 'paid' OR (status = 'held' AND expires_at > ?4)))`;

function occupiedOf(departureColumn: string, nowParam: string): string {
  return `(SELECT COALESCE(SUM(h.seats), 0) FROM seat_holds h
    WHERE h.departure_id = ${departureColumn} AND (h.status = 'paid' OR (h.status = 'held' AND h.expires_at > ${nowParam})))`;
}

/** Guide threshold that never triggers, for tours without a guide requirement. */
const NO_GUIDE = 1_000_000;

/** Stands in for a pool without a max_vehicles cap. */
const UNCAPPED_VEHICLES = 1_000_000;

export function poolSyncStatement(env: DbEnv, pool: ResourcePool, nowIso: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO resource_pools (pool_key, minivan6, sprinter10, licensed_guides, english_guides, max_vehicles, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?7, ?6)
     ON CONFLICT(pool_key) DO UPDATE SET
       minivan6 = excluded.minivan6, sprinter10 = excluded.sprinter10,
       licensed_guides = excluded.licensed_guides, english_guides = excluded.english_guides,
       max_vehicles = excluded.max_vehicles, updated_at = excluded.updated_at`,
  ).bind(pool.key, pool.minivan6, pool.sprinter10, pool.licensedGuides, pool.englishGuides, nowIso, pool.maxVehicles ?? null);
}

/** Drops claims whose departure no longer has the occupancy that needs them (expired, released, refunded). */
export function dropLapsedClaimsStatement(env: DbEnv, nowIso: string, poolKey: string | null): D1PreparedStatement {
  return env.DB.prepare(
    `DELETE FROM resource_claims
     WHERE (?2 IS NULL OR pool_key = ?2)
       AND ${occupiedOf("resource_claims.departure_id", "?1")} < min_occupancy`,
  ).bind(nowIso, poolKey);
}

/**
 * Swaps a booking's departure from the Sprinter back to a free minivan once it is down to 6 seats.
 * Scoped to one departure, so it can never hand the same minivan to two departures.
 */
export function downgradeVehicleStatement(env: DbEnv, nowIso: string, bookingReference: string): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE resource_claims SET resource = 'minivan6', updated_at = ?1
     WHERE kind = 'vehicle' AND resource = 'sprinter10'
       AND departure_id = (SELECT departure_id FROM seat_holds WHERE booking_reference = ?2)
       AND ${occupiedOf("resource_claims.departure_id", "?1")} BETWEEN 1 AND ${VEHICLE_SEATS.minivan6}
       AND COALESCE((SELECT p.minivan6 FROM resource_pools p WHERE p.pool_key = resource_claims.pool_key), 0)
           - (SELECT COUNT(*) FROM resource_claims c
              WHERE c.pool_key = resource_claims.pool_key AND c.kind = 'vehicle' AND c.resource = 'minivan6') > 0`,
  ).bind(nowIso, bookingReference);
}

/**
 * Claims (or upgrades) the vehicle departure ?1 needs once booking ?2 adds ?3 seats:
 * keep the current vehicle while it fits; 1–6 prefers a free minivan, else a free Sprinter;
 * 7–10 needs the Sprinter. A departure without a vehicle also needs one of the pool's max_vehicles
 * to be free (a flexible vehicle counts once). No claim is written when nothing fits.
 */
function vehicleClaimStatement(env: DbEnv, ctx: ClaimContext, args: ClaimArgs): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO resource_claims (departure_id, kind, resource, pool_key, min_occupancy, updated_at)
     SELECT ?1, 'vehicle', choice, ?5, 1, ?4 FROM (
       SELECT CASE
         WHEN need > ${VEHICLE_SEATS.sprinter10} THEN NULL
         WHEN need <= ${VEHICLE_SEATS.minivan6} AND cur IS NOT NULL THEN cur
         WHEN need <= ${VEHICLE_SEATS.minivan6} AND free_minivan > 0 AND (cur IS NOT NULL OR free_any > 0) THEN 'minivan6'
         WHEN cur = 'sprinter10' THEN 'sprinter10'
         WHEN free_sprinter > 0 AND (cur IS NOT NULL OR free_any > 0) THEN 'sprinter10'
         ELSE NULL END AS choice
       FROM (SELECT
         ${OCCUPIED_EXCLUDING} + ?3 AS need,
         (SELECT resource FROM resource_claims WHERE departure_id = ?1 AND kind = 'vehicle') AS cur,
         COALESCE((SELECT minivan6 FROM resource_pools WHERE pool_key = ?5), 0)
           - (SELECT COUNT(*) FROM resource_claims WHERE pool_key = ?5 AND kind = 'vehicle' AND resource = 'minivan6' AND departure_id <> ?1) AS free_minivan,
         COALESCE((SELECT sprinter10 FROM resource_pools WHERE pool_key = ?5), 0)
           - (SELECT COUNT(*) FROM resource_claims WHERE pool_key = ?5 AND kind = 'vehicle' AND resource = 'sprinter10' AND departure_id <> ?1) AS free_sprinter,
         COALESCE((SELECT max_vehicles FROM resource_pools WHERE pool_key = ?5), ${UNCAPPED_VEHICLES})
           - (SELECT COUNT(*) FROM resource_claims WHERE pool_key = ?5 AND kind = 'vehicle' AND departure_id <> ?1) AS free_any
       )
     ) WHERE choice IS NOT NULL
     ON CONFLICT(departure_id, kind) DO UPDATE SET resource = excluded.resource, pool_key = excluded.pool_key, updated_at = excluded.updated_at`,
  ).bind(args.departureId, args.bookingReference, args.seats, args.nowIso, ctx.pool.key);
}

/** Claims a free guide of the tour's kind once the departure reaches the tour's guide threshold. */
function guideClaimStatement(env: DbEnv, ctx: ClaimContext, args: ClaimArgs): D1PreparedStatement | null {
  if (!ctx.guide) return null;
  return env.DB.prepare(
    `INSERT INTO resource_claims (departure_id, kind, resource, pool_key, min_occupancy, updated_at)
     SELECT ?1, 'guide', ?6, ?5, ?7, ?4
     WHERE ${OCCUPIED_EXCLUDING} + ?3 >= ?7
       AND NOT EXISTS (SELECT 1 FROM resource_claims WHERE departure_id = ?1 AND kind = 'guide')
       AND COALESCE((SELECT CASE ?6 WHEN 'licensed' THEN licensed_guides ELSE english_guides END FROM resource_pools WHERE pool_key = ?5), 0)
           - (SELECT COUNT(*) FROM resource_claims WHERE pool_key = ?5 AND kind = 'guide' AND resource = ?6) > 0
     ON CONFLICT(departure_id, kind) DO NOTHING`,
  ).bind(args.departureId, args.bookingReference, args.seats, args.nowIso, ctx.pool.key, ctx.guide.kind, ctx.guide.fromSeats);
}

type ClaimArgs = { departureId: string; bookingReference: string; seats: number; nowIso: string };

/** Pool sync, lapsed-claim cleanup and the vehicle/guide claims, in batch order. */
export function claimStatements(env: DbEnv, ctx: ClaimContext, args: ClaimArgs): D1PreparedStatement[] {
  const guide = guideClaimStatement(env, ctx, args);
  return [
    poolSyncStatement(env, ctx.pool, args.nowIso),
    dropLapsedClaimsStatement(env, args.nowIso, ctx.pool.key),
    vehicleClaimStatement(env, ctx, args),
    ...(guide ? [guide] : []),
  ];
}

/**
 * SQL condition (params ?1 departure, ?2 booking, ?3 seats, ?4 now, ?N guide threshold) that the
 * departure's claims cover its occupancy once the booking's seats are added.
 */
export function claimsCoverSql(guideThresholdParam: string): string {
  return `EXISTS (SELECT 1 FROM resource_claims WHERE departure_id = ?1 AND kind = 'vehicle'
      AND ${CLAIMED_VEHICLE_SEATS_SQL} >= ${OCCUPIED_EXCLUDING} + ?3)
    AND (${OCCUPIED_EXCLUDING} + ?3 < ${guideThresholdParam}
      OR EXISTS (SELECT 1 FROM resource_claims WHERE departure_id = ?1 AND kind = 'guide'))`;
}

export function guideThreshold(ctx: ClaimContext): number {
  return ctx.guide?.fromSeats ?? NO_GUIDE;
}

/** Aborts the enclosing batch (CHECK constraint) unless booking ?1's seats are held or paid. */
export function guardStatements(env: DbEnv, bookingReference: string, requirePaid: boolean): D1PreparedStatement[] {
  const statuses = requirePaid ? "('paid')" : "('held', 'paid')";
  return [
    env.DB.prepare(
      `INSERT INTO resource_claim_guard (booking_reference, ok)
       SELECT ?1, EXISTS (SELECT 1 FROM seat_holds WHERE booking_reference = ?1 AND status IN ${statuses})`,
    ).bind(bookingReference),
    env.DB.prepare(`DELETE FROM resource_claim_guard WHERE booking_reference = ?1`).bind(bookingReference),
  ];
}

export function isGuardAbort(err: unknown): boolean {
  return /resource_claim_guard|CHECK constraint failed/i.test(String(err));
}

export type ResourceClaimRow = {
  departure_id: string;
  kind: "vehicle" | "guide";
  resource: string;
  pool_key: string;
  min_occupancy: number;
  updated_at: string;
};

/** Live claims (ignores claims whose holds have lapsed but not yet been swept). */
export async function listClaims(env: DbEnv, poolKey?: string, now = new Date()): Promise<ResourceClaimRow[]> {
  const result = await env.DB.prepare(
    `SELECT * FROM resource_claims
     WHERE (?2 IS NULL OR pool_key = ?2)
       AND ${occupiedOf("resource_claims.departure_id", "?1")} >= min_occupancy
     ORDER BY pool_key, departure_id, kind`,
  )
    .bind(now.toISOString(), poolKey ?? null)
    .all<ResourceClaimRow>();
  return result.results ?? [];
}

/**
 * Seats this departure could still reach given its own claims and what is free in its pool
 * (display and pre-checks only; the batch above is the authority).
 */
export function effectiveSeatCap(ctx: ClaimContext, departureId: string, claims: readonly ResourceClaimRow[]): number {
  const own = claims.filter((c) => c.departure_id === departureId);
  const others = claims.filter((c) => c.departure_id !== departureId);
  const used = (kind: string, resource: string) => others.filter((c) => c.kind === kind && c.resource === resource).length;
  const ownVehicle = own.find((c) => c.kind === "vehicle")?.resource;
  const vehicleSlotFree = ctx.pool.maxVehicles == null || ctx.pool.maxVehicles - others.filter((c) => c.kind === "vehicle").length > 0;
  const freeSprinter = vehicleSlotFree && ctx.pool.sprinter10 - used("vehicle", "sprinter10") > 0;
  const freeMinivan = vehicleSlotFree && ctx.pool.minivan6 - used("vehicle", "minivan6") > 0;
  const vehicleSeats =
    ownVehicle === "sprinter10" || freeSprinter
      ? VEHICLE_SEATS.sprinter10
      : ownVehicle === "minivan6" || freeMinivan
        ? VEHICLE_SEATS.minivan6
        : 0;
  if (!ctx.guide) return vehicleSeats;
  const hasGuide = own.some((c) => c.kind === "guide");
  const total = ctx.guide.kind === "licensed" ? ctx.pool.licensedGuides : ctx.pool.englishGuides;
  const freeGuide = total - others.filter((c) => c.kind === "guide" && c.resource === ctx.guide!.kind).length > 0;
  return hasGuide || freeGuide ? vehicleSeats : Math.min(vehicleSeats, ctx.guide.fromSeats - 1);
}
