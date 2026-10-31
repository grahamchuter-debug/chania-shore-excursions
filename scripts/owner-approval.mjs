#!/usr/bin/env node
/**
 * Owner approval SQL generator for the bookings D1 database (migrations 0013 and 0014).
 *
 * Writes SQL to a file (default under config/private/sql/, which is gitignored) for
 * `wrangler d1 execute <db> --remote --file <file>`. It never connects to Cloudflare itself.
 * Every statement is idempotent and writes its owner_approval_audit row.
 *
 *   seed            --config=config/private/owner-approval-aptera-2027.json --by="<who records it>"
 *   test-approval   --departure=TEST-APT-2027-06-24-OWNER [--seats=6 --types=minivan6 --licensed=1 --with-test-risk-acceptance] --by=...
 *   release         --product=<id> --departure=<id> --by=... [--reason=...]
 *   withdraw        --product=<id> --departure=<id> --by=... [--reason=...]
 *   revoke          --approval=<id> --reason=... --by=...
 *   attach          <file> [<file>...] --approval=<id> --by=... [--inspected-by=<name who read it>]
 *   attach-folder   [--folder=config/private/supplier-correspondence] --approval=<id> --by=...
 *   risk-accept     --approval=<id> --owner="<owner name>" --date=YYYY-MM-DD --missing="<documents missing>" --statement="<why>" --by=...
 *   risk-withdraw   --acceptance=<RA-id> --reason=... --by=...
 *
 * A release needs an inspected attachment or an active owner risk acceptance for its approval (0014).
 * Supplier names and rates come only from private config; the generated SQL is private too.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const OWNER_CONFIRMED_LABEL = "Owner confirmed — supplier correspondence retained externally";
export const RISK_ACCEPTED_LABEL = "Owner accepted the risk — supplier documents not inspected";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_FOLDER = path.join(ROOT, "config/private/supplier-correspondence");

export function q(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
    return String(value);
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

function audit({ approvalId = null, productId = null, departureId = null, action, actor, detail = null, at }) {
  return `INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT ${q(approvalId)}, ${q(productId)}, ${q(departureId)}, ${q(action)}, ${q(actor)}, 'seed_sql', ${q(detail)}, ${q(at)}`;
}

function requireValue(value, name) {
  if (value === undefined || value === null || String(value).trim() === "") throw new Error(`missing ${name}`);
  return value;
}

/** Rates for the terms record, read from the private economics file (never from the public repo). */
export function ratesFromEconomics(economics) {
  const v = economics.vehicles ?? {};
  const rates = {
    currency: requireValue(economics.currency, "economics.currency"),
    transportPerDeparture: {
      minivan6: requireValue(v.minivan6?.vehicle, "economics.vehicles.minivan6.vehicle"),
      sprinter10: requireValue(v.sprinter10?.vehicle, "economics.vehicles.sprinter10.vehicle"),
      sprinter19: requireValue(v.sprinter19?.vehicle, "economics.vehicles.sprinter19.vehicle"),
    },
    licensedGuidePerDeparture: requireValue(economics.guidePerDeparture, "economics.guidePerDeparture"),
  };
  for (const n of [...Object.values(rates.transportPerDeparture), rates.licensedGuidePerDeparture]) {
    if (typeof n !== "number" || n <= 0) throw new Error("rates must be positive numbers");
  }
  return rates;
}

/** Terms + approval + covered departures, as owner-confirmed statements. Nothing is released for sale. */
export function seedSql(config, rates, { by, at }) {
  const c = config;
  for (const key of ["approvalId", "productId", "owner", "approvalDate", "ownerStatement"]) requireValue(c[key], key);
  requireValue(c.supplier?.id, "supplier.id");
  requireValue(c.supplier?.name, "supplier.name");
  requireValue(c.terms?.version, "terms.version");
  requireValue(c.terms?.summary, "terms.summary");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.approvalDate)) throw new Error("approvalDate must be YYYY-MM-DD");
  if (!Array.isArray(c.departures) || !c.departures.length) throw new Error("departures must be a non-empty list");
  const cap = c.capacity ?? {};
  const termsId = `${c.supplier.id}:${c.terms.version}`;
  const statements = [
    `-- Owner approval ${c.approvalId} (${c.productId}). PRIVATE: contains supplier rates. Generated ${at}.`,
    `-- Label: ${OWNER_CONFIRMED_LABEL}. This does NOT release any departure for sale.`,
    `${audit({ action: "terms_recorded", actor: by, detail: `${termsId} (${c.terms.source ?? "owner_statement"}, rates recorded privately)`, at })}
  WHERE NOT EXISTS (SELECT 1 FROM supplier_terms WHERE id = ${q(termsId)});`,
    `INSERT INTO supplier_terms (id, supplier_id, terms_version, summary, rates_json, source, recorded_by, recorded_at)
  SELECT ${q(termsId)}, ${q(c.supplier.id)}, ${q(c.terms.version)}, ${q(c.terms.summary)}, ${q(JSON.stringify(rates))}, ${q(c.terms.source ?? "owner_statement")}, ${q(by)}, ${q(at)}
  WHERE NOT EXISTS (SELECT 1 FROM supplier_terms WHERE id = ${q(termsId)});`,
    `${audit({
      approvalId: c.approvalId,
      productId: c.productId,
      action: "approval_created",
      actor: by,
      detail: `${c.departures.length} departures; ${cap.seatsPerDeparture} seats/departure; ${cap.maxVehicles} vehicle(s) ${(cap.vehicleTypes ?? []).join("+")}; guides L${cap.licensedGuides ?? 0}/E${cap.englishGuides ?? 0}; terms ${termsId}; owner ${c.owner}; ${c.approvalDate}`,
      at,
    })}
  WHERE NOT EXISTS (SELECT 1 FROM owner_approvals WHERE id = ${q(c.approvalId)});`,
    `INSERT INTO owner_approvals (id, product_id, supplier_id, supplier_name, owner_name, approval_date, label, terms_id,
    seats_per_departure, max_vehicles, vehicle_types_json, licensed_guides, english_guides, owner_statement, status, created_by, created_at)
  SELECT ${q(c.approvalId)}, ${q(c.productId)}, ${q(c.supplier.id)}, ${q(c.supplier.name)}, ${q(c.owner)}, ${q(c.approvalDate)}, ${q(OWNER_CONFIRMED_LABEL)}, ${q(termsId)},
    ${q(Number(cap.seatsPerDeparture))}, ${q(Number(cap.maxVehicles))}, ${q(JSON.stringify(cap.vehicleTypes ?? []))}, ${q(Number(cap.licensedGuides ?? 0))}, ${q(Number(cap.englishGuides ?? 0))},
    ${q(c.ownerStatement)}, 'active', ${q(by)}, ${q(at)}
  WHERE NOT EXISTS (SELECT 1 FROM owner_approvals WHERE id = ${q(c.approvalId)});`,
  ];
  for (const departureId of c.departures) {
    const date = String(departureId).match(/(\d{4}-\d{2}-\d{2})/)?.[1];
    if (!date) throw new Error(`departure id without a date: ${departureId}`);
    statements.push(`INSERT INTO owner_approval_departures (approval_id, product_id, departure_id, departure_date)
  SELECT ${q(c.approvalId)}, ${q(c.productId)}, ${q(departureId)}, ${q(date)}
  WHERE NOT EXISTS (SELECT 1 FROM owner_approval_departures WHERE approval_id = ${q(c.approvalId)} AND departure_id = ${q(departureId)});`);
  }
  return statements.join("\n\n") + "\n";
}

export function releaseSql({ product, departure, by, reason = null, at }) {
  const covering = `(SELECT a.id FROM owner_approvals a JOIN owner_approval_departures d ON d.approval_id = a.id
    WHERE a.status = 'active' AND d.product_id = ${q(product)} AND d.departure_id = ${q(departure)}
    ORDER BY a.approval_date DESC, a.created_at DESC LIMIT 1)`;
  const basis = `(EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = ${covering} AND inspected_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM owner_risk_acceptances WHERE approval_id = ${covering} AND status = 'active'))`;
  return `-- Release ${departure} for sale (only works under an active owner approval covering it that has an
-- inspected supplier document or an active owner risk acceptance; otherwise nothing is written).
INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT ${covering}, ${q(product)}, ${q(departure)}, 'departure_released', ${q(by)}, 'seed_sql', ${q(reason)}, ${q(at)}
  WHERE ${covering} IS NOT NULL AND ${basis}
    AND NOT EXISTS (SELECT 1 FROM departure_sale_releases WHERE product_id = ${q(product)} AND departure_id = ${q(departure)} AND status = 'released' AND approval_id = ${covering});

INSERT INTO departure_sale_releases (product_id, departure_id, status, approval_id, changed_by, changed_at, reason)
  SELECT ${q(product)}, ${q(departure)}, 'released', ${covering}, ${q(by)}, ${q(at)}, ${q(reason)}
  WHERE ${covering} IS NOT NULL AND ${basis}
  ON CONFLICT(product_id, departure_id) DO UPDATE SET status = 'released', approval_id = excluded.approval_id,
    changed_by = excluded.changed_by, changed_at = excluded.changed_at, reason = excluded.reason;
`;
}

export function withdrawSql({ product, departure, by, reason = null, at }) {
  return `-- Withdraw ${departure} from sale (existing bookings are unaffected).
INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT approval_id, product_id, departure_id, 'departure_withdrawn', ${q(by)}, 'seed_sql', ${q(reason)}, ${q(at)}
  FROM departure_sale_releases WHERE product_id = ${q(product)} AND departure_id = ${q(departure)} AND status = 'released';

UPDATE departure_sale_releases SET status = 'withdrawn', changed_by = ${q(by)}, changed_at = ${q(at)}, reason = ${q(reason)}
  WHERE product_id = ${q(product)} AND departure_id = ${q(departure)} AND status = 'released';
`;
}

export function revokeSql({ approval, reason, by, at }) {
  requireValue(reason, "--reason");
  return `-- Revoke ${approval} and withdraw every departure released under it.
INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT approval_id, product_id, departure_id, 'departure_withdrawn', ${q(by)}, 'seed_sql', 'approval revoked', ${q(at)}
  FROM departure_sale_releases WHERE approval_id = ${q(approval)} AND status = 'released';

UPDATE departure_sale_releases SET status = 'withdrawn', changed_by = ${q(by)}, changed_at = ${q(at)}, reason = ${q(`approval revoked: ${reason}`)}
  WHERE approval_id = ${q(approval)} AND status = 'released';

INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT id, product_id, NULL, 'approval_revoked', ${q(by)}, 'seed_sql', ${q(reason)}, ${q(at)}
  FROM owner_approvals WHERE id = ${q(approval)} AND status = 'active';

UPDATE owner_approvals SET status = 'revoked', revoked_by = ${q(by)}, revoked_at = ${q(at)}, revoke_reason = ${q(reason)}
  WHERE id = ${q(approval)} AND status = 'active';
`;
}

export function fileFingerprint(file) {
  const bytes = readFileSync(file);
  return { fileName: path.basename(file), sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length };
}

/** Optional attachment rows (name, size, SHA-256); the file stays where the owner keeps it. */
export function attachSql({ approval, files, by, inspectedBy = null, storageNote, at }) {
  const out = [`-- Optional attachments for ${approval}. Recording these never changes what can be sold.`];
  files.forEach((f) => {
    const id = `ATT-${createHash("sha256").update(`${approval}:${f.sha256}`).digest("hex").slice(0, 16)}`;
    const exists = `EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = ${q(approval)} AND sha256 = ${q(f.sha256)})`;
    out.push(`INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT id, product_id, NULL, 'attachment_added', ${q(by)}, 'seed_sql', ${q(`${f.fileName} sha256:${f.sha256.slice(0, 12)}…`)}, ${q(at)}
  FROM owner_approvals WHERE id = ${q(approval)} AND NOT ${exists};`);
    out.push(`INSERT INTO owner_approval_attachments (id, approval_id, file_name, sha256, size_bytes, storage_note, added_by, added_at, inspected_by, inspected_at, inspection_note)
  SELECT ${q(id)}, id, ${q(f.fileName)}, ${q(f.sha256)}, ${q(f.sizeBytes)}, ${q(storageNote)}, ${q(by)}, ${q(at)}, ${q(inspectedBy)}, ${q(inspectedBy ? at : null)}, ${q(inspectedBy ? "read by the named person when attached" : null)}
  FROM owner_approvals WHERE id = ${q(approval)} AND NOT ${exists};`);
    if (inspectedBy) {
      out.push(`INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT approval_id, (SELECT product_id FROM owner_approvals WHERE id = ${q(approval)}), NULL, 'attachment_inspected', ${q(inspectedBy)}, 'seed_sql', ${q(f.fileName)}, ${q(at)}
  FROM owner_approval_attachments WHERE approval_id = ${q(approval)} AND sha256 = ${q(f.sha256)} AND added_at = ${q(at)};`);
    }
  });
  return out.join("\n\n") + "\n";
}

/** Owner risk acceptance for one approval (labelled; never a document check). Idempotent per id. */
export function riskAcceptSql({ approval, owner, date, missing, statement, by, at, id = null, source = "seed_sql" }) {
  requireValue(approval, "--approval");
  requireValue(owner, "--owner");
  requireValue(missing, "--missing");
  requireValue(statement, "--statement");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? ""))) throw new Error("--date must be YYYY-MM-DD");
  const raId = id ?? `RA-${createHash("sha256").update(`${approval}:${owner}:${date}:${at}`).digest("hex").slice(0, 12)}`;
  return `-- Owner risk acceptance ${raId} for ${approval}: ${RISK_ACCEPTED_LABEL}.
-- It lets dates under this approval be released without an inspected supplier document. It releases nothing itself.
INSERT INTO owner_risk_acceptances (id, approval_id, product_id, risk, label, missing_items, owner_statement, accepted_by, acceptance_date, recorded_by, source, recorded_at, status)
  SELECT ${q(raId)}, id, product_id, 'supplier_documents', ${q(RISK_ACCEPTED_LABEL)}, ${q(missing)}, ${q(statement)}, ${q(owner)}, ${q(date)}, ${q(by)}, ${q(source)}, ${q(at)}, 'active'
  FROM owner_approvals WHERE id = ${q(approval)} AND status = 'active'
    AND NOT EXISTS (SELECT 1 FROM owner_risk_acceptances WHERE id = ${q(raId)});
`;
}

/** Withdraws a risk acceptance and the releases that relied only on it, like the admin action. */
export function riskWithdrawSql({ acceptance, reason, by, at }) {
  requireValue(acceptance, "--acceptance");
  requireValue(reason, "--reason");
  const approval = `(SELECT approval_id FROM owner_risk_acceptances WHERE id = ${q(acceptance)} AND status = 'active')`;
  const unsupported = `NOT EXISTS (SELECT 1 FROM owner_approval_attachments WHERE approval_id = ${approval} AND inspected_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM owner_risk_acceptances WHERE approval_id = ${approval} AND status = 'active' AND id <> ${q(acceptance)})`;
  return `-- Withdraw owner risk acceptance ${acceptance}; dates released only on its basis are withdrawn from sale.
INSERT INTO owner_approval_audit (approval_id, product_id, departure_id, action, actor, source, detail, created_at)
  SELECT approval_id, product_id, departure_id, 'departure_withdrawn', ${q(by)}, 'seed_sql', 'owner risk acceptance withdrawn', ${q(at)}
  FROM departure_sale_releases WHERE approval_id = ${approval} AND status = 'released' AND ${unsupported};

UPDATE departure_sale_releases SET status = 'withdrawn', changed_by = ${q(by)}, changed_at = ${q(at)}, reason = ${q(`risk acceptance withdrawn: ${reason}`)}
  WHERE approval_id = ${approval} AND status = 'released' AND ${unsupported};

UPDATE owner_risk_acceptances SET status = 'withdrawn', withdrawn_by = ${q(by)}, withdrawn_at = ${q(at)}, withdraw_reason = ${q(reason)}
  WHERE id = ${q(acceptance)} AND status = 'active';
`;
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) flags[m[1]] = m[2] ?? "true";
    else positional.push(arg);
  }
  return { flags, positional };
}

function writeOut(sql, flags, name) {
  const out = path.resolve(flags.out ?? path.join(ROOT, "config/private/sql", `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.sql`));
  const inRepo = out.startsWith(ROOT + path.sep);
  if (inRepo && !out.startsWith(path.join(ROOT, "config/private") + path.sep)) throw new Error("refusing to write approval SQL inside the repository outside config/private/");
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, sql, { mode: 0o600 });
  console.log(`Wrote ${out}`);
  console.log(`Review it, then run: npx wrangler d1 execute <database> --remote --file "${out}" --config <wrangler config>`);
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseArgs(rest);
  const at = flags.at ?? new Date().toISOString();
  const by = flags.by;
  if (!command || command === "help") {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 25).join("\n"));
    return;
  }
  if (!by) throw new Error("--by=<name of the person recording this> is required");
  if (command === "seed") {
    const configPath = path.resolve(requireValue(flags.config, "--config"));
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const economics = JSON.parse(readFileSync(path.resolve(ROOT, requireValue(config.ratesFrom, "ratesFrom")), "utf8"));
    writeOut(seedSql(config, ratesFromEconomics(economics), { by, at }), flags, `seed-${config.approvalId}`);
    return;
  }
  if (command === "test-approval") {
    const departure = requireValue(flags.departure, "--departure");
    if (!departure.startsWith("TEST-")) throw new Error("test-approval only accepts TEST- departures");
    const types = (flags.types ?? "minivan6").split(",");
    const config = {
      approvalId: flags.approval ?? `OA-TEST-${departure}`,
      productId: flags.product ?? "ancient-aptera-chania-old-town",
      supplier: { id: "test-supplier", name: "TEST supplier (staging gating demo)" },
      owner: "TEST (staging gating demo)",
      approvalDate: at.slice(0, 10),
      terms: { version: "test-v1", summary: "TEST terms for the staging approval/release demonstration; no real rates.", source: "owner_statement" },
      capacity: { seatsPerDeparture: Number(flags.seats ?? 6), maxVehicles: 1, vehicleTypes: types, licensedGuides: Number(flags.licensed ?? 1), englishGuides: 0 },
      ownerStatement: "TEST approval for a TEST departure on staging only.",
      departures: [departure],
    };
    let sql = seedSql(config, { test: true }, { by, at });
    if (flags["with-test-risk-acceptance"]) {
      sql += `\n${riskAcceptSql({
        approval: config.approvalId,
        owner: "TEST (staging gating demo)",
        date: at.slice(0, 10),
        missing: "TEST: no supplier documents (staging demonstration only)",
        statement: "TEST risk acceptance for a TEST departure on staging only.",
        by,
        at,
      })}`;
    }
    writeOut(sql, flags, `test-approval-${departure}`);
    return;
  }
  if (command === "release" || command === "withdraw") {
    const args = { product: requireValue(flags.product, "--product"), departure: requireValue(flags.departure, "--departure"), by, reason: flags.reason ?? null, at };
    writeOut(command === "release" ? releaseSql(args) : withdrawSql(args), flags, `${command}-${args.departure}`);
    return;
  }
  if (command === "revoke") {
    writeOut(revokeSql({ approval: requireValue(flags.approval, "--approval"), reason: flags.reason, by, at }), flags, `revoke-${flags.approval}`);
    return;
  }
  if (command === "attach" || command === "attach-folder") {
    const approval = requireValue(flags.approval, "--approval");
    let files = positional;
    if (command === "attach-folder") {
      const folder = path.resolve(flags.folder ?? DEFAULT_FOLDER);
      files = readdirSync(folder)
        .filter((f) => !f.startsWith(".") && f !== "README.txt")
        .map((f) => path.join(folder, f))
        .filter((f) => statSync(f).isFile());
    }
    if (!files.length) throw new Error("no files to attach");
    const storageNote = flags.note ?? "Kept externally by the owner (private folder / mailbox)";
    writeOut(attachSql({ approval, files: files.map(fileFingerprint), by, inspectedBy: flags["inspected-by"] ?? null, storageNote, at }), flags, `attach-${approval}`);
    return;
  }
  if (command === "risk-accept") {
    writeOut(
      riskAcceptSql({ approval: flags.approval, owner: flags.owner, date: flags.date, missing: flags.missing, statement: flags.statement, by, at }),
      flags,
      `risk-accept-${flags.approval}`,
    );
    return;
  }
  if (command === "risk-withdraw") {
    writeOut(riskWithdrawSql({ acceptance: flags.acceptance, reason: flags.reason, by, at }), flags, `risk-withdraw-${flags.acceptance}`);
    return;
  }
  throw new Error(`unknown command ${command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`owner-approval: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
