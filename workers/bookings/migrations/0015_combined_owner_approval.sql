-- Combined owner approval (one owner step) and launch-gate sign-offs.
--
-- 1. The owner approval itself records the supplier basis, with this exact statement:
--    'Owner confirms supplier availability, guide arrangements and commercial terms from correspondence
--    retained externally. Supporting supplier insurance/licensing documents have not been independently
--    inspected unless separately recorded.'
--    Every new approval must carry it (insert trigger). An approval recorded before this migration may be
--    given the statement once while active (the only other permitted change besides revoke). An approval
--    with the statement satisfies the supplier-basis requirement for a sale release; an inspected attachment
--    still does too, and is still the only record that a document was read (never set automatically).
-- 2. The separate owner risk acceptance of 0014 is retired: the table is renamed (history kept, read-only)
--    and no longer counts as a basis.
-- 3. launch_gate_signoffs: append-only owner sign-offs for gates the approval does NOT cover (supplier
--    insurance/licensing inspection, VAT/TOMS, Wow A Tour operating licensing and liability) and owner
--    attestations of technical settings outside the Worker (WAF rule, production email receipt). They do not
--    block a release in the database; the preflight and the admin report them (owner business decisions).
--    Owner commercial approval is not legal clearance.

ALTER TABLE owner_approvals ADD COLUMN supplier_basis TEXT CHECK (
  supplier_basis IS NULL OR supplier_basis = 'Owner confirms supplier availability, guide arrangements and commercial terms from correspondence retained externally. Supporting supplier insurance/licensing documents have not been independently inspected unless separately recorded.'
);
ALTER TABLE owner_approvals ADD COLUMN supplier_basis_confirmed_by TEXT;
ALTER TABLE owner_approvals ADD COLUMN supplier_basis_confirmed_at TEXT;
ALTER TABLE owner_approvals ADD COLUMN supplier_basis_source TEXT CHECK (
  supplier_basis_source IS NULL OR supplier_basis_source IN ('with_approval', 'added_to_existing_approval')
);

CREATE TRIGGER IF NOT EXISTS owner_approvals_need_supplier_basis BEFORE INSERT ON owner_approvals
WHEN NEW.supplier_basis IS NULL OR NEW.supplier_basis_confirmed_by IS NULL OR NEW.supplier_basis_confirmed_at IS NULL
  OR NEW.supplier_basis_source IS NOT 'with_approval'
BEGIN
  SELECT RAISE(ABORT, 'an owner approval must record the supplier basis statement');
END;

-- Permitted changes: active -> revoked (who, when, why), or once, on an active approval without it, adding the
-- supplier basis statement. Everything else stays fixed.
DROP TRIGGER IF EXISTS owner_approvals_revoke_only;
CREATE TRIGGER owner_approvals_revoke_only BEFORE UPDATE ON owner_approvals
WHEN NEW.id IS NOT OLD.id OR NEW.product_id IS NOT OLD.product_id OR NEW.supplier_id IS NOT OLD.supplier_id
  OR NEW.supplier_name IS NOT OLD.supplier_name OR NEW.owner_name IS NOT OLD.owner_name
  OR NEW.approval_date IS NOT OLD.approval_date OR NEW.label IS NOT OLD.label OR NEW.terms_id IS NOT OLD.terms_id
  OR NEW.seats_per_departure IS NOT OLD.seats_per_departure OR NEW.max_vehicles IS NOT OLD.max_vehicles
  OR NEW.vehicle_types_json IS NOT OLD.vehicle_types_json OR NEW.licensed_guides IS NOT OLD.licensed_guides
  OR NEW.english_guides IS NOT OLD.english_guides OR NEW.owner_statement IS NOT OLD.owner_statement
  OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
  OR NOT (
    (OLD.status = 'active' AND NEW.status = 'revoked'
      AND NEW.revoked_by IS NOT NULL AND NEW.revoked_at IS NOT NULL AND NEW.revoke_reason IS NOT NULL
      AND NEW.supplier_basis IS OLD.supplier_basis AND NEW.supplier_basis_confirmed_by IS OLD.supplier_basis_confirmed_by
      AND NEW.supplier_basis_confirmed_at IS OLD.supplier_basis_confirmed_at AND NEW.supplier_basis_source IS OLD.supplier_basis_source)
    OR (OLD.status = 'active' AND NEW.status = 'active' AND OLD.supplier_basis IS NULL
      AND NEW.supplier_basis IS NOT NULL AND NEW.supplier_basis_confirmed_by IS NOT NULL AND NEW.supplier_basis_confirmed_at IS NOT NULL
      AND NEW.supplier_basis_source IS 'added_to_existing_approval'
      AND NEW.revoked_by IS NULL AND NEW.revoked_at IS NULL AND NEW.revoke_reason IS NULL)
  )
BEGIN
  SELECT RAISE(ABORT, 'owner approvals can only be revoked, or given the supplier basis statement once');
END;

-- A release needs the supplier basis on its approval, or an inspected attachment (approvals from before 0015).
DROP TRIGGER IF EXISTS departure_sale_releases_need_supplier_basis_insert;
DROP TRIGGER IF EXISTS departure_sale_releases_need_supplier_basis_update;

CREATE TRIGGER IF NOT EXISTS departure_sale_releases_need_supplier_basis_insert BEFORE INSERT ON departure_sale_releases
WHEN NEW.status = 'released'
  AND EXISTS (SELECT 1 FROM owner_approvals WHERE id = NEW.approval_id AND status = 'active' AND supplier_basis IS NULL)
  AND NOT EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = NEW.approval_id AND inspected_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'release needs the owner supplier basis statement on the approval or an inspected supplier document');
END;

CREATE TRIGGER IF NOT EXISTS departure_sale_releases_need_supplier_basis_update BEFORE UPDATE ON departure_sale_releases
WHEN NEW.status = 'released'
  AND EXISTS (SELECT 1 FROM owner_approvals WHERE id = NEW.approval_id AND status = 'active' AND supplier_basis IS NULL)
  AND NOT EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = NEW.approval_id AND inspected_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'release needs the owner supplier basis statement on the approval or an inspected supplier document');
END;

-- Retire the separate risk acceptance (0014): keep its rows, refuse new rows and changes.
ALTER TABLE owner_risk_acceptances RENAME TO retired_owner_risk_acceptances;

CREATE TRIGGER IF NOT EXISTS retired_owner_risk_acceptances_no_insert BEFORE INSERT ON retired_owner_risk_acceptances
BEGIN
  SELECT RAISE(ABORT, 'retired: the supplier basis is recorded on the owner approval');
END;

CREATE TRIGGER IF NOT EXISTS retired_owner_risk_acceptances_no_update BEFORE UPDATE ON retired_owner_risk_acceptances
BEGIN
  SELECT RAISE(ABORT, 'retired: the supplier basis is recorded on the owner approval');
END;

CREATE TABLE IF NOT EXISTS launch_gate_signoffs (
  id TEXT PRIMARY KEY NOT NULL,
  gate TEXT NOT NULL CHECK (gate IN ('supplier_due_diligence', 'vat_toms', 'operating_licensing_liability', 'waf_rate_limit', 'production_email_received')),
  outcome TEXT NOT NULL CHECK (outcome IN ('cleared', 'owner_accepts_risk', 'attested')),
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 2000),
  signed_by TEXT NOT NULL,
  signoff_date TEXT NOT NULL CHECK (signoff_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  recorded_by TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('access', 'seed_sql', 'test')),
  recorded_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  withdrawn_by TEXT,
  withdrawn_at TEXT,
  withdraw_reason TEXT,
  CHECK ((gate IN ('waf_rate_limit', 'production_email_received')) = (outcome = 'attested'))
);

CREATE INDEX IF NOT EXISTS idx_launch_gate_signoffs_gate ON launch_gate_signoffs (gate, status);

CREATE TRIGGER IF NOT EXISTS launch_gate_signoffs_insert_active BEFORE INSERT ON launch_gate_signoffs
WHEN NEW.status <> 'active' OR NEW.withdrawn_by IS NOT NULL OR NEW.withdrawn_at IS NOT NULL OR NEW.withdraw_reason IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a sign-off is recorded active');
END;

CREATE TRIGGER IF NOT EXISTS launch_gate_signoffs_no_delete BEFORE DELETE ON launch_gate_signoffs
BEGIN
  SELECT RAISE(ABORT, 'sign-offs are withdrawn, never deleted');
END;

CREATE TRIGGER IF NOT EXISTS launch_gate_signoffs_withdraw_only BEFORE UPDATE ON launch_gate_signoffs
WHEN OLD.status <> 'active'
  OR NEW.status <> 'withdrawn'
  OR NEW.withdrawn_by IS NULL OR NEW.withdrawn_at IS NULL OR NEW.withdraw_reason IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.gate IS NOT OLD.gate OR NEW.outcome IS NOT OLD.outcome OR NEW.summary IS NOT OLD.summary
  OR NEW.signed_by IS NOT OLD.signed_by OR NEW.signoff_date IS NOT OLD.signoff_date OR NEW.recorded_by IS NOT OLD.recorded_by
  OR NEW.source IS NOT OLD.source OR NEW.recorded_at IS NOT OLD.recorded_at
BEGIN
  SELECT RAISE(ABORT, 'sign-offs can only be withdrawn');
END;
