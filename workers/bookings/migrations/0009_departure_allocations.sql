-- Vehicle allocation per departure, derived from seat_holds.
-- vehicle      = size needed for occupied seats (paid + live holds); recomputed in the same D1 batch
--                as every seat write, so it can never disagree with the seats that were sold.
-- paid_vehicle = size needed for paid seats only (what the supplier has to provide).
-- notified_vehicle = last paid_vehicle ops was alerted about; a difference raises an admin notice.
-- Supplier costs are never stored here (they live in a Worker secret).

CREATE TABLE IF NOT EXISTS departure_allocations (
  departure_id TEXT PRIMARY KEY NOT NULL,
  occupied_seats INTEGER NOT NULL DEFAULT 0,
  paid_seats INTEGER NOT NULL DEFAULT 0,
  vehicle TEXT CHECK (vehicle IS NULL OR vehicle IN ('minivan6', 'sprinter10', 'sprinter19')),
  paid_vehicle TEXT CHECK (paid_vehicle IS NULL OR paid_vehicle IN ('minivan6', 'sprinter10', 'sprinter19')),
  notified_vehicle TEXT,
  updated_at TEXT NOT NULL
);

-- Vehicle the operator confirmed with the supplier for this booking (required to confirm).
ALTER TABLE bookings ADD COLUMN supplier_vehicle TEXT;
