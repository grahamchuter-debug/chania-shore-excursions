/**
 * Per-departure seat inventory on D1.
 *
 * Every write that can consume seats is a single conditional statement, so the capacity check
 * and the write happen atomically (D1 runs each statement serially against one SQLite database).
 * Two simultaneous requests for the last seat cannot both succeed.
 *
 * A seat counts as taken when its hold is 'paid', or 'held' with expires_at in the future.
 * Expired holds stop counting immediately; the cron sweep only tidies their status.
 */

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
  },
): Promise<boolean> {
  const nowIso = args.now.toISOString();
  try {
    const result = await env.DB.prepare(
      `INSERT INTO seat_holds (id, departure_id, booking_reference, seats, status, expires_at, released_reason, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, NULL, ?, ?
       WHERE ? - (${TAKEN_SEATS_SQL}) >= ?`,
    )
      .bind(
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
      )
      .run();
    return (result.meta.changes ?? 0) === 1;
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return false;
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
  args: { bookingReference: string; capacity: number; now: Date },
): Promise<ConvertResult> {
  const nowIso = args.now.toISOString();
  const result = await env.DB.prepare(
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
  )
    .bind(nowIso, args.bookingReference, nowIso, args.capacity, nowIso)
    .run();
  if ((result.meta.changes ?? 0) === 1) return "paid";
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
  const nowIso = (args.now ?? new Date()).toISOString();
  await env.DB.prepare(
    `INSERT INTO seat_holds (id, departure_id, booking_reference, seats, status, expires_at, released_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'paid', ?, 'operator_override', ?, ?)
     ON CONFLICT(booking_reference) DO UPDATE SET status = 'paid', released_reason = 'operator_override', updated_at = excluded.updated_at`,
  )
    .bind(crypto.randomUUID(), args.departureId, args.bookingReference, args.seats, nowIso, nowIso, nowIso)
    .run();
}

/** Releases an unpaid hold (checkout expired/abandoned/replaced). Paid holds are untouched. */
export async function releaseUnpaidHold(env: DbEnv, bookingReference: string, reason: string, now = new Date()): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE seat_holds SET status = 'released', released_reason = ?, updated_at = ?
     WHERE booking_reference = ? AND status = 'held'`,
  )
    .bind(reason, now.toISOString(), bookingReference)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Releases any hold, including paid seats (refund / decline / cancellation). */
export async function releaseSeats(env: DbEnv, bookingReference: string, reason: string, now = new Date()): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE seat_holds SET status = 'released', released_reason = ?, updated_at = ?
     WHERE booking_reference = ? AND status IN ('held', 'paid')`,
  )
    .bind(reason, now.toISOString(), bookingReference)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Marks expired holds released and returns their booking references. */
export async function sweepExpiredHolds(env: DbEnv, now = new Date()): Promise<string[]> {
  const nowIso = now.toISOString();
  const result = await env.DB.prepare(
    `UPDATE seat_holds SET status = 'released', released_reason = 'hold_expired', updated_at = ?
     WHERE status = 'held' AND expires_at <= ?
     RETURNING booking_reference`,
  )
    .bind(nowIso, nowIso)
    .all<{ booking_reference: string }>();
  return (result.results ?? []).map((r) => r.booking_reference);
}

export type DeparturePaidSummary = {
  paidBookings: number;
  /** Adults + children on paid, still-active bookings (infants excluded). */
  paidSeats: number;
  /** All seats (incl. infants) on paid, still-active bookings. */
  occupiedSeats: number;
  confirmedBookings: number;
};

const ACTIVE_PAID_STATUSES = "('requested', 'supplier_confirmation_pending', 'confirmed', 'action_required')";

export async function departurePaidSummary(env: DbEnv, departureId: string): Promise<DeparturePaidSummary> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS bookings,
            COALESCE(SUM(adults + children), 0) AS paid_seats,
            COALESCE(SUM(adults + children + infants), 0) AS occupied,
            COALESCE(SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END), 0) AS confirmed
     FROM bookings
     WHERE departure_id = ? AND payment_status = 'paid' AND status IN ${ACTIVE_PAID_STATUSES}`,
  )
    .bind(departureId)
    .first<{ bookings: number; paid_seats: number; occupied: number; confirmed: number }>();
  return {
    paidBookings: Number(row?.bookings ?? 0),
    paidSeats: Number(row?.paid_seats ?? 0),
    occupiedSeats: Number(row?.occupied ?? 0),
    confirmedBookings: Number(row?.confirmed ?? 0),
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
