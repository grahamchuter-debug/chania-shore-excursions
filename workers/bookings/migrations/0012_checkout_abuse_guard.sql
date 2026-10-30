-- Checkout abuse protection (defence in depth behind the Workers Rate Limiting bindings).
-- checkout_attempts = one row per checkout request that reached the hold step (created, reused or refused),
--                     keyed by keyed hashes of the client IP and the customer email. Technical data only:
--                     the cron deletes rows older than 48 hours.
-- checkout_clients  = the hashed IP / email behind each unpaid hold, so concurrent holds can be capped per
--                     connection and per email. The hashes are cleared 48 hours after creation; the booking
--                     row itself is untouched.

CREATE TABLE IF NOT EXISTS checkout_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  ip_hash TEXT,
  email_hash TEXT,
  departure_id TEXT,
  outcome TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_ip ON checkout_attempts(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_checkout_attempts_email ON checkout_attempts(email_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_checkout_attempts_created ON checkout_attempts(created_at);

CREATE TABLE IF NOT EXISTS checkout_clients (
  booking_reference TEXT PRIMARY KEY NOT NULL,
  booking_session_id TEXT NOT NULL,
  departure_id TEXT NOT NULL,
  ip_hash TEXT,
  email_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_checkout_clients_ip ON checkout_clients(ip_hash);
CREATE INDEX IF NOT EXISTS idx_checkout_clients_email ON checkout_clients(email_hash);
