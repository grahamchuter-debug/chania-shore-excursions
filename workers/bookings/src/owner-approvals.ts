/**
 * Owner commercial approvals and per-departure sale releases (D1; see migration 0013).
 *
 * Every write runs in one D1 batch together with its owner_approval_audit row, so a change without an
 * audit entry cannot happen. Approvals are revoked, never deleted; releases are withdrawn, never deleted.
 * The triggers in 0013 enforce the same rules for any SQL run outside this module. Owner risk acceptances
 * (0014) are their own append-only record; a release needs one of them or an inspected attachment.
 */
import {
  APPROVED_VEHICLE_TYPES,
  NO_OWNER_LAUNCH,
  OWNER_CONFIRMED_LABEL,
  RISK_ACCEPTED_LABEL,
  isOwnerControlled,
  parseVehicleTypes,
  type ApprovedVehicleType,
  type OwnerApprovalGrant,
  type OwnerLaunchState,
} from "../../../shared/world-booking/owner-approval";
import type { DepartureConfig } from "../../../shared/world-booking/departures";
import { scheduledProduct, type CatalogueEnv } from "./catalogue";

type DbEnv = { DB: D1Database };

export type AuditSource = "access" | "seed_sql" | "test";

export type SupplierTermsRow = {
  id: string;
  supplier_id: string;
  terms_version: string;
  summary: string;
  source: string;
  recorded_by: string;
  recorded_at: string;
};

export type OwnerApprovalRow = {
  id: string;
  product_id: string;
  supplier_id: string;
  supplier_name: string;
  owner_name: string;
  approval_date: string;
  label: string;
  terms_id: string;
  seats_per_departure: number;
  max_vehicles: number;
  vehicle_types_json: string;
  licensed_guides: number;
  english_guides: number;
  owner_statement: string;
  status: "active" | "revoked";
  created_by: string;
  created_at: string;
  revoked_by: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
};

export type ApprovalDepartureRow = { approval_id: string; product_id: string; departure_id: string; departure_date: string };

export type SaleReleaseRow = {
  product_id: string;
  departure_id: string;
  status: "released" | "withdrawn";
  approval_id: string;
  changed_by: string;
  changed_at: string;
  reason: string | null;
};

export type AttachmentRow = {
  id: string;
  approval_id: string;
  file_name: string;
  sha256: string;
  size_bytes: number | null;
  storage_note: string;
  added_by: string;
  added_at: string;
  inspected_by: string | null;
  inspected_at: string | null;
  inspection_note: string | null;
};

export type RiskAcceptanceRow = {
  id: string;
  approval_id: string;
  product_id: string;
  risk: "supplier_documents";
  label: string;
  missing_items: string;
  owner_statement: string;
  accepted_by: string;
  acceptance_date: string;
  recorded_by: string;
  source: string;
  recorded_at: string;
  status: "active" | "withdrawn";
  withdrawn_by: string | null;
  withdrawn_at: string | null;
  withdraw_reason: string | null;
};

/** What a sale release under an approval rests on (migration 0014): a document check or the owner's risk. */
export type SupplierBasis =
  | { kind: "inspected"; inspectedFiles: number }
  | { kind: "risk_accepted"; acceptanceId: string; acceptedBy: string; acceptanceDate: string }
  | { kind: "missing" };

export type ApprovalAuditRow = {
  id: number;
  approval_id: string | null;
  product_id: string | null;
  departure_id: string | null;
  action: string;
  actor: string;
  source: string;
  detail: string | null;
  created_at: string;
};

export type ApprovalResult = { ok: true; id: string } | { ok: false; status: number; message: string };

export function grantFromRow(row: OwnerApprovalRow): OwnerApprovalGrant {
  return {
    approvalId: row.id,
    seatsPerDeparture: Number(row.seats_per_departure),
    maxVehicles: Number(row.max_vehicles),
    vehicleTypes: parseVehicleTypes(row.vehicle_types_json),
    licensedGuides: Number(row.licensed_guides),
    englishGuides: Number(row.english_guides),
  };
}

const COVERING_APPROVALS_SQL = `SELECT a.*, d.departure_id AS covered_departure_id
  FROM owner_approvals a JOIN owner_approval_departures d ON d.approval_id = a.id
  WHERE a.status = 'active' AND d.product_id = ?1 AND (?2 IS NULL OR d.departure_id = ?2)
  ORDER BY a.approval_date DESC, a.created_at DESC`;

const LIVE_RELEASES_SQL = `SELECT r.*
  FROM departure_sale_releases r
  JOIN owner_approvals a ON a.id = r.approval_id AND a.status = 'active'
  JOIN owner_approval_departures d ON d.approval_id = a.id AND d.product_id = r.product_id AND d.departure_id = r.departure_id
  WHERE r.status = 'released' AND r.product_id = ?1 AND (?2 IS NULL OR r.departure_id = ?2)`;

/**
 * SQL condition (product ?P, departure ?D) that the departure is released under an active approval
 * covering it. The seat-hold insert carries it, so a revoke or withdraw wins over an in-flight checkout.
 */
export function releasedUnderActiveApprovalSql(productParam: string, departureParam: string): string {
  return `EXISTS (SELECT 1 FROM departure_sale_releases r
    JOIN owner_approvals a ON a.id = r.approval_id AND a.status = 'active'
    JOIN owner_approval_departures d ON d.approval_id = a.id AND d.product_id = r.product_id AND d.departure_id = r.departure_id
    WHERE r.status = 'released' AND r.product_id = ${productParam} AND r.departure_id = ${departureParam})`;
}

type CoveringRow = OwnerApprovalRow & { covered_departure_id: string };

function launchFrom(covering: CoveringRow[], release: SaleReleaseRow | undefined): OwnerLaunchState {
  if (!covering.length) return NO_OWNER_LAUNCH;
  const releasedUnder = release ? covering.find((a) => a.id === release.approval_id) : undefined;
  if (releasedUnder) return { grant: grantFromRow(releasedUnder), released: true };
  return { grant: grantFromRow(covering[0]!), released: false };
}

/** Owner approval and release state for one departure (NO_OWNER_LAUNCH unless both rows exist). */
export async function ownerLaunchState(env: DbEnv, productId: string, departureId: string): Promise<OwnerLaunchState> {
  const covering = await env.DB.prepare(COVERING_APPROVALS_SQL).bind(productId, departureId).all<CoveringRow>();
  const release = await env.DB.prepare(LIVE_RELEASES_SQL).bind(productId, departureId).first<SaleReleaseRow>();
  return launchFrom(covering.results ?? [], release ?? undefined);
}

/** Owner approval and release state for every departure of a product, keyed by departure id. */
export async function ownerLaunchStates(env: DbEnv, productId: string): Promise<Map<string, OwnerLaunchState>> {
  const covering = (await env.DB.prepare(COVERING_APPROVALS_SQL).bind(productId, null).all<CoveringRow>()).results ?? [];
  const releases = (await env.DB.prepare(LIVE_RELEASES_SQL).bind(productId, null).all<SaleReleaseRow>()).results ?? [];
  const byDeparture = new Map<string, CoveringRow[]>();
  for (const row of covering) byDeparture.set(row.covered_departure_id, [...(byDeparture.get(row.covered_departure_id) ?? []), row]);
  const states = new Map<string, OwnerLaunchState>();
  for (const [departureId, rows] of byDeparture) {
    states.set(departureId, launchFrom(rows, releases.find((r) => r.departure_id === departureId)));
  }
  return states;
}

/** Launch state for a departure, or null when the departure is not owner-controlled. */
export async function launchStateFor(env: DbEnv, productId: string, departure: DepartureConfig): Promise<OwnerLaunchState | null> {
  return isOwnerControlled(departure) ? ownerLaunchState(env, productId, departure.id) : null;
}

function auditStatement(
  env: DbEnv,
  entry: { approvalId: string | null; productId: string | null; departureId?: string | null; action: string; actor: string; source: AuditSource; detail?: string | null; at: string },
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  ).bind(entry.approvalId, entry.productId, entry.departureId ?? null, entry.action, entry.actor, entry.source, entry.detail ?? null, entry.at);
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{2,79}$/;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function nonNegativeInt(value: unknown, max: number): number | null {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
  return Number.isInteger(n) && n >= 0 && n <= max ? n : null;
}

export type TermsInput = { supplierId: string; termsVersion: string; summary: string; ratesJson: string | null; source: "owner_statement" | "supplier_document" };

/** Records a private, versioned set of supplier terms (rates stay in D1; never shown to customers). */
export async function recordSupplierTerms(env: DbEnv, input: TermsInput, actor: string, source: AuditSource, now = new Date()): Promise<ApprovalResult> {
  const supplierId = clean(input.supplierId, 80);
  const version = clean(input.termsVersion, 40);
  const summary = clean(input.summary, 2000);
  if (!ID_PATTERN.test(supplierId)) return { ok: false, status: 400, message: "Supplier id: letters, numbers, dots, dashes or colons (3–80 characters)." };
  if (!VERSION_PATTERN.test(version)) return { ok: false, status: 400, message: "Terms version: letters, numbers, dots or dashes (1–40 characters)." };
  if (!summary) return { ok: false, status: 400, message: "Describe the terms (without needing to repeat the rates)." };
  let rates: string | null = null;
  if (input.ratesJson && input.ratesJson.trim()) {
    try {
      const parsed = JSON.parse(input.ratesJson);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      rates = JSON.stringify(parsed);
    } catch {
      return { ok: false, status: 400, message: "Rates must be a JSON object, for example {\"guidePerDepartureEur\": 100}." };
    }
  }
  const id = `${supplierId}:${version}`;
  const at = now.toISOString();
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO supplier_terms (id, supplier_id, terms_version, summary, rates_json, source, recorded_by, recorded_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(id, supplierId, version, summary, rates, input.source, actor, at),
      auditStatement(env, { approvalId: null, productId: null, action: "terms_recorded", actor, source, detail: `${id} (${input.source}${rates ? ", rates recorded privately" : ""})`, at }),
    ]);
  } catch (err) {
    if (/UNIQUE|PRIMARY KEY/i.test(String(err))) return { ok: false, status: 409, message: `Terms ${id} already exist. Record a new version instead.` };
    throw err;
  }
  return { ok: true, id };
}

export type ApprovalInput = {
  productId: string;
  supplierName: string;
  ownerName: string;
  approvalDate: string;
  termsId: string;
  seatsPerDeparture: unknown;
  maxVehicles: unknown;
  vehicleTypes: readonly string[];
  licensedGuides: unknown;
  englishGuides: unknown;
  ownerStatement: string;
  departureIds: readonly string[];
  ownerConfirms: boolean;
};

/** Creates an owner approval for a product's departures. It does not release anything for sale. */
export async function createOwnerApproval(
  env: DbEnv & CatalogueEnv,
  input: ApprovalInput,
  actor: string,
  source: AuditSource,
  now = new Date(),
): Promise<ApprovalResult> {
  if (!input.ownerConfirms) return { ok: false, status: 400, message: "Tick the owner confirmation to record the approval." };
  const scheduled = scheduledProduct(env, clean(input.productId, 80));
  if (!scheduled) return { ok: false, status: 400, message: "Unknown product." };
  const ownerName = clean(input.ownerName, 120);
  const supplierName = clean(input.supplierName, 120);
  const approvalDate = clean(input.approvalDate, 10);
  const statement = clean(input.ownerStatement, 4000);
  if (!ownerName) return { ok: false, status: 400, message: "Owner name is required." };
  if (!supplierName) return { ok: false, status: 400, message: "Supplier name is required." };
  if (!DATE_PATTERN.test(approvalDate) || Number.isNaN(Date.parse(`${approvalDate}T00:00:00Z`))) return { ok: false, status: 400, message: "Approval date must be YYYY-MM-DD." };
  if (!statement) return { ok: false, status: 400, message: "Record the owner's statement (what the supplier agreed)." };
  const seats = nonNegativeInt(input.seatsPerDeparture, 50);
  const maxVehicles = nonNegativeInt(input.maxVehicles, 20);
  const licensed = nonNegativeInt(input.licensedGuides, 20);
  const english = nonNegativeInt(input.englishGuides, 20);
  if (!seats) return { ok: false, status: 400, message: "Approved seats per departure must be 1–50." };
  if (!maxVehicles) return { ok: false, status: 400, message: "Max vehicles must be 1–20." };
  if (licensed === null || english === null) return { ok: false, status: 400, message: "Guide counts must be 0–20." };
  const types = [...new Set(input.vehicleTypes)].filter((t): t is ApprovedVehicleType => APPROVED_VEHICLE_TYPES.includes(t as ApprovedVehicleType));
  if (!types.length) return { ok: false, status: 400, message: "Select at least one approved vehicle type." };

  const terms = await env.DB.prepare(`SELECT id, supplier_id FROM supplier_terms WHERE id = ?`).bind(clean(input.termsId, 140)).first<{ id: string; supplier_id: string }>();
  if (!terms) return { ok: false, status: 400, message: "Select recorded supplier terms (record the terms version first)." };

  const ids = [...new Set(input.departureIds.map((d) => clean(d, 80)).filter(Boolean))];
  if (!ids.length) return { ok: false, status: 400, message: "Select at least one departure." };
  const departures: DepartureConfig[] = [];
  for (const id of ids) {
    const departure = scheduled.departures.find((d) => d.id === id);
    if (!departure) return { ok: false, status: 400, message: `Departure ${id} is not a departure of this product.` };
    if (!isOwnerControlled(departure)) return { ok: false, status: 400, message: `Departure ${id} is not owner-controlled; it cannot take an owner approval.` };
    departures.push(departure);
  }

  const id = `OA-${scheduled.product.id.slice(0, 24)}-${now.toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}`;
  const at = now.toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO owner_approvals (id, product_id, supplier_id, supplier_name, owner_name, approval_date, label, terms_id,
         seats_per_departure, max_vehicles, vehicle_types_json, licensed_guides, english_guides, owner_statement, status, created_by, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'active', ?15, ?16)`,
    ).bind(id, scheduled.product.id, terms.supplier_id, supplierName, ownerName, approvalDate, OWNER_CONFIRMED_LABEL, terms.id,
      seats, maxVehicles, JSON.stringify(types), licensed, english, statement, actor, at),
    ...departures.map((d) =>
      env.DB.prepare(`INSERT INTO owner_approval_departures (approval_id, product_id, departure_id, departure_date) VALUES (?1, ?2, ?3, ?4)`).bind(
        id,
        scheduled.product.id,
        d.id,
        d.date,
      ),
    ),
    auditStatement(env, {
      approvalId: id,
      productId: scheduled.product.id,
      action: "approval_created",
      actor,
      source,
      detail: `${departures.length} departures; ${seats} seats/departure; ${maxVehicles} vehicle(s) ${types.join("+")}; guides L${licensed}/E${english}; terms ${terms.id}; owner ${ownerName}; ${approvalDate}`,
      at,
    }),
  ]);
  return { ok: true, id };
}

/** Revokes an approval and withdraws every release made under it, in one transaction. */
export async function revokeOwnerApproval(env: DbEnv, approvalId: string, reason: string, actor: string, source: AuditSource, now = new Date()): Promise<ApprovalResult> {
  const why = clean(reason, 500);
  if (!why) return { ok: false, status: 400, message: "Give a reason for revoking the approval." };
  const row = await env.DB.prepare(`SELECT * FROM owner_approvals WHERE id = ?`).bind(approvalId).first<OwnerApprovalRow>();
  if (!row) return { ok: false, status: 404, message: "Approval not found." };
  if (row.status !== "active") return { ok: false, status: 409, message: "This approval is already revoked." };
  const at = now.toISOString();
  const released = (await env.DB.prepare(`SELECT departure_id FROM departure_sale_releases WHERE approval_id = ? AND status = 'released'`).bind(approvalId).all<{ departure_id: string }>()).results ?? [];
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE departure_sale_releases SET status = 'withdrawn', changed_by = ?2, changed_at = ?3, reason = ?4
       WHERE approval_id = ?1 AND status = 'released'`,
    ).bind(approvalId, actor, at, `approval revoked: ${why}`),
    env.DB.prepare(
      `UPDATE owner_approvals SET status = 'revoked', revoked_by = ?2, revoked_at = ?3, revoke_reason = ?4 WHERE id = ?1 AND status = 'active'`,
    ).bind(approvalId, actor, at, why),
    ...released.map((r) =>
      auditStatement(env, { approvalId, productId: row.product_id, departureId: r.departure_id, action: "departure_withdrawn", actor, source, detail: "approval revoked", at }),
    ),
    auditStatement(env, { approvalId, productId: row.product_id, action: "approval_revoked", actor, source, detail: why, at }),
  ]);
  return { ok: true, id: approvalId };
}

/** Opens one departure for sale under the most recent active approval that covers it. */
export async function releaseDepartureForSale(
  env: DbEnv & CatalogueEnv,
  productId: string,
  departureId: string,
  actor: string,
  source: AuditSource,
  reason: string | null = null,
  now = new Date(),
): Promise<ApprovalResult> {
  const scheduled = scheduledProduct(env, productId);
  const departure = scheduled?.departures.find((d) => d.id === departureId);
  if (!scheduled || !departure) return { ok: false, status: 404, message: "Unknown departure for this product." };
  if (!isOwnerControlled(departure)) return { ok: false, status: 400, message: "This departure is not owner-controlled." };
  const approval = await env.DB.prepare(COVERING_APPROVALS_SQL).bind(productId, departureId).first<CoveringRow>();
  if (!approval) return { ok: false, status: 409, message: "No active owner approval covers this departure. Record the approval first." };
  if ((await supplierBasis(env, approval.id)).kind === "missing") return { ok: false, status: 409, message: SUPPLIER_BASIS_MISSING };
  const at = now.toISOString();
  const note = clean(reason ?? "", 300) || null;
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO departure_sale_releases (product_id, departure_id, status, approval_id, changed_by, changed_at, reason)
         VALUES (?1, ?2, 'released', ?3, ?4, ?5, ?6)
         ON CONFLICT(product_id, departure_id) DO UPDATE SET
           status = 'released', approval_id = excluded.approval_id, changed_by = excluded.changed_by,
           changed_at = excluded.changed_at, reason = excluded.reason`,
      ).bind(productId, departureId, approval.id, actor, at, note),
      auditStatement(env, { approvalId: approval.id, productId, departureId, action: "departure_released", actor, source, detail: note, at }),
    ]);
  } catch (err) {
    if (/supplier document or an owner risk acceptance/.test(String(err))) return { ok: false, status: 409, message: SUPPLIER_BASIS_MISSING };
    throw err;
  }
  return { ok: true, id: approval.id };
}

export const SUPPLIER_BASIS_MISSING =
  "This approval has no inspected supplier document and no owner risk acceptance. Mark an attached copy as read, or record an owner risk acceptance, before releasing a date.";

export async function supplierBasis(env: DbEnv, approvalId: string): Promise<SupplierBasis> {
  const inspected = await env.DB.prepare(`SELECT COUNT(*) AS n FROM owner_approval_attachments WHERE approval_id = ? AND inspected_at IS NOT NULL`)
    .bind(approvalId)
    .first<{ n: number }>();
  if (Number(inspected?.n ?? 0) > 0) return { kind: "inspected", inspectedFiles: Number(inspected!.n) };
  const risk = await env.DB.prepare(
    `SELECT id, accepted_by, acceptance_date FROM owner_risk_acceptances WHERE approval_id = ? AND status = 'active' ORDER BY recorded_at DESC LIMIT 1`,
  )
    .bind(approvalId)
    .first<{ id: string; accepted_by: string; acceptance_date: string }>();
  if (risk) return { kind: "risk_accepted", acceptanceId: risk.id, acceptedBy: risk.accepted_by, acceptanceDate: risk.acceptance_date };
  return { kind: "missing" };
}

export type RiskAcceptanceInput = {
  approvalId: string;
  acceptedBy: string;
  acceptanceDate: string;
  missingItems: string;
  ownerStatement: string;
  ownerAccepts: boolean;
};

/**
 * Records that the owner proceeds without inspected supplier documents for one approval. Labelled
 * RISK_ACCEPTED_LABEL; it closes the supplier-basis requirement for releases, never claims a document check.
 */
export async function recordRiskAcceptance(env: DbEnv, input: RiskAcceptanceInput, actor: string, source: AuditSource, now = new Date()): Promise<ApprovalResult> {
  if (!input.ownerAccepts) return { ok: false, status: 400, message: "Tick the owner risk acceptance to record it." };
  const approval = await env.DB.prepare(`SELECT id, product_id, status FROM owner_approvals WHERE id = ?`).bind(clean(input.approvalId, 140)).first<{ id: string; product_id: string; status: string }>();
  if (!approval) return { ok: false, status: 404, message: "Approval not found." };
  if (approval.status !== "active") return { ok: false, status: 409, message: "This approval is revoked." };
  const acceptedBy = clean(input.acceptedBy, 120);
  const date = clean(input.acceptanceDate, 10);
  const missing = clean(input.missingItems, 1000);
  const statement = clean(input.ownerStatement, 2000);
  if (!acceptedBy) return { ok: false, status: 400, message: "Owner name is required." };
  if (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { ok: false, status: 400, message: "Acceptance date must be YYYY-MM-DD." };
  if (!missing) return { ok: false, status: 400, message: "List the supplier documents that are missing or not inspected." };
  if (!statement) return { ok: false, status: 400, message: "Record why you accept proceeding without them." };
  const id = `RA-${crypto.randomUUID().slice(0, 12)}`;
  await env.DB.prepare(
    `INSERT INTO owner_risk_acceptances (id, approval_id, product_id, risk, label, missing_items, owner_statement, accepted_by, acceptance_date, recorded_by, source, recorded_at, status)
     VALUES (?1, ?2, ?3, 'supplier_documents', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'active')`,
  )
    .bind(id, approval.id, approval.product_id, RISK_ACCEPTED_LABEL, missing, statement, acceptedBy, date, actor, source, now.toISOString())
    .run();
  return { ok: true, id };
}

/**
 * Withdraws a risk acceptance. If nothing else supports the approval (no inspected document, no other
 * active acceptance), every date released under it is withdrawn from sale in the same transaction.
 */
export async function withdrawRiskAcceptance(env: DbEnv, acceptanceId: string, reason: string, actor: string, source: AuditSource, now = new Date()): Promise<ApprovalResult> {
  const why = clean(reason, 500);
  if (!why) return { ok: false, status: 400, message: "Give a reason for withdrawing the risk acceptance." };
  const row = await env.DB.prepare(`SELECT * FROM owner_risk_acceptances WHERE id = ?`).bind(acceptanceId).first<RiskAcceptanceRow>();
  if (!row) return { ok: false, status: 404, message: "Risk acceptance not found." };
  if (row.status !== "active") return { ok: false, status: 409, message: "This risk acceptance is already withdrawn." };
  const at = now.toISOString();
  const unsupported = `NOT EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = ?1 AND inspected_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM owner_risk_acceptances WHERE approval_id = ?1 AND status = 'active' AND id <> ?2)`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
       SELECT approval_id, product_id, departure_id, 'departure_withdrawn', ?3, ?4, 'owner risk acceptance withdrawn', ?5
       FROM departure_sale_releases WHERE approval_id = ?1 AND status = 'released' AND ${unsupported}`,
    ).bind(row.approval_id, row.id, actor, source, at),
    env.DB.prepare(
      `UPDATE departure_sale_releases SET status = 'withdrawn', changed_by = ?3, changed_at = ?4, reason = ?5
       WHERE approval_id = ?1 AND status = 'released' AND ${unsupported}`,
    ).bind(row.approval_id, row.id, actor, at, `risk acceptance withdrawn: ${why}`),
    env.DB.prepare(
      `UPDATE owner_risk_acceptances SET status = 'withdrawn', withdrawn_by = ?2, withdrawn_at = ?3, withdraw_reason = ?4 WHERE id = ?1 AND status = 'active'`,
    ).bind(row.id, actor, at, why),
  ]);
  return { ok: true, id: row.id };
}

/** Takes one departure off sale (existing bookings are unaffected). */
export async function withdrawDepartureFromSale(
  env: DbEnv,
  productId: string,
  departureId: string,
  actor: string,
  source: AuditSource,
  reason: string | null = null,
  now = new Date(),
): Promise<ApprovalResult> {
  const current = await env.DB.prepare(`SELECT * FROM departure_sale_releases WHERE product_id = ? AND departure_id = ?`).bind(productId, departureId).first<SaleReleaseRow>();
  if (!current || current.status !== "released") return { ok: false, status: 409, message: "This departure is not released for sale." };
  const at = now.toISOString();
  const note = clean(reason ?? "", 300) || null;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE departure_sale_releases SET status = 'withdrawn', changed_by = ?3, changed_at = ?4, reason = ?5
       WHERE product_id = ?1 AND departure_id = ?2 AND status = 'released'`,
    ).bind(productId, departureId, actor, at, note),
    auditStatement(env, { approvalId: current.approval_id, productId, departureId, action: "departure_withdrawn", actor, source, detail: note, at }),
  ]);
  return { ok: true, id: current.approval_id };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Optional: records that a copy of supplier correspondence exists (file name, SHA-256, where it is kept).
 * The file itself is not stored by the Worker. Recording one never changes what can be sold.
 */
export async function addApprovalAttachment(
  env: DbEnv,
  approvalId: string,
  file: { fileName: string; sha256: string; sizeBytes: number | null; storageNote: string },
  actor: string,
  source: AuditSource,
  now = new Date(),
): Promise<ApprovalResult> {
  const approval = await env.DB.prepare(`SELECT id, product_id FROM owner_approvals WHERE id = ?`).bind(approvalId).first<{ id: string; product_id: string }>();
  if (!approval) return { ok: false, status: 404, message: "Approval not found." };
  const fileName = clean(file.fileName, 200).replace(/[\\/]/g, "_");
  const sha = clean(file.sha256, 64).toLowerCase();
  if (!fileName) return { ok: false, status: 400, message: "File name is required." };
  if (!SHA256_HEX.test(sha)) return { ok: false, status: 400, message: "SHA-256 must be 64 hexadecimal characters." };
  const id = `ATT-${crypto.randomUUID().slice(0, 12)}`;
  const at = now.toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO owner_approval_attachments (id, approval_id, file_name, sha256, size_bytes, storage_note, added_by, added_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).bind(id, approvalId, fileName, sha, file.sizeBytes, clean(file.storageNote, 300) || "Kept externally by the owner", actor, at),
    auditStatement(env, { approvalId, productId: approval.product_id, action: "attachment_added", actor, source, detail: `${fileName} sha256:${sha.slice(0, 12)}…`, at }),
  ]);
  return { ok: true, id };
}

/** Marks an attachment as read by a named person. Only this makes correspondence "inspected". */
export async function markAttachmentInspected(env: DbEnv, attachmentId: string, note: string, actor: string, source: AuditSource, now = new Date()): Promise<ApprovalResult> {
  const row = await env.DB.prepare(
    `SELECT t.*, a.product_id FROM owner_approval_attachments t JOIN owner_approvals a ON a.id = t.approval_id WHERE t.id = ?`,
  ).bind(attachmentId).first<AttachmentRow & { product_id: string }>();
  if (!row) return { ok: false, status: 404, message: "Attachment not found." };
  if (row.inspected_at) return { ok: false, status: 409, message: "This attachment is already marked inspected." };
  const at = now.toISOString();
  await env.DB.batch([
    env.DB.prepare(`UPDATE owner_approval_attachments SET inspected_by = ?2, inspected_at = ?3, inspection_note = ?4 WHERE id = ?1 AND inspected_at IS NULL`).bind(
      attachmentId,
      actor,
      at,
      clean(note, 500) || null,
    ),
    auditStatement(env, { approvalId: row.approval_id, productId: row.product_id, action: "attachment_inspected", actor, source, detail: row.file_name, at }),
  ]);
  return { ok: true, id: attachmentId };
}

export type ApprovalView = {
  approval: OwnerApprovalRow;
  departures: ApprovalDepartureRow[];
  attachments: AttachmentRow[];
  riskAcceptances: RiskAcceptanceRow[];
  terms: SupplierTermsRow | null;
};

export async function listOwnerApprovals(env: DbEnv, productId?: string): Promise<ApprovalView[]> {
  const approvals = (await env.DB.prepare(`SELECT * FROM owner_approvals WHERE (?1 IS NULL OR product_id = ?1) ORDER BY created_at DESC`).bind(productId ?? null).all<OwnerApprovalRow>()).results ?? [];
  const views: ApprovalView[] = [];
  for (const approval of approvals) {
    const departures = (await env.DB.prepare(`SELECT * FROM owner_approval_departures WHERE approval_id = ? ORDER BY departure_date, departure_id`).bind(approval.id).all<ApprovalDepartureRow>()).results ?? [];
    const attachments = (await env.DB.prepare(`SELECT * FROM owner_approval_attachments WHERE approval_id = ? ORDER BY added_at`).bind(approval.id).all<AttachmentRow>()).results ?? [];
    const riskAcceptances = (await env.DB.prepare(`SELECT * FROM owner_risk_acceptances WHERE approval_id = ? ORDER BY recorded_at`).bind(approval.id).all<RiskAcceptanceRow>()).results ?? [];
    const terms = await env.DB.prepare(
      `SELECT id, supplier_id, terms_version, summary, source, recorded_by, recorded_at FROM supplier_terms WHERE id = ?`,
    ).bind(approval.terms_id).first<SupplierTermsRow>();
    views.push({ approval, departures, attachments, riskAcceptances, terms: terms ?? null });
  }
  return views;
}

export async function listSupplierTerms(env: DbEnv): Promise<SupplierTermsRow[]> {
  return (
    (await env.DB.prepare(`SELECT id, supplier_id, terms_version, summary, source, recorded_by, recorded_at FROM supplier_terms ORDER BY recorded_at DESC`).all<SupplierTermsRow>()).results ?? []
  );
}

export async function listSaleReleases(env: DbEnv, productId: string): Promise<SaleReleaseRow[]> {
  return (await env.DB.prepare(`SELECT * FROM departure_sale_releases WHERE product_id = ? ORDER BY departure_id`).bind(productId).all<SaleReleaseRow>()).results ?? [];
}

export async function listApprovalAudit(env: DbEnv, limit = 100): Promise<ApprovalAuditRow[]> {
  return (await env.DB.prepare(`SELECT * FROM owner_approval_audit ORDER BY id DESC LIMIT ?`).bind(limit).all<ApprovalAuditRow>()).results ?? [];
}
