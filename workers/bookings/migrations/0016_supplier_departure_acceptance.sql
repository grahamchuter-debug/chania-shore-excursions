-- Supplier acceptance of proposed Chania departures. Accepting a date does not open sale.
-- Decline and alternative proposals raise a manual owner action; they do not refund automatically.

CREATE TABLE IF NOT EXISTS supplier_departure_responses (
  departure_id TEXT PRIMARY KEY NOT NULL,
  product_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('awaiting_confirmation', 'accepted', 'declined', 'alternative_proposed')),
  alternative_note TEXT,
  responded_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_supplier_departure_responses_status
  ON supplier_departure_responses (status, product_id);
