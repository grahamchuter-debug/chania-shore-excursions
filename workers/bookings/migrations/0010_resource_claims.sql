-- Supplier resources shared across the Chania tours on a date.
-- resource_pools  = CONFIRMED vehicles by size and guides by type per pool (synced from reviewed config
--                   on every seat write; counts only, never costs).
-- resource_claims = the vehicle / guide each departure holds exclusively. Written in the same D1 batch
--                   as the seat hold, so two departures (of any tour) can never claim the same unit.
--                   min_occupancy: the claim lapses when the departure's occupied seats fall below it
--                   (1 for vehicles and licensed guides, 10 for the Falassarna English-speaking guide).
-- resource_claim_guard rows are inserted and deleted inside one batch; its CHECK aborts (and rolls back)
-- the whole batch when the seat hold it guards was not written, so failed bookings never keep claims.

CREATE TABLE IF NOT EXISTS resource_pools (
  pool_key TEXT PRIMARY KEY NOT NULL,
  minivan6 INTEGER NOT NULL DEFAULT 0 CHECK (minivan6 >= 0),
  sprinter10 INTEGER NOT NULL DEFAULT 0 CHECK (sprinter10 >= 0),
  licensed_guides INTEGER NOT NULL DEFAULT 0 CHECK (licensed_guides >= 0),
  english_guides INTEGER NOT NULL DEFAULT 0 CHECK (english_guides >= 0),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_claims (
  departure_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('vehicle', 'guide')),
  resource TEXT NOT NULL CHECK (resource IN ('minivan6', 'sprinter10', 'licensed', 'english')),
  pool_key TEXT NOT NULL,
  min_occupancy INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (departure_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_resource_claims_pool ON resource_claims(pool_key, kind, resource);

CREATE TABLE IF NOT EXISTS resource_claim_guard (
  booking_reference TEXT PRIMARY KEY NOT NULL,
  ok INTEGER NOT NULL CHECK (ok = 1)
);
