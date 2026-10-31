-- Supplier basis for a sale release: an inspected supplier document OR an explicit owner risk acceptance.
--
-- An owner risk acceptance records that the owner knowingly proceeds without inspected supplier documents
-- for one approval. It is labelled 'Owner accepted the risk — supplier documents not inspected' and is never
-- described as a document check. Rows are append-only: the only permitted change is active -> withdrawn
-- (who, when, why); they are never deleted. The row itself is the audit record (owner_approval_audit's
-- action list is fixed by 0013 and that table cannot be altered).
--
-- From this migration on, a departure can only be released for sale when the approval it is released under
-- has at least one attachment marked inspected, or an active owner risk acceptance (a release under a missing
-- or revoked approval is already refused by the 0013 triggers). Withdrawing the risk
-- acceptance withdraws the releases that relied on it (owner-approvals.ts and the SQL generator do both in
-- one transaction).

CREATE TABLE IF NOT EXISTS owner_risk_acceptances (
  id TEXT PRIMARY KEY NOT NULL,
  approval_id TEXT NOT NULL REFERENCES owner_approvals (id),
  product_id TEXT NOT NULL,
  risk TEXT NOT NULL CHECK (risk IN ('supplier_documents')),
  label TEXT NOT NULL CHECK (label = 'Owner accepted the risk — supplier documents not inspected'),
  missing_items TEXT NOT NULL,
  owner_statement TEXT NOT NULL,
  accepted_by TEXT NOT NULL,
  acceptance_date TEXT NOT NULL CHECK (acceptance_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  recorded_by TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('access', 'seed_sql', 'test')),
  recorded_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  withdrawn_by TEXT,
  withdrawn_at TEXT,
  withdraw_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_owner_risk_acceptances_approval ON owner_risk_acceptances (approval_id, status);

CREATE TRIGGER IF NOT EXISTS owner_risk_acceptances_need_active_approval BEFORE INSERT ON owner_risk_acceptances
WHEN NEW.status <> 'active' OR NOT EXISTS (SELECT 1 FROM owner_approvals WHERE id = NEW.approval_id AND status = 'active' AND product_id = NEW.product_id)
BEGIN
  SELECT RAISE(ABORT, 'a risk acceptance needs an active owner approval of the same product');
END;

CREATE TRIGGER IF NOT EXISTS owner_risk_acceptances_no_delete BEFORE DELETE ON owner_risk_acceptances
BEGIN
  SELECT RAISE(ABORT, 'risk acceptances are withdrawn, never deleted');
END;

CREATE TRIGGER IF NOT EXISTS owner_risk_acceptances_withdraw_only BEFORE UPDATE ON owner_risk_acceptances
WHEN OLD.status <> 'active'
  OR NEW.status <> 'withdrawn'
  OR NEW.withdrawn_by IS NULL OR NEW.withdrawn_at IS NULL OR NEW.withdraw_reason IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.approval_id IS NOT OLD.approval_id OR NEW.product_id IS NOT OLD.product_id
  OR NEW.risk IS NOT OLD.risk OR NEW.label IS NOT OLD.label OR NEW.missing_items IS NOT OLD.missing_items
  OR NEW.owner_statement IS NOT OLD.owner_statement OR NEW.accepted_by IS NOT OLD.accepted_by
  OR NEW.acceptance_date IS NOT OLD.acceptance_date OR NEW.recorded_by IS NOT OLD.recorded_by
  OR NEW.source IS NOT OLD.source OR NEW.recorded_at IS NOT OLD.recorded_at
BEGIN
  SELECT RAISE(ABORT, 'risk acceptances can only be withdrawn');
END;

CREATE TRIGGER IF NOT EXISTS departure_sale_releases_need_supplier_basis_insert BEFORE INSERT ON departure_sale_releases
WHEN NEW.status = 'released'
  AND EXISTS (SELECT 1 FROM owner_approvals WHERE id = NEW.approval_id AND status = 'active')
  AND NOT EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = NEW.approval_id AND inspected_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM owner_risk_acceptances WHERE approval_id = NEW.approval_id AND status = 'active')
BEGIN
  SELECT RAISE(ABORT, 'release needs an inspected supplier document or an owner risk acceptance for this approval');
END;

CREATE TRIGGER IF NOT EXISTS departure_sale_releases_need_supplier_basis_update BEFORE UPDATE ON departure_sale_releases
WHEN NEW.status = 'released'
  AND EXISTS (SELECT 1 FROM owner_approvals WHERE id = NEW.approval_id AND status = 'active')
  AND NOT EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = NEW.approval_id AND inspected_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM owner_risk_acceptances WHERE approval_id = NEW.approval_id AND status = 'active')
BEGIN
  SELECT RAISE(ABORT, 'release needs an inspected supplier document or an owner risk acceptance for this approval');
END;
