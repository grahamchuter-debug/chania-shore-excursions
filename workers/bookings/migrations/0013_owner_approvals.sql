-- Owner commercial approval (product launch gate) and per-departure sale release.
--
-- An owner approval records what the owner states about a supplier agreement for one product and a
-- list of its departures: who approved, when, the supplier, the approved capacity and a reference to
-- the private commercial terms. It is labelled 'Owner confirmed — supplier correspondence retained
-- externally' and is never described as independently verified; inspected attachments are a separate,
-- optional record.
--
-- Approval is not the same as being on sale: a departure also needs an explicit owner release
-- (departure_sale_releases) that points at an active approval covering it. Approvals are revoked, never
-- deleted; every change is written to the append-only owner_approval_audit table.
--
-- Supplier rates live only here (supplier_terms.rates_json) and in gitignored private config; never in
-- the public repository or the site bundle.

CREATE TABLE IF NOT EXISTS supplier_terms (
  id TEXT PRIMARY KEY NOT NULL,
  supplier_id TEXT NOT NULL,
  terms_version TEXT NOT NULL,
  summary TEXT NOT NULL,
  rates_json TEXT,
  source TEXT NOT NULL CHECK (source IN ('owner_statement', 'supplier_document')),
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (supplier_id, terms_version)
);

CREATE TABLE IF NOT EXISTS owner_approvals (
  id TEXT PRIMARY KEY NOT NULL,
  product_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  supplier_name TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  approval_date TEXT NOT NULL CHECK (approval_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  label TEXT NOT NULL CHECK (label = 'Owner confirmed — supplier correspondence retained externally'),
  terms_id TEXT NOT NULL REFERENCES supplier_terms (id),
  seats_per_departure INTEGER NOT NULL CHECK (seats_per_departure BETWEEN 1 AND 50),
  max_vehicles INTEGER NOT NULL CHECK (max_vehicles BETWEEN 1 AND 20),
  vehicle_types_json TEXT NOT NULL,
  licensed_guides INTEGER NOT NULL DEFAULT 0 CHECK (licensed_guides >= 0),
  english_guides INTEGER NOT NULL DEFAULT 0 CHECK (english_guides >= 0),
  owner_statement TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_by TEXT,
  revoked_at TEXT,
  revoke_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_owner_approvals_product ON owner_approvals (product_id, status);

CREATE TABLE IF NOT EXISTS owner_approval_departures (
  approval_id TEXT NOT NULL REFERENCES owner_approvals (id),
  product_id TEXT NOT NULL,
  departure_id TEXT NOT NULL,
  departure_date TEXT NOT NULL,
  PRIMARY KEY (approval_id, departure_id)
);

CREATE INDEX IF NOT EXISTS idx_owner_approval_departures_dep ON owner_approval_departures (product_id, departure_id);

CREATE TABLE IF NOT EXISTS departure_sale_releases (
  product_id TEXT NOT NULL,
  departure_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('released', 'withdrawn')),
  approval_id TEXT NOT NULL REFERENCES owner_approvals (id),
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  reason TEXT,
  PRIMARY KEY (product_id, departure_id)
);

CREATE TABLE IF NOT EXISTS owner_approval_attachments (
  id TEXT PRIMARY KEY NOT NULL,
  approval_id TEXT NOT NULL REFERENCES owner_approvals (id),
  file_name TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  size_bytes INTEGER,
  storage_note TEXT NOT NULL,
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  inspected_by TEXT,
  inspected_at TEXT,
  inspection_note TEXT
);

CREATE TABLE IF NOT EXISTS owner_approval_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_id TEXT,
  product_id TEXT,
  departure_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'terms_recorded', 'approval_created', 'approval_revoked',
    'departure_released', 'departure_withdrawn', 'attachment_added', 'attachment_inspected'
  )),
  actor TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('access', 'seed_sql', 'test')),
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_owner_approval_audit_approval ON owner_approval_audit (approval_id, id);

CREATE TRIGGER IF NOT EXISTS owner_approval_audit_no_update BEFORE UPDATE ON owner_approval_audit
BEGIN
  SELECT RAISE(ABORT, 'owner_approval_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS owner_approval_audit_no_delete BEFORE DELETE ON owner_approval_audit
BEGIN
  SELECT RAISE(ABORT, 'owner_approval_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS owner_approvals_no_delete BEFORE DELETE ON owner_approvals
BEGIN
  SELECT RAISE(ABORT, 'owner approvals are revoked, never deleted');
END;

-- The only permitted change is active -> revoked (with who, when and why); everything else is fixed.
CREATE TRIGGER IF NOT EXISTS owner_approvals_revoke_only BEFORE UPDATE ON owner_approvals
WHEN OLD.status <> 'active'
  OR NEW.status <> 'revoked'
  OR NEW.revoked_by IS NULL OR NEW.revoked_at IS NULL OR NEW.revoke_reason IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.product_id IS NOT OLD.product_id OR NEW.supplier_id IS NOT OLD.supplier_id
  OR NEW.supplier_name IS NOT OLD.supplier_name OR NEW.owner_name IS NOT OLD.owner_name
  OR NEW.approval_date IS NOT OLD.approval_date OR NEW.label IS NOT OLD.label OR NEW.terms_id IS NOT OLD.terms_id
  OR NEW.seats_per_departure IS NOT OLD.seats_per_departure OR NEW.max_vehicles IS NOT OLD.max_vehicles
  OR NEW.vehicle_types_json IS NOT OLD.vehicle_types_json OR NEW.licensed_guides IS NOT OLD.licensed_guides
  OR NEW.english_guides IS NOT OLD.english_guides OR NEW.owner_statement IS NOT OLD.owner_statement
  OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'owner approvals can only be revoked');
END;

CREATE TRIGGER IF NOT EXISTS owner_approval_departures_no_update BEFORE UPDATE ON owner_approval_departures
BEGIN
  SELECT RAISE(ABORT, 'approved departures are fixed; revoke and create a new approval');
END;

CREATE TRIGGER IF NOT EXISTS owner_approval_departures_no_delete BEFORE DELETE ON owner_approval_departures
BEGIN
  SELECT RAISE(ABORT, 'approved departures are fixed; revoke and create a new approval');
END;

CREATE TRIGGER IF NOT EXISTS supplier_terms_no_update BEFORE UPDATE ON supplier_terms
BEGIN
  SELECT RAISE(ABORT, 'supplier terms are versioned; record a new version');
END;

CREATE TRIGGER IF NOT EXISTS supplier_terms_no_delete BEFORE DELETE ON supplier_terms
BEGIN
  SELECT RAISE(ABORT, 'supplier terms are versioned; record a new version');
END;

CREATE TRIGGER IF NOT EXISTS owner_approval_attachments_no_delete BEFORE DELETE ON owner_approval_attachments
BEGIN
  SELECT RAISE(ABORT, 'attachments are never deleted');
END;

-- An attachment can be marked inspected once; its file reference and hash never change.
CREATE TRIGGER IF NOT EXISTS owner_approval_attachments_inspect_once BEFORE UPDATE ON owner_approval_attachments
WHEN OLD.inspected_at IS NOT NULL
  OR NEW.inspected_by IS NULL OR NEW.inspected_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.approval_id IS NOT OLD.approval_id OR NEW.file_name IS NOT OLD.file_name
  OR NEW.sha256 IS NOT OLD.sha256 OR NEW.size_bytes IS NOT OLD.size_bytes OR NEW.storage_note IS NOT OLD.storage_note
  OR NEW.added_by IS NOT OLD.added_by OR NEW.added_at IS NOT OLD.added_at
BEGIN
  SELECT RAISE(ABORT, 'attachments can only be marked inspected once');
END;

-- A release must point at an active approval that covers the departure.
CREATE TRIGGER IF NOT EXISTS departure_sale_releases_need_approval_insert BEFORE INSERT ON departure_sale_releases
WHEN NEW.status = 'released' AND NOT EXISTS (
  SELECT 1 FROM owner_approvals a JOIN owner_approval_departures d ON d.approval_id = a.id
  WHERE a.id = NEW.approval_id AND a.status = 'active' AND d.product_id = NEW.product_id AND d.departure_id = NEW.departure_id
)
BEGIN
  SELECT RAISE(ABORT, 'a departure can only be released under an active owner approval that covers it');
END;

CREATE TRIGGER IF NOT EXISTS departure_sale_releases_need_approval_update BEFORE UPDATE ON departure_sale_releases
WHEN NEW.status = 'released' AND NOT EXISTS (
  SELECT 1 FROM owner_approvals a JOIN owner_approval_departures d ON d.approval_id = a.id
  WHERE a.id = NEW.approval_id AND a.status = 'active' AND d.product_id = NEW.product_id AND d.departure_id = NEW.departure_id
)
BEGIN
  SELECT RAISE(ABORT, 'a departure can only be released under an active owner approval that covers it');
END;

CREATE TRIGGER IF NOT EXISTS departure_sale_releases_no_delete BEFORE DELETE ON departure_sale_releases
BEGIN
  SELECT RAISE(ABORT, 'withdraw a release instead of deleting it');
END;
