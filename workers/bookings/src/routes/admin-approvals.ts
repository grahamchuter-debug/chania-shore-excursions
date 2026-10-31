/**
 * Admin: owner commercial approvals and per-departure sale release (behind Cloudflare Access, like the
 * rest of /admin). Approval records what the owner states about a supplier agreement; release is the
 * separate, explicit step that opens one departure for sale. Every change is audited (owner-approvals.ts).
 * The approval records the supplier basis statement; legal and safety diligence is shown beside it as
 * separate launch gates (launch-gates.ts) that the approval does not satisfy.
 */
import { OWNER_CONFIRMED_LABEL, SUPPLIER_BASIS_STATEMENT, isOwnerControlled, parseVehicleTypes, APPROVED_VEHICLE_TYPES } from "../../../../shared/world-booking/owner-approval";
import { VEHICLE_LABELS, departureSaleBlock, type VehicleKey } from "../../../../shared/world-booking/departures";
import { allowUnapprovedPriceInTest, scheduledProducts, workerRuntime } from "../catalogue";
import { departurePaidSummary } from "../inventory";
import {
  addApprovalAttachment,
  confirmSupplierBasis,
  createOwnerApproval,
  listApprovalAudit,
  listOwnerApprovals,
  listSaleReleases,
  listSupplierTerms,
  markAttachmentInspected,
  ownerLaunchStates,
  recordSupplierTerms,
  releaseDepartureForSale,
  revokeOwnerApproval,
  withdrawDepartureFromSale,
  type ApprovalResult,
  type ApprovalView,
} from "../owner-approvals";
import { NOT_LEGAL_CLEARANCE, launchGateStates, listGateSignoffs, outcomeLabel, recordGateSignoff, withdrawGateSignoff, type GateState } from "../launch-gates";
import { errorPage, escapeHtml, htmlPage, readForm, redirect } from "./admin";

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const NOTICES: Record<string, string> = {
  terms: "Supplier terms recorded (private, admin only).",
  created: "Owner approval recorded. Nothing is on sale until you release each departure.",
  revoked: "Approval revoked. Every departure released under it has been withdrawn from sale.",
  released: "Departure released for sale.",
  withdrawn: "Departure withdrawn from sale. Existing bookings are unaffected.",
  attached: "Attachment fingerprint recorded. The file itself is not stored here.",
  inspected: "Attachment marked as inspected by you.",
  basis: "Supplier basis statement recorded on the approval. Each date still needs its own release.",
  gate_signed: "Launch gate sign-off recorded.",
  gate_withdrawn: "Launch gate sign-off withdrawn; the gate is open again.",
};

export const LAUNCH_GATES_PATH = "/admin/approvals/launch-gates";

export function isApprovalsPath(path: string): boolean {
  return path === "/admin/approvals" || path.startsWith("/admin/approvals/");
}

function ownerControlledProducts(env: Env) {
  return scheduledProducts(env).filter((p) => p.departures.some((d) => isOwnerControlled(d)));
}

function vehicleLabel(type: string): string {
  return type in VEHICLE_LABELS ? VEHICLE_LABELS[type as VehicleKey] : type;
}

function capacityText(v: ApprovalView): string {
  const a = v.approval;
  const types = parseVehicleTypes(a.vehicle_types_json).map(vehicleLabel).join(", ");
  return `${a.seats_per_departure} seats per departure · up to ${a.max_vehicles} vehicle${a.max_vehicles === 1 ? "" : "s"} (${types}) · licensed guides ${a.licensed_guides} · English-speaking guides ${a.english_guides}`;
}

function documentationText(v: ApprovalView): string {
  const inspected = v.attachments.filter((t) => t.inspected_at);
  if (!inspected.length) return OWNER_CONFIRMED_LABEL;
  return `${OWNER_CONFIRMED_LABEL}. ${inspected.length} attached cop${inspected.length === 1 ? "y" : "ies"} inspected (${inspected.map((t) => `${t.file_name} by ${t.inspected_by}`).join("; ")}).`;
}

/** Commercial confirmation (supplier basis) recorded on the approval; inspected documents are listed separately. */
function supplierBasisText(v: ApprovalView): string {
  const a = v.approval;
  if (a.supplier_basis) {
    const how = a.supplier_basis_source === "added_to_existing_approval" ? "added to this approval" : "recorded with this approval";
    return `${a.supplier_basis} (${how}: ${a.supplier_basis_confirmed_by ?? ""}, ${a.supplier_basis_confirmed_at ?? ""})`;
  }
  if (v.attachments.some((t) => t.inspected_at)) return "Supplier document inspected (approval recorded before the supplier basis statement existed).";
  return "MISSING: this approval was recorded before the supplier basis statement existed. Confirm the statement below before releasing a date.";
}

function inspectedText(v: ApprovalView): string {
  const inspected = v.attachments.filter((t) => t.inspected_at);
  if (!inspected.length) return "None recorded. No supplier document has been inspected in this system.";
  return inspected.map((t) => `${t.file_name} read by ${t.inspected_by} (${t.inspected_at})`).join("; ");
}

function hasSupplierBasis(v: ApprovalView): boolean {
  return Boolean(v.approval.supplier_basis) || v.attachments.some((t) => t.inspected_at);
}

function basisForm(v: ApprovalView): string {
  const a = v.approval;
  if (a.status !== "active" || a.supplier_basis) return "";
  return `<h2 style="margin-top:16px">Confirm the supplier basis statement</h2>
    <p class="muted">This approval predates the combined approval. Confirming adds the statement below to it, once; new approvals include it from the start.</p>
    <form method="POST" action="/admin/approvals/${encodeURIComponent(a.id)}/supplier-basis">
      <div class="form-grid">
        <label for="sb-owner-${escapeHtml(a.id)}">Owner</label><input id="sb-owner-${escapeHtml(a.id)}" name="ownerName" maxlength="120" required>
        <span></span><label class="small"><input type="checkbox" name="ownerConfirms" value="yes" required> ${escapeHtml(SUPPLIER_BASIS_STATEMENT)}</label>
      </div>
      <div class="actions"><button class="btn btn-secondary btn-small" type="submit">Confirm statement</button></div>
    </form>`;
}

function gateStatusText(state: GateState): string {
  const s = state.signoff;
  if (!s) return "OPEN";
  return `${outcomeLabel(s.outcome)} — ${s.signed_by}, ${s.signoff_date}: ${s.summary}`;
}

/** Legal and safety diligence shown beside every approval: separate gates, never satisfied by it. */
function legalSection(gates: GateState[]): string {
  const legal = gates.filter((g) => g.gate.kind === "legal_safety");
  return `<div class="panel panel-danger" style="margin-top:16px"><strong>Not covered by this approval. ${escapeHtml(NOT_LEGAL_CLEARANCE)}</strong>
    <ul>${legal.map((g) => `<li>${escapeHtml(g.gate.title)}: <strong>${escapeHtml(gateStatusText(g))}</strong></li>`).join("")}</ul>
    <span class="small">Tracked as separate launch gates (<a href="${LAUNCH_GATES_PATH}">Launch gates</a>). They do not block a release in the system; the release preflight fails while one is open.</span></div>`;
}

function approvalCard(v: ApprovalView, gates: GateState[]): string {
  const a = v.approval;
  const path = `/admin/approvals/${encodeURIComponent(a.id)}`;
  const rows: Array<[string, string]> = [
    ["Status", a.status === "active" ? "ACTIVE" : `REVOKED ${a.revoked_at ?? ""} by ${a.revoked_by ?? "?"}: ${a.revoke_reason ?? ""}`],
    ["Documentation", documentationText(v)],
    ["Commercial confirmation (supplier basis)", supplierBasisText(v)],
    ["Supplier documents inspected", inspectedText(v)],
    ["Owner", a.owner_name],
    ["Approval date", a.approval_date],
    ["Supplier", `${a.supplier_name} (${a.supplier_id})`],
    ["Commercial terms", v.terms ? `${v.terms.id} — ${v.terms.summary} (rates held privately in D1; ${v.terms.source.replace("_", " ")})` : a.terms_id],
    ["Approved capacity", capacityText(v)],
    ["Owner statement", a.owner_statement],
    ["Departures covered", `${v.departures.length}: ${v.departures.map((d) => d.departure_date).join(", ")}`],
    ["Recorded", `${a.created_at} by ${a.created_by}`],
  ];
  const attachments = v.attachments.length
    ? `<table><thead><tr><th>File</th><th>SHA-256</th><th>Kept</th><th>Added</th><th>Inspected</th></tr></thead><tbody>${v.attachments
        .map(
          (t) => `<tr><td>${escapeHtml(t.file_name)}</td><td class="mono small">${escapeHtml(t.sha256)}</td><td class="small">${escapeHtml(t.storage_note)}</td><td class="small">${escapeHtml(t.added_at)} ${escapeHtml(t.added_by)}</td><td class="small">${
            t.inspected_at
              ? `${escapeHtml(t.inspected_at)} by ${escapeHtml(t.inspected_by ?? "")}${t.inspection_note ? ` — ${escapeHtml(t.inspection_note)}` : ""}`
              : `<form class="inline-form" method="POST" action="/admin/approvals/attachments/${encodeURIComponent(t.id)}/inspect"><input type="text" name="note" maxlength="300" placeholder="What you checked (optional)"><button class="btn btn-secondary btn-small" type="submit">I have read this copy</button></form>`
          }</td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<p class="muted">No attachments. Optional: an attached copy is marked inspected only when you click "I have read this copy".</p>`;
  const activeForms =
    a.status === "active"
      ? `<h2 style="margin-top:16px">Attach a copy (optional)</h2>
      <p class="muted">Choose the saved email (.eml) or PDF. Only its name, size and SHA-256 fingerprint are recorded; the file stays where you keep it.</p>
      <form class="inline-form" method="POST" action="${path}/attachments" enctype="multipart/form-data">
        <input type="file" name="file" accept=".eml,.pdf,.msg,.txt,.png,.jpg,.jpeg" required>
        <input type="text" name="storageNote" maxlength="200" placeholder="Where it is kept, e.g. Mac private folder">
        <button class="btn btn-secondary btn-small" type="submit">Record attachment</button>
      </form>
      <h2 style="margin-top:16px">Revoke this approval</h2>
      <form class="inline-form" method="POST" action="${path}/revoke">
        <input type="text" name="reason" maxlength="300" placeholder="Reason (required)" required>
        <label class="small"><input type="checkbox" name="confirmRevoke" value="yes" required> Withdraw every departure released under it</label>
        <button class="btn btn-danger btn-small" type="submit">Revoke</button>
      </form>`
      : "";
  return `<div class="card" id="${escapeHtml(a.id)}">
    <div class="eyebrow">Owner approval · ${escapeHtml(a.product_id)}</div>
    <h2 class="mono">${escapeHtml(a.id)}</h2>
    <div class="badge">${escapeHtml(OWNER_CONFIRMED_LABEL)}</div>
    <dl>${rows.map(([k, val]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(val)}</dd>`).join("")}</dl>
    ${legalSection(gates)}
    <h2 style="margin-top:16px">Attachments</h2>
    ${attachments}
    ${basisForm(v)}
    ${activeForms}
  </div>`;
}

async function approvalsPage(url: URL, env: Env, actor: string): Promise<Response> {
  const notice = NOTICES[url.searchParams.get("notice") ?? ""];
  const runtime = workerRuntime(env);
  const now = new Date();
  const approvals = await listOwnerApprovals(env);
  const gates = await launchGateStates(env);
  const openLegal = gates.filter((g) => g.gate.kind === "legal_safety" && g.signoff?.outcome !== "cleared");
  const basisOk = new Map(approvals.map((v) => [v.approval.id, hasSupplierBasis(v)]));
  const sections: string[] = [];
  for (const scheduled of ownerControlledProducts(env)) {
    const launches = await ownerLaunchStates(env, scheduled.product.id);
    const releases = await listSaleReleases(env, scheduled.product.id);
    const rows: string[] = [];
    for (const d of scheduled.departures.filter((x) => isOwnerControlled(x))) {
      const launch = launches.get(d.id) ?? { grant: null, released: false };
      const summary = await departurePaidSummary(env, d.id);
      const block = departureSaleBlock({
        departure: d,
        commercials: scheduled.commercials,
        runtime,
        now,
        operating: summary.confirmedBookings > 0,
        allowUnapprovedPriceInTest: allowUnapprovedPriceInTest(env),
        ownerLaunch: launch,
      });
      const last = releases.find((r) => r.departure_id === d.id);
      const releaseText = launch.released
        ? `RELEASED ${last ? `${last.changed_at.slice(0, 16)} by ${last.changed_by}` : ""}`
        : last
          ? `not released (last: ${last.status} ${last.changed_at.slice(0, 16)} by ${last.changed_by}${last.reason ? `, ${last.reason}` : ""})`
          : "not released";
      const hidden = `<input type="hidden" name="productId" value="${escapeHtml(scheduled.product.id)}"><input type="hidden" name="departureId" value="${escapeHtml(d.id)}">`;
      const action = launch.released
        ? `<form class="inline-form" method="POST" action="/admin/approvals/withdraw">${hidden}<input type="text" name="reason" maxlength="200" placeholder="Reason (optional)"><button class="btn btn-secondary btn-small" type="submit">Withdraw from sale</button></form>`
        : launch.grant && !basisOk.get(launch.grant.approvalId)
          ? `<span class="small">Needs the supplier basis statement first: confirm it on <a href="#${escapeHtml(launch.grant.approvalId)}">the approval</a></span>`
          : launch.grant
          ? `<form class="inline-form" method="POST" action="/admin/approvals/release">${hidden}<label class="small"><input type="checkbox" name="confirmRelease" value="yes" required> Open this date for ${runtime === "live" ? "LIVE customer payments" : `sale (${runtime} mode)`}</label><button class="btn btn-primary btn-small" type="submit">Release for sale</button></form>`
          : `<span class="small">Needs an owner approval first</span>`;
      rows.push(`<tr>
        <td class="mono">${escapeHtml(d.id)}${d.testOnly ? `<br><span class="small">TEST ONLY</span>` : ""}</td>
        <td>${escapeHtml(d.date)}<br><span class="small">${escapeHtml(d.shipName)} ${escapeHtml(d.portArrival)}–${escapeHtml(d.portDeparture)}</span></td>
        <td class="small">${launch.grant ? `<a href="#${escapeHtml(launch.grant.approvalId)}">${escapeHtml(launch.grant.approvalId)}</a>` : "none"}</td>
        <td class="small">${escapeHtml(releaseText)}</td>
        <td>${escapeHtml(block?.code ?? "ON SALE")}</td>
        <td>${action}</td>
      </tr>`);
    }
    sections.push(`<div class="card">
      <div class="eyebrow">${escapeHtml(scheduled.tour.code)}</div>
      <h2>${escapeHtml(scheduled.product.name)}</h2>
      <p class="muted">Payments runtime: <strong>${escapeHtml(runtime)}</strong>. A date takes payments only when it has an active owner approval, has been released here, and every other check passes (bookings switched on, payments mode, price approved, cut-off, seats).</p>
      ${openLegal.length ? `<div class="panel panel-danger small">Legal/safety launch gates not cleared: ${openLegal.map((g) => escapeHtml(`${g.gate.title} (${g.signoff ? "owner accepts the risk" : "open"})`)).join("; ")}. ${escapeHtml(NOT_LEGAL_CLEARANCE)} Releasing a date does not clear them (<a href="${LAUNCH_GATES_PATH}">Launch gates</a>).</div>` : ""}
      <p><a class="btn btn-secondary btn-small" href="/admin/approvals/new?product=${encodeURIComponent(scheduled.product.id)}">Record a new owner approval</a></p>
      <div class="table-scroll"><table><thead><tr><th>Departure</th><th>Date / ship</th><th>Owner approval</th><th>Sale release</th><th>Sale gate now</th><th>Action</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>
    </div>`);
  }
  const audit = await listApprovalAudit(env, 100);
  const auditRows = audit
    .map(
      (e) => `<tr><td class="mono small">${escapeHtml(e.created_at.replace("T", " ").slice(0, 19))}</td><td>${escapeHtml(e.actor)}</td><td class="small">${escapeHtml(e.source)}</td><td>${escapeHtml(e.action)}</td><td class="mono small">${escapeHtml(e.departure_id ?? e.approval_id ?? "")}</td><td class="small">${escapeHtml(e.detail ?? "")}</td></tr>`,
    )
    .join("");
  return htmlPage(
    "Owner approvals",
    `${notice ? `<div class="panel panel-ok">${escapeHtml(notice)}</div>` : ""}
    <div class="card">
      <div class="eyebrow">Chania booking admin</div>
      <h1>Owner approvals &amp; sale release</h1>
      <p class="muted">An owner approval records what you, the owner, confirm about a supplier agreement: dates, capacity and the private commercial terms. It is shown as <strong>${escapeHtml(OWNER_CONFIRMED_LABEL)}</strong>. Approval does not open anything for sale: each date also needs <strong>Release for sale</strong>. Supplier booking confirmations, vehicle allocation and guide assignment stay on each booking.</p>
      <p><a class="btn btn-secondary btn-small" href="/admin/approvals/terms/new">Record supplier terms version</a> <a class="btn btn-secondary btn-small" href="${LAUNCH_GATES_PATH}">Launch gates (legal, safety, technical)</a></p>
    </div>
    ${sections.join("")}
    ${approvals.map((v) => approvalCard(v, gates)).join("") || `<div class="card"><p class="muted">No owner approvals recorded yet.</p></div>`}
    <div class="card"><h2>Approval audit log (append-only)</h2>${
      auditRows
        ? `<div class="table-scroll"><table><thead><tr><th>When (UTC)</th><th>Who</th><th>Source</th><th>Action</th><th>Departure / approval</th><th>Detail</th></tr></thead><tbody>${auditRows}</tbody></table></div>`
        : `<p class="muted">No entries yet.</p>`
    }</div>`,
    actor,
  );
}

async function newApprovalPage(url: URL, env: Env, actor: string): Promise<Response> {
  const products = ownerControlledProducts(env);
  const scheduled = products.find((p) => p.product.id === url.searchParams.get("product")) ?? products[0];
  if (!scheduled) return errorPage("No owner-controlled products", "No product uses owner approval.", 404, actor);
  const terms = await listSupplierTerms(env);
  const departures = scheduled.departures.filter((d) => isOwnerControlled(d));
  const today = new Date().toISOString().slice(0, 10);
  const termOptions = terms.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.id)} — ${escapeHtml(t.summary.slice(0, 80))}</option>`).join("");
  return htmlPage(
    "New owner approval",
    `<div class="card">
      <div class="eyebrow">Owner approval · ${escapeHtml(scheduled.product.name)}</div>
      <h1>Record an owner approval</h1>
      <p class="muted">One owner step: record what the supplier agreed, as you confirm it, together with the supplier basis statement. It will be labelled <strong>${escapeHtml(OWNER_CONFIRMED_LABEL)}</strong>. No date opens for sale until you release it on the approvals page. Supplier insurance/licensing inspection, VAT/TOMS and operating licensing/liability are separate launch gates.</p>
      ${terms.length ? "" : `<div class="panel panel-danger">Record the supplier terms version first (<a href="/admin/approvals/terms/new">Record supplier terms</a>).</div>`}
      <form method="POST" action="/admin/approvals">
        <input type="hidden" name="productId" value="${escapeHtml(scheduled.product.id)}">
        <div class="form-grid">
          <label for="ownerName">Owner</label><input id="ownerName" name="ownerName" maxlength="120" required>
          <label for="approvalDate">Approval date</label><input id="approvalDate" name="approvalDate" type="date" value="${today}" required>
          <label for="supplierName">Supplier</label><input id="supplierName" name="supplierName" maxlength="120" required>
          <label for="termsId">Commercial terms</label><select id="termsId" name="termsId" required>${termOptions}</select>
          <label for="seats">Seats per departure</label><input id="seats" name="seatsPerDeparture" type="number" min="1" max="50" value="10" required>
          <label for="maxVehicles">Max vehicles</label><input id="maxVehicles" name="maxVehicles" type="number" min="1" max="20" value="1" required>
          <span>Vehicle types</span><span>${APPROVED_VEHICLE_TYPES.map(
            (t) => `<label class="small" style="margin-right:12px"><input type="checkbox" name="vehicleTypes" value="${t}"${t === "sprinter19" ? "" : " checked"}> ${escapeHtml(vehicleLabel(t))}${t === "sprinter19" ? " (never sold online)" : ""}</label>`,
          ).join("")}</span>
          <label for="licensedGuides">Licensed guides per departure</label><input id="licensedGuides" name="licensedGuides" type="number" min="0" max="20" value="1" required>
          <label for="englishGuides">English-speaking guides</label><input id="englishGuides" name="englishGuides" type="number" min="0" max="20" value="0" required>
          <label for="ownerStatement">Owner statement</label><textarea id="ownerStatement" name="ownerStatement" rows="5" maxlength="4000" required placeholder="What the supplier agreed (dates, vehicles, guides). No need to repeat rates here."></textarea>
          <span>Departures</span><span>${departures
            .map((d) => `<label class="small" style="display:block"><input type="checkbox" name="departureIds" value="${escapeHtml(d.id)}"> ${escapeHtml(d.date)} · ${escapeHtml(d.shipName)}${d.testOnly ? " (TEST)" : ""}</label>`)
            .join("")}</span>
          <span>Supplier basis</span><span class="small">${escapeHtml(SUPPLIER_BASIS_STATEMENT)}</span>
          <span></span><label class="small"><input type="checkbox" name="ownerConfirms" value="yes" required> I confirm these statements as the owner, including the supplier basis statement above. ${escapeHtml(NOT_LEGAL_CLEARANCE)}</label>
        </div>
        <div class="actions"><button class="btn btn-primary" type="submit">Record approval (does not open sales)</button><a class="btn btn-secondary" href="/admin/approvals">Cancel</a></div>
      </form>
    </div>`,
    actor,
  );
}

function newTermsPage(actor: string): Response {
  return htmlPage(
    "Supplier terms",
    `<div class="card">
      <div class="eyebrow">Owner approvals</div>
      <h1>Record a supplier terms version</h1>
      <p class="muted">Private to this admin and the database: never shown to customers or published. Terms are versioned: to change them, record a new version and a new approval.</p>
      <form method="POST" action="/admin/approvals/terms">
        <div class="form-grid">
          <label for="supplierId">Supplier id</label><input id="supplierId" name="supplierId" maxlength="80" placeholder="e.g. chania-ground-partner" required>
          <label for="termsVersion">Terms version</label><input id="termsVersion" name="termsVersion" maxlength="40" placeholder="e.g. 2027-v1" required>
          <label for="summary">Summary</label><textarea id="summary" name="summary" rows="3" maxlength="2000" required></textarea>
          <label for="ratesJson">Rates (JSON, optional)</label><textarea id="ratesJson" name="ratesJson" rows="4" class="mono" placeholder='{"transportPerDepartureEur": {"minivan6": 0}, "guidePerDepartureEur": 0}'></textarea>
          <label for="source">Source</label><select id="source" name="source"><option value="owner_statement">Owner statement</option><option value="supplier_document">Supplier document</option></select>
        </div>
        <div class="actions"><button class="btn btn-primary" type="submit">Record terms</button><a class="btn btn-secondary" href="/admin/approvals">Cancel</a></div>
      </form>
    </div>`,
    actor,
  );
}

async function launchGatesPage(url: URL, env: Env, actor: string): Promise<Response> {
  const notice = NOTICES[url.searchParams.get("notice") ?? ""];
  const states = await launchGateStates(env);
  const history = await listGateSignoffs(env);
  const today = new Date().toISOString().slice(0, 10);
  const section = (kind: "legal_safety" | "technical", heading: string, intro: string) => `<div class="card">
    <h2>${escapeHtml(heading)}</h2>
    <p class="muted">${escapeHtml(intro)}</p>
    ${states
      .filter((s) => s.gate.kind === kind)
      .map((s) => {
        const options =
          kind === "technical"
            ? `<option value="attested">Attested active</option>`
            : `<option value="cleared">Cleared (advice or documents obtained)</option><option value="owner_accepts_risk">Owner accepts the risk (not cleared)</option>`;
        const form = s.signoff
          ? `<form class="inline-form" method="POST" action="${LAUNCH_GATES_PATH}/signoffs/${encodeURIComponent(s.signoff.id)}/withdraw"><input type="text" name="reason" maxlength="300" placeholder="Reason (required)" required><label class="small"><input type="checkbox" name="confirmWithdraw" value="yes" required> Reopen this gate</label><button class="btn btn-secondary btn-small" type="submit">Withdraw sign-off</button></form>`
          : `<form method="POST" action="${LAUNCH_GATES_PATH}/${s.gate.key}/sign-off"><div class="form-grid">
              <label>Outcome</label><select name="outcome">${options}</select>
              <label>What was checked or decided</label><textarea name="summary" rows="3" maxlength="2000" required placeholder="Who advised, which documents, references"></textarea>
              <label>Owner</label><input name="signedBy" maxlength="120" required>
              <label>Date</label><input name="signoffDate" type="date" value="${today}" required>
              <span></span><label class="small"><input type="checkbox" name="ownerConfirms" value="yes" required> I record this as the owner. It is my record, not a check made by the system.</label>
            </div><div class="actions"><button class="btn btn-secondary btn-small" type="submit">Record sign-off</button></div></form>`;
        return `<div style="border-top:1px solid #ddd;padding-top:12px;margin-top:12px"><strong>${escapeHtml(s.gate.title)}</strong> — <span class="mono">${escapeHtml(s.gate.key)}</span><br>
          <span class="small">${escapeHtml(s.gate.detail)}</span><br>Status: <strong>${escapeHtml(gateStatusText(s))}</strong>${form}</div>`;
      })
      .join("")}
  </div>`;
  const rows = history
    .map(
      (r) => `<tr><td class="mono small">${escapeHtml(r.id)}</td><td class="mono small">${escapeHtml(r.gate)}</td><td class="small">${escapeHtml(outcomeLabel(r.outcome))}</td><td class="small">${escapeHtml(r.signed_by)}, ${escapeHtml(r.signoff_date)}<br>recorded ${escapeHtml(r.recorded_at)} by ${escapeHtml(r.recorded_by)}</td><td class="small">${escapeHtml(r.summary)}</td><td class="small">${
        r.status === "active" ? "ACTIVE" : `WITHDRAWN ${escapeHtml(r.withdrawn_at ?? "")} by ${escapeHtml(r.withdrawn_by ?? "")}: ${escapeHtml(r.withdraw_reason ?? "")}`
      }</td></tr>`,
    )
    .join("");
  return htmlPage(
    "Launch gates",
    `${notice ? `<div class="panel panel-ok">${escapeHtml(notice)}</div>` : ""}
    <div class="card">
      <div class="eyebrow">Chania booking admin</div>
      <h1>Launch gates</h1>
      <p class="muted">${escapeHtml(NOT_LEGAL_CLEARANCE)} The owner approval covers the commercial confirmation only. The gates below are separate owner decisions. They do not block a sale release in the database; the release preflight (<span class="mono">npm run preflight</span>) fails while a legal/safety gate is open, and warns when the owner accepted a risk instead of clearing it.</p>
      <p><a href="/admin/approvals">Back to owner approvals</a></p>
    </div>
    ${section("legal_safety", "Legal and safety diligence", "Not satisfied by the owner approval.")}
    ${section("technical", "Owner attestations of settings outside the Worker", "Used by the preflight when it cannot read the setting itself.")}
    <div class="card"><h2>Sign-off history (append-only)</h2>${
      rows
        ? `<div class="table-scroll"><table><thead><tr><th>Id</th><th>Gate</th><th>Outcome</th><th>Owner</th><th>Summary</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<p class="muted">No sign-offs yet. Every gate is open.</p>`
    }</div>`,
    actor,
  );
}

export async function handleApprovalsGet(url: URL, path: string, env: Env, actor: string): Promise<Response> {
  if (path === "/admin/approvals") return approvalsPage(url, env, actor);
  if (path === "/admin/approvals/new") return newApprovalPage(url, env, actor);
  if (path === "/admin/approvals/terms/new") return newTermsPage(actor);
  if (path === LAUNCH_GATES_PATH) return launchGatesPage(url, env, actor);
  return errorPage("Not found", "Unknown admin page.", 404, actor);
}

function done(result: ApprovalResult, notice: string, actor: string, anchor = ""): Response {
  if (!result.ok) return errorPage("Not recorded", result.message, result.status, actor);
  return redirect(`/admin/approvals?notice=${notice}${anchor}`);
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleApprovalsPost(request: Request, path: string, env: Env, actor: string): Promise<Response> {
  if (path === "/admin/approvals/terms") {
    const form = await readForm(request);
    const source = form.get("source") === "supplier_document" ? "supplier_document" : "owner_statement";
    const result = await recordSupplierTerms(
      env,
      { supplierId: form.get("supplierId") ?? "", termsVersion: form.get("termsVersion") ?? "", summary: form.get("summary") ?? "", ratesJson: form.get("ratesJson"), source },
      actor,
      "access",
    );
    return done(result, "terms", actor);
  }
  if (path === "/admin/approvals") {
    const form = await readForm(request);
    const result = await createOwnerApproval(
      env,
      {
        productId: form.get("productId") ?? "",
        supplierName: form.get("supplierName") ?? "",
        ownerName: form.get("ownerName") ?? "",
        approvalDate: form.get("approvalDate") ?? "",
        termsId: form.get("termsId") ?? "",
        seatsPerDeparture: form.get("seatsPerDeparture"),
        maxVehicles: form.get("maxVehicles"),
        vehicleTypes: form.getAll("vehicleTypes"),
        licensedGuides: form.get("licensedGuides"),
        englishGuides: form.get("englishGuides"),
        ownerStatement: form.get("ownerStatement") ?? "",
        departureIds: form.getAll("departureIds"),
        ownerConfirms: form.get("ownerConfirms") === "yes",
      },
      actor,
      "access",
    );
    return done(result, "created", actor, result.ok ? `#${encodeURIComponent(result.id)}` : "");
  }
  if (path === "/admin/approvals/release" || path === "/admin/approvals/withdraw") {
    const form = await readForm(request);
    const productId = form.get("productId") ?? "";
    const departureId = form.get("departureId") ?? "";
    if (path === "/admin/approvals/release") {
      if (form.get("confirmRelease") !== "yes") return errorPage("Confirmation required", "Tick the box to confirm you are opening this date for sale.", 400, actor);
      return done(await releaseDepartureForSale(env, productId, departureId, actor, "access", form.get("reason")), "released", actor);
    }
    return done(await withdrawDepartureFromSale(env, productId, departureId, actor, "access", form.get("reason")), "withdrawn", actor);
  }
  const inspect = path.match(/^\/admin\/approvals\/attachments\/([^/]+)\/inspect$/);
  if (inspect) {
    const form = await readForm(request);
    return done(await markAttachmentInspected(env, decodeURIComponent(inspect[1]!), form.get("note") ?? "", actor, "access"), "inspected", actor);
  }
  const signGate = path.match(/^\/admin\/approvals\/launch-gates\/([a-z_]+)\/sign-off$/);
  if (signGate) {
    const form = await readForm(request);
    const result = await recordGateSignoff(
      env,
      {
        gate: signGate[1]!,
        outcome: form.get("outcome") ?? "",
        summary: form.get("summary") ?? "",
        signedBy: form.get("signedBy") ?? "",
        signoffDate: form.get("signoffDate") ?? "",
        ownerConfirms: form.get("ownerConfirms") === "yes",
      },
      actor,
      "access",
    );
    if (!result.ok) return errorPage("Not recorded", result.message, result.status, actor);
    return redirect(`${LAUNCH_GATES_PATH}?notice=gate_signed`);
  }
  const withdrawGate = path.match(/^\/admin\/approvals\/launch-gates\/signoffs\/([^/]+)\/withdraw$/);
  if (withdrawGate) {
    const form = await readForm(request);
    if (form.get("confirmWithdraw") !== "yes") return errorPage("Confirmation required", "Tick the box to confirm the withdrawal.", 400, actor);
    const result = await withdrawGateSignoff(env, decodeURIComponent(withdrawGate[1]!), form.get("reason") ?? "", actor);
    if (!result.ok) return errorPage("Not recorded", result.message, result.status, actor);
    return redirect(`${LAUNCH_GATES_PATH}?notice=gate_withdrawn`);
  }
  const basis = path.match(/^\/admin\/approvals\/([^/]+)\/supplier-basis$/);
  if (basis) {
    const approvalId = decodeURIComponent(basis[1]!);
    const form = await readForm(request);
    const result = await confirmSupplierBasis(env, approvalId, { ownerName: form.get("ownerName") ?? "", ownerConfirms: form.get("ownerConfirms") === "yes" }, actor);
    return done(result, "basis", actor, `#${encodeURIComponent(approvalId)}`);
  }
  const action = path.match(/^\/admin\/approvals\/([^/]+)\/(revoke|attachments)$/);
  if (action) {
    const approvalId = decodeURIComponent(action[1]!);
    if (action[2] === "revoke") {
      const form = await readForm(request);
      if (form.get("confirmRevoke") !== "yes") return errorPage("Confirmation required", "Tick the box to confirm the revoke.", 400, actor);
      return done(await revokeOwnerApproval(env, approvalId, form.get("reason") ?? "", actor, "access"), "revoked", actor);
    }
    const length = Number(request.headers.get("content-length") ?? "0");
    if (length > MAX_ATTACHMENT_BYTES + 64 * 1024) return errorPage("File too large", "Attachments are limited to 20 MB.", 413, actor);
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return errorPage("Not recorded", "Choose a file to attach.", 400, actor);
    }
    const file: unknown = form.get("file");
    if (!(file instanceof File)) return errorPage("Not recorded", "Choose a file to attach.", 400, actor);
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) return errorPage("Not recorded", "The file is empty or larger than 20 MB.", 400, actor);
    const storageNote = form.get("storageNote");
    const result = await addApprovalAttachment(
      env,
      approvalId,
      { fileName: file.name, sha256: await sha256Hex(bytes), sizeBytes: bytes.byteLength, storageNote: typeof storageNote === "string" ? storageNote : "" },
      actor,
      "access",
    );
    return done(result, "attached", actor, `#${encodeURIComponent(approvalId)}`);
  }
  return errorPage("Not found", "Unknown admin action.", 404, actor);
}
