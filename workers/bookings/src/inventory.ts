/**
 * Per-departure seat inventory on D1.
 *
 * Every write that can consume seats is a single conditional statement, so the capacity check
 * and the write happen atomically (D1 runs each statement serially against one SQLite database).
 * Two simultaneous requests for the last seat cannot both succeed.
 *
 * A seat counts as taken when its hold is 'paid', or 'held' with expires_at in the future.
 * Expired holds stop counting immediately; the cron sweep only tidies their status.
 *
 * The departure's vehicle allocation (departure_allocations) is recomputed in the same D1 batch
 * (one transaction) as every seat write, so the recorded vehicle always matches the seats sold.
 * When a ClaimContext is given, the same batch also claims the supplier vehicle/guide the seats need
 * from the shared pool (see resources.ts); the seat write only happens if those claims cover it.
 */
import { VEHICLE_SEATS } from "../../../shared/world-booking/departures";
import {
  claimStatements,
  claimsCoverSql,
  downgradeVehicleStatement,
  dropLapsedClaimsStatement,
  guardStatements,
  guideThreshold,
  isGuardAbort,
  type ClaimContext,
} from "./resources";
import { releasedUnderActiveApprovalSql } from "./owner-approvals";

type DbEnv = { DB: D1Database };

export type HoldStatus = "held" | "paid" | "released";

export type SeatHoldRow = {
  id: string;
  departure_id: string;
  booking_reference: string;
  seats: number;
  status: HoldStatus;
  expires_at: string;
  released_reason: string | null;
  created_at: string;
  updated_at: string;
};

const TAKEN_SEATS_SQL = `SELECT COALESCE(SUM(seats), 0) FROM seat_holds
  WHERE departure_id = ? AND (status = 'paid' OR (status = 'held' AND expires_at > ?))`;

function vehicleCase(column: string): string {
  return `CASE WHEN ${column} <= 0 THEN NULL
    WHEN ${column} <= ${VEHICLE_SEATS.minivan6} THEN 'minivan6'
    WHEN ${column} <= ${VEHICLE_SEATS.sprinter10} THEN 'sprinter10'
    ELSE 'sprinter19' END`;
}

type AllocationScope =
  | { departureId: string }
  | { bookingReference: string }
  | { all: true };

/** Upsert of departure_allocations for the departures in scope, computed from seat_holds as of `now`. */
function allocationStatement(env: DbEnv, scope: AllocationScope, now: Date): D1PreparedStatement {
  const where =
    "departureId" in scope
      ? "departure_id = ?2"
      : "bookingReference" in scope
        ? "departure_id IN (SELECT departure_id FROM seat_holds WHERE booking_reference = ?2)"
        : "?2 IS NOT NULL";
  const scopeValue = "departureId" in scope ? scope.departureId : "bookingReference" in scope ? scope.bookingReference : "all";
  return env.DB.prepare(
    `INSERT INTO departure_allocations (departure_id, occupied_seats, paid_seats, vehicle, paid_vehicle, updated_at)
     SELECT departure_id, occ, paid, ${vehicleCase("occ")}, ${vehicleCase("paid")}, ?1
     FROM (
       SELECT departure_id,
              COALESCE(SUM(CASE WHEN status = 'paid' OR (status = 'held' AND expires_at > ?1) THEN seats ELSE 0 END), 0) AS occ,
              COALESCE(SUM(CASE WHEN status = 'paid' THEN seats ELSE 0 END), 0) AS paid
       FROM seat_holds WHERE ${where} GROUP BY departure_id
     ) WHERE true
     ON CONFLICT(departure_id) DO UPDATE SET
       occupied_seats = excluded.occupied_seats,
       paid_seats = excluded.paid_seats,
       vehicle = excluded.vehicle,
       paid_vehicle = excluded.paid_vehicle,
       updated_at = excluded.updated_at`,
  ).bind(now.toISOString(), scopeValue);
}

/** Recomputes allocations (e.g. after holds lapse with time). Safe to run at any time. */
export async function recomputeAllocations(env: DbEnv, now = new Date(), departureId?: string): Promise<void> {
  await allocationStatement(env, departureId ? { departureId } : { all: true }, now).run();
}

export type DepartureAllocationRow = {
  departure_id: string;
  occupied_seats: number;
  paid_seats: number;
  vehicle: string | null;
  paid_vehicle: string | null;
  notified_vehicle: string | null;
  updated_at: string;
};

export async function getAllocation(env: DbEnv, departureId: string): Promise<DepartureAllocationRow | null> {
  return (
    (await env.DB.prepare(`SELECT * FROM departure_allocations WHERE departure_id = ?`)
      .bind(departureId)
      .first<DepartureAllocationRow>()) ?? null
  );
}

export async function listAllocations(env: DbEnv): Promise<DepartureAllocationRow[]> {
  const result = await env.DB.prepare(`SELECT * FROM departure_allocations ORDER BY departure_id`).all<DepartureAllocationRow>();
  return result.results ?? [];
}

/** Allocations whose paid vehicle differs from the one ops was last told about. */
export async function unnotifiedAllocationChanges(env: DbEnv): Promise<DepartureAllocationRow[]> {
  const result = await env.DB.prepare(
    `SELECT * FROM departure_allocations
     WHERE COALESCE(paid_vehicle, '') <> COALESCE(notified_vehicle, '')`,
  ).all<DepartureAllocationRow>();
  return result.results ?? [];
}

/**
 * Compare-and-set: only the caller that still sees `from` as the notified vehicle wins, so
 * concurrent payments on one departure raise a single notice per change.
 */
export async function claimAllocationNotice(
  env: DbEnv,
  departureId: string,
  from: string | null,
  to: string | null,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE departure_allocations SET notified_vehicle = ?1 WHERE departure_id = ?2 AND notified_vehicle IS ?3`,
  )
    .bind(to, departureId, from)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

export async function seatsTaken(env: DbEnv, departureId: string, now: Date): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(seats), 0) AS n FROM seat_holds
     WHERE departure_id = ? AND (status = 'paid' OR (status = 'held' AND expires_at > ?))`,
  )
    .bind(departureId, now.toISOString())
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function seatsRemaining(env: DbEnv, departureId: string, capacity: number, now: Date): Promise<number> {
  return Math.max(0, capacity - (await seatsTaken(env, departureId, now)));
}

export async function getHold(env: DbEnv, bookingReference: string): Promise<SeatHoldRow | null> {
  return (
    (await env.DB.prepare(`SELECT * FROM seat_holds WHERE booking_reference = ? LIMIT 1`)
      .bind(bookingReference)
      .first<SeatHoldRow>()) ?? null
  );
}

/**
 * Atomically claims `seats` on a departure if they fit under `capacity`.
 * Returns false when the departure cannot fit them (or the booking already has a hold row).
 */
export async function acquireSeats(
  env: DbEnv,
  args: {
    departureId: string;
    bookingReference: string;
    seats: number;
    capacity: number;
    expiresAt: Date;
    now: Date;
    status?: "held" | "paid";
    resources?: ClaimContext;
  },
): Promise<boolean> {
  const nowIso = args.now.toISOString();
  if (args.resources) return acquireSeatsWithClaims(env, { ...args, resources: args.resources }, nowIso);
  try {
    const [result] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO seat_holds (id, departure_id, booking_reference, seats, status, expires_at, released_reason, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, NULL, ?, ?
         WHERE ? - (${TAKEN_SEATS_SQL}) >= ?`,
      ).bind(
        crypto.randomUUID(),
        args.departureId,
        args.bookingReference,
        args.seats,
        args.status ?? "held",
        args.expiresAt.toISOString(),
        nowIso,
        nowIso,
        args.capacity,
        args.departureId,
        nowIso,
        args.seats,
      ),
      allocationStatement(env, { departureId: args.departureId }, args.now),
    ]);
    return (result?.meta.changes ?? 0) === 1;
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return false;
    throw err;
  }
}

/** Seat hold plus exclusive vehicle/guide claims in one transaction; all or nothing. */
async function acquireSeatsWithClaims(
  env: DbEnv,
  args: {
    departureId: string;
    bookingReference: string;
    seats: number;
    capacity: number;
    expiresAt: Date;
    now: Date;
    status?: "held" | "paid";
    resources: ClaimContext;
  },
  nowIso: string,
): Promise<boolean> {
  const claim = { departureId: args.departureId, bookingReference: args.bookingReference, seats: args.seats, nowIso };
  // A paid booking arriving without a hold is still secured if it fits; ops then sees the sale-block alert.
  const releaseProduct = (args.status ?? "held") === "held" ? args.resources.ownerRelease?.productId ?? null : null;
  try {
    await env.DB.batch([
      ...claimStatements(env, args.resources, claim),
      env.DB.prepare(
        `INSERT INTO seat_holds (id, departure_id, booking_reference, seats, status, expires_at, released_reason, created_at, updated_at)
         SELECT ?5, ?1, ?2, ?3, ?6, ?7, NULL, ?4, ?4
         WHERE ?8 - (SELECT COALESCE(SUM(seats), 0) FROM seat_holds
                     WHERE departure_id = ?1 AND (status = 'paid' OR (status = 'held' AND expires_at > ?4))) >= ?3
           AND ${claimsCoverSql("?9")}
           AND (?10 IS NULL OR ${releasedUnderActiveApprovalSql("?10", "?1")})`,
      ).bind(
        args.departureId,
        args.bookingReference,
        args.seats,
        nowIso,
        crypto.randomUUID(),
        args.status ?? "held",
        args.expiresAt.toISOString(),
        args.capacity,
        guideThreshold(args.resources),
        releaseProduct,
      ),
      ...guardStatements(env, args.bookingReference, false),
      allocationStatement(env, { departureId: args.departureId }, args.now),
    ]);
    return true;
  } catch (err) {
    if (/UNIQUE/i.test(String(err)) || isGuardAbort(err)) return false;
    throw err;
  }
}

export type ConvertResult = "paid" | "already_paid" | "no_inventory" | "no_hold";

/**
 * Marks a booking's seats as paid. An unexpired hold converts directly; an expired or released
 * hold converts only if its seats still fit (someone else may have taken them meanwhile).
 */
export async function convertHoldToPaid(
  env: DbEnv,
  args: { bookingReference: string; capacity: number; now: Date; resources?: ClaimContext },
): Promise<ConvertResult> {
  const nowIso = args.now.toISOString();
  if (args.resources) {
    const existing = await getHold(env, args.bookingReference);
    if (!existing) return "no_hold";
    if (existing.status === "paid") return "already_paid";
    const claim = { departureId: existing.departure_id, bookingReference: args.bookingReference, seats: existing.seats, nowIso };
    try {
      await env.DB.batch([
        ...claimStatements(env, args.resources, claim),
        env.DB.prepare(
          `UPDATE seat_holds
           SET status = 'paid', released_reason = NULL, updated_at = ?4
           WHERE booking_reference = ?2
             AND (
               (status = 'held' AND expires_at > ?4)
               OR (
                 status IN ('held', 'released')
                 AND ?5 - (
                   SELECT COALESCE(SUM(s2.seats), 0) FROM seat_holds s2
                   WHERE s2.departure_id = seat_holds.departure_id
                     AND s2.booking_reference <> seat_holds.booking_reference
                     AND (s2.status = 'paid' OR (s2.status = 'held' AND s2.expires_at > ?4))
                 ) >= seat_holds.seats
               )
             )
             AND ${claimsCoverSql("?6")}`,
        ).bind(claim.departureId, args.bookingReference, claim.seats, nowIso, args.capacity, guideThreshold(args.resources)),
        ...guardStatements(env, args.bookingReference, true),
        allocationStatement(env, { bookingReference: args.bookingReference }, args.now),
      ]);
      return "paid";
    } catch (err) {
      if (!isGuardAbort(err)) throw err;
      const hold = await getHold(env, args.bookingReference);
      return hold?.status === "paid" ? "already_paid" : "no_inventory";
    }
  }
  const [result] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE seat_holds
       SET status = 'paid', released_reason = NULL, updated_at = ?
       WHERE booking_reference = ?
         AND (
           (status = 'held' AND expires_at > ?)
           OR (
             status IN ('held', 'released')
             AND ? - (
               SELECT COALESCE(SUM(s2.seats), 0) FROM seat_holds s2
               WHERE s2.departure_id = seat_holds.departure_id
                 AND s2.booking_reference <> seat_holds.booking_reference
                 AND (s2.status = 'paid' OR (s2.status = 'held' AND s2.expires_at > ?))
             ) >= seat_holds.seats
           )
         )`,
    ).bind(nowIso, args.bookingReference, nowIso, args.capacity, nowIso),
    allocationStatement(env, { bookingReference: args.bookingReference }, args.now),
  ]);
  if ((result?.meta.changes ?? 0) === 1) return "paid";
  const hold = await getHold(env, args.bookingReference);
  if (!hold) return "no_hold";
  if (hold.status === "paid") return "already_paid";
  return "no_inventory";
}

/**
 * Operator override: the supplier has provided capacity outside the configured inventory
 * (e.g. an extra vehicle), so the booking's seats are recorded as paid regardless of capacity.
 */
export async function forcePaidHold(
  env: DbEnv,
  args: { departureId: string; bookingReference: string; seats: number; now?: Date },
): Promise<void> {
  const now = args.now ?? new Date();
  const nowIso = now.toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO seat_holds (id, departure_id, booking_reference, seats, status, expires_at, released_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'paid', ?, 'operator_override', ?, ?)
       ON CONFLICT(booking_reference) DO UPDATE SET status = 'paid', released_reason = 'operator_override', updated_at = excluded.updated_at`,
    ).bind(crypto.randomUUID(), args.departureId, args.bookingReference, args.seats, nowIso, nowIso, nowIso),
    allocationStatement(env, { departureId: args.departureId }, now),
  ]);
}

/** Frees the vehicle/guide claims a release no longer needs (and swaps a now-oversized Sprinter back). */
function claimCleanup(env: DbEnv, bookingReference: string, nowIso: string): D1PreparedStatement[] {
  return [dropLapsedClaimsStatement(env, nowIso, null), downgradeVehicleStatement(env, nowIso, bookingReference)];
}

/** Releases an unpaid hold (checkout expired/abandoned/replaced). Paid holds are untouched. */
export async function releaseUnpaidHold(env: DbEnv, bookingReference: string, reason: string, now = new Date()): Promise<boolean> {
  const [result] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE seat_holds SET status = 'released', released_reason = ?, updated_at = ?
       WHERE booking_reference = ? AND status = 'held'`,
    ).bind(reason, now.toISOString(), bookingReference),
    allocationStatement(env, { bookingReference }, now),
    ...claimCleanup(env, bookingReference, now.toISOString()),
  ]);
  return (result?.meta.changes ?? 0) > 0;
}

/** Releases any hold, including paid seats (refund / decline / cancellation). */
export async function releaseSeats(env: DbEnv, bookingReference: string, reason: string, now = new Date()): Promise<boolean> {
  const [result] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE seat_holds SET status = 'released', released_reason = ?, updated_at = ?
       WHERE booking_reference = ? AND status IN ('held', 'paid')`,
    ).bind(reason, now.toISOString(), bookingReference),
    allocationStatement(env, { bookingReference }, now),
    ...claimCleanup(env, bookingReference, now.toISOString()),
  ]);
  return (result?.meta.changes ?? 0) > 0;
}

/** Marks expired holds released and returns their booking references. */
export async function sweepExpiredHolds(env: DbEnv, now = new Date()): Promise<string[]> {
  const nowIso = now.toISOString();
  const [result] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE seat_holds SET status = 'released', released_reason = 'hold_expired', updated_at = ?
       WHERE status = 'held' AND expires_at <= ?
       RETURNING booking_reference`,
    ).bind(nowIso, nowIso),
    allocationStatement(env, { all: true }, now),
    dropLapsedClaimsStatement(env, nowIso, null),
  ]);
  return ((result?.results ?? []) as Array<{ booking_reference: string }>).map((r) => r.booking_reference);
}

export type DeparturePaidSummary = {
  paidBookings: number;
  /** Paying passengers on paid, still-active bookings. Every occupied seat pays, infants included. */
  paidSeats: number;
  /** All seats on paid, still-active bookings (equal to paidSeats under per-seat pricing). */
  occupiedSeats: number;
  confirmedBookings: number;
  /** Sum of amounts paid on those bookings (cents). */
  revenueCents: number;
  adults: number;
  children: number;
  infants: number;
};

const ACTIVE_PAID_STATUSES = "('requested', 'supplier_confirmation_pending', 'confirmed', 'action_required')";

export async function departurePaidSummary(env: DbEnv, departureId: string): Promise<DeparturePaidSummary> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS bookings,
            COALESCE(SUM(adults + children + infants), 0) AS paid_seats,
            COALESCE(SUM(adults + children + infants), 0) AS occupied,
            COALESCE(SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END), 0) AS confirmed,
            COALESCE(SUM(amount_total_cents), 0) AS revenue,
            COALESCE(SUM(adults), 0) AS adults,
            COALESCE(SUM(children), 0) AS children,
            COALESCE(SUM(infants), 0) AS infants
     FROM bookings
     WHERE departure_id = ? AND payment_status = 'paid' AND status IN ${ACTIVE_PAID_STATUSES}`,
  )
    .bind(departureId)
    .first<{ bookings: number; paid_seats: number; occupied: number; confirmed: number; revenue: number; adults: number; children: number; infants: number }>();
  return {
    paidBookings: Number(row?.bookings ?? 0),
    paidSeats: Number(row?.paid_seats ?? 0),
    occupiedSeats: Number(row?.occupied ?? 0),
    confirmedBookings: Number(row?.confirmed ?? 0),
    revenueCents: Number(row?.revenue ?? 0),
    adults: Number(row?.adults ?? 0),
    children: Number(row?.children ?? 0),
    infants: Number(row?.infants ?? 0),
  };
}

export async function activePaidBookingRefs(env: DbEnv, departureId: string): Promise<string[]> {
  const result = await env.DB.prepare(
    `SELECT booking_reference FROM bookings
     WHERE departure_id = ? AND payment_status = 'paid' AND status IN ${ACTIVE_PAID_STATUSES}
     ORDER BY created_at ASC`,
  )
    .bind(departureId)
    .all<{ booking_reference: string }>();
  return (result.results ?? []).map((r) => r.booking_reference);
}
