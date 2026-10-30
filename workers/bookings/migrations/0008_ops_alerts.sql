-- Actionable operations alerts: unmatched Stripe payments, paid-without-inventory,
-- webhook errors, email delivery failures, minimum numbers not reached at cutoff.
-- Each alert is also logged as `ops_alert` (Workers Observability) and, for warning/critical,
-- queued as an internal email through email_outbox. dedupe_key stops webhook retries
-- and cron sweeps from raising the same alert twice.

CREATE TABLE IF NOT EXISTS ops_alerts (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  booking_reference TEXT,
  departure_id TEXT,
  stripe_object_id TEXT,
  message TEXT NOT NULL,
  detail_json TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_ops_alerts_status ON ops_alerts(status, severity, created_at);
