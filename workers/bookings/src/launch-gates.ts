/**
 * Launch gates the owner approval does NOT cover (migration 0015, launch_gate_signoffs).
 *
 * Legal and safety diligence (supplier insurance/licensing inspection, VAT/TOMS, Wow A Tour operating
 * licensing and liability) and owner attestations of settings outside the Worker (WAF rule, production
 * email receipt). Each is an append-only owner sign-off: recorded once, withdrawn once, never edited or
 * deleted. They do not block a sale release in the database (they are owner business decisions); the admin
 * shows them next to every approval and the release preflight fails while a gate is open.
 * Owner commercial approval is not legal clearance.
 */
import type { AuditSource } from "./owner-approvals";

type DbEnv = { DB: D1Database };

export type GateKind = "legal_safety" | "technical";
export type GateOutcome = "cleared" | "owner_accepts_risk" | "attested";

export type LaunchGate = { key: string; kind: GateKind; title: string; detail: string };

export const LAUNCH_GATES: readonly LaunchGate[] = [
  {
    key: "supplier_due_diligence",
    kind: "legal_safety",
    title: "Supplier insurance and licensing inspected",
    detail:
      "Supplier tourism licence (M.H.T.E.), passenger-transport licence and insurance, public liability insurance and the guide's Tour Guide Register entry, read by the owner. Not covered by the owner approval.",
  },
  {
    key: "vat_toms",
    kind: "legal_safety",
    title: "VAT / TOMS and Greek VAT position",
    detail: "Margin scheme (TOMS) treatment and any Greek VAT registration or myDATA duty, confirmed with the accountant/adviser.",
  },
  {
    key: "operating_licensing_liability",
    kind: "legal_safety",
    title: "Wow A Tour operating licensing and liability",
    detail:
      "Selling entity, the Greek travel-agency route (own registration, Greek agent, or selling through the licensed supplier), package-travel position and Wow A Tour's own liability insurance.",
  },
  {
    key: "waf_rate_limit",
    kind: "technical",
    title: "WAF checkout rate-limiting rule active",
    detail: "Owner attestation that the zone rule from runbook §6.2 is deployed and enabled (used when the read-only API check is not available).",
  },
  {
    key: "production_email_received",
    kind: "technical",
    title: "Production email test received",
    detail: "Owner attestation that the PRODUCTION email test from /admin/email-test arrived in info@wowatour.com.",
  },
];

export const NOT_LEGAL_CLEARANCE = "Owner commercial approval is not legal clearance.";

export type GateSignoffRow = {
  id: string;
  gate: string;
  outcome: GateOutcome;
  summary: string;
  signed_by: string;
  signoff_date: string;
  recorded_by: string;
  source: string;
  recorded_at: string;
  status: "active" | "withdrawn";
  withdrawn_by: string | null;
  withdrawn_at: string | null;
  withdraw_reason: string | null;
};

export type GateState = { gate: LaunchGate; signoff: GateSignoffRow | null };

type Result = { ok: true; id: string } | { ok: false; status: number; message: string };

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function launchGate(key: string): LaunchGate | undefined {
  return LAUNCH_GATES.find((g) => g.key === key);
}

export function outcomeLabel(outcome: GateOutcome): string {
  if (outcome === "cleared") return "Cleared by the owner (advice or documents obtained)";
  if (outcome === "owner_accepts_risk") return "Owner accepts the risk (not cleared)";
  return "Attested active by the owner";
}

export async function listGateSignoffs(env: DbEnv): Promise<GateSignoffRow[]> {
  return (await env.DB.prepare(`SELECT * FROM launch_gate_signoffs ORDER BY recorded_at DESC`).all<GateSignoffRow>()).results ?? [];
}

/** Every gate with its latest active sign-off (null = open). */
export async function launchGateStates(env: DbEnv): Promise<GateState[]> {
  const rows = await listGateSignoffs(env);
  return LAUNCH_GATES.map((gate) => ({ gate, signoff: rows.find((r) => r.gate === gate.key && r.status === "active") ?? null }));
}

export type SignoffInput = { gate: string; outcome: string; summary: string; signedBy: string; signoffDate: string; ownerConfirms: boolean };

export async function recordGateSignoff(env: DbEnv, input: SignoffInput, actor: string, source: AuditSource, now = new Date()): Promise<Result> {
  const gate = launchGate(clean(input.gate, 60));
  if (!gate) return { ok: false, status: 404, message: "Unknown launch gate." };
  if (!input.ownerConfirms) return { ok: false, status: 400, message: "Tick the owner confirmation to record the sign-off." };
  const outcome = clean(input.outcome, 30) as GateOutcome;
  const allowed: GateOutcome[] = gate.kind === "technical" ? ["attested"] : ["cleared", "owner_accepts_risk"];
  if (!allowed.includes(outcome)) return { ok: false, status: 400, message: `Outcome must be one of: ${allowed.join(", ")}.` };
  const summary = clean(input.summary, 2000);
  const signedBy = clean(input.signedBy, 120);
  const date = clean(input.signoffDate, 10);
  if (!summary) return { ok: false, status: 400, message: "Say what was checked or decided, and on whose advice." };
  if (!signedBy) return { ok: false, status: 400, message: "Owner name is required." };
  if (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return { ok: false, status: 400, message: "Date must be YYYY-MM-DD." };
  const id = `LG-${crypto.randomUUID().slice(0, 12)}`;
  await env.DB.prepare(
    `INSERT INTO launch_gate_signoffs (id, gate, outcome, summary, signed_by, signoff_date, recorded_by, source, recorded_at, status)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'active')`,
  )
    .bind(id, gate.key, outcome, summary, signedBy, date, actor, source, now.toISOString())
    .run();
  return { ok: true, id };
}

export async function withdrawGateSignoff(env: DbEnv, id: string, reason: string, actor: string, now = new Date()): Promise<Result> {
  const why = clean(reason, 500);
  if (!why) return { ok: false, status: 400, message: "Give a reason for withdrawing the sign-off." };
  const row = await env.DB.prepare(`SELECT id, status FROM launch_gate_signoffs WHERE id = ?`).bind(id).first<{ id: string; status: string }>();
  if (!row) return { ok: false, status: 404, message: "Sign-off not found." };
  if (row.status !== "active") return { ok: false, status: 409, message: "This sign-off is already withdrawn." };
  await env.DB.prepare(`UPDATE launch_gate_signoffs SET status = 'withdrawn', withdrawn_by = ?2, withdrawn_at = ?3, withdraw_reason = ?4 WHERE id = ?1 AND status = 'active'`)
    .bind(id, actor, now.toISOString(), why)
    .run();
  return { ok: true, id };
}
