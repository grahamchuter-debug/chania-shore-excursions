-- Scheduled-departure inventory (Chania extension of the World 2.0 request-to-book schema).
-- Capacity per departure comes from reviewed configuration (vehicles x seats); this table
-- records who holds which seats. A hold counts against capacity while status = 'paid', or
-- while status = 'held' and expires_at is in the future, so an abandoned checkout frees its
-- seats automatically when the hold expires, even before any sweep runs.

ALTER TABLE bookings ADD COLUMN departure_id TEXT;
ALTER TABLE bookings ADD COLUMN seats INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bookings ADD COLUMN children_ages_json TEXT;
ALTER TABLE bookings ADD COLUMN supplier_reference TEXT;
ALTER TABLE bookings ADD COLUMN attribution_json TEXT;
ALTER TABLE bookings ADD COLUMN action_reason TEXT;
ALTER TABLE bookings ADD COLUMN last_payment_error TEXT;

CREATE INDEX IF NOT EXISTS idx_bookings_departure ON bookings(departure_id, status);

CREATE TABLE IF NOT EXISTS seat_holds (
  id TEXT PRIMARY KEY NOT NULL,
  departure_id TEXT NOT NULL,
  booking_reference TEXT NOT NULL UNIQUE,
  seats INTEGER NOT NULL CHECK (seats > 0),
  status TEXT NOT NULL CHECK (status IN ('held', 'paid', 'released')),
  expires_at TEXT NOT NULL,
  released_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_seat_holds_departure ON seat_holds(departure_id, status, expires_at);
