#!/usr/bin/env node
/**
 * Read-only preflight for the Chania bookings Worker. Run by the owner before each release-day step; it
 * changes nothing (Wrangler reads, SELECT-only D1 queries, unauthenticated HTTP probes) and never prints a
 * secret value: secrets are checked by name only, the Stripe key only by its mode prefix.
 *
 *   node scripts/production-preflight.mjs --stage=dark          # dark setup: payments off, every date closed ("pre-live" is an alias)
 *   node scripts/production-preflight.mjs --stage=pre-payments  # after the Stripe live keys (owner step 1), before payment activation (step 2)
 *   node scripts/production-preflight.mjs --stage=pre-release   # after payment activation, before each public date release (step 3)
 *   node scripts/production-preflight.mjs --stage=pre-release --expect-released=APT-2027-05-06
 *   node scripts/production-preflight.mjs --stage=staging --config=workers/bookings/wrangler.jsonc \
 *     --base-url=https://chania-bookings-staging.dark-violet-8d91.workers.dev --db=chania-bookings-staging
 *
 * Options: --json=<file> writes the collected facts and results (no secret values).
 * Optional env STRIPE_PREFLIGHT_KEY: a separate restricted key with only "Webhook Endpoints: Read", used to
 * compare the live webhook endpoint and its events; without it that check is reported as MANUAL.
 * Optional env CF_WAF_READ_TOKEN (API token with only "Zone WAF: Read" on chaniashoreexcursions.com) plus
 * --zone-id=<id> or CF_ZONE_ID: reads the zone's rate-limiting rules to confirm the checkout rule; without it the
 * owner's `waf_rate_limit` attestation (launch gate sign-off in D1) is used instead.
 * Legal and safety launch gates (supplier due diligence, VAT/TOMS, operating licensing/liability) are read from
 * D1 launch_gate_signoffs. Owner commercial approval is not legal clearance: an open gate FAILs from
 * pre-payments on; "owner accepts the risk" is reported as WARN, never as PASS.
 * Exit code 1 when any check FAILs.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DIR = path.join(ROOT, "workers/bookings");

export const PRODUCT_ID = "ancient-aptera-chania-old-town";
export const APPROVAL_ID = "OA-APTERA-2027-V1";
export const PRODUCTION_HOST = "bookings.chaniashoreexcursions.com";
export const SITE_ORIGINS = ["https://chaniashoreexcursions.com", "https://www.chaniashoreexcursions.com"];
export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "payment_intent.payment_failed",
  "charge.refunded",
  "refund.updated",
];
export const BASE_SECRETS = ["RATE_LIMIT_SALT", "PASSENGER_DATA_ENCRYPTION_KEY", "SUPPLIER_COSTS_JSON", "OPERATOR_TOKEN"];
export const STRIPE_SECRETS = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];
export const REQUIRED_SECRETS = [...STRIPE_SECRETS, ...BASE_SECRETS];
export const STAGES = ["dark", "pre-payments", "pre-release", "staging"];
export const STAGE_ALIASES = { "pre-live": "dark" };
export const LEGAL_GATES = [
  ["supplier_due_diligence", "Supplier insurance and licensing inspected"],
  ["vat_toms", "VAT / TOMS and Greek VAT position"],
  ["operating_licensing_liability", "Wow A Tour operating licensing and liability"],
];
export const CHECKOUT_RULE_HOST = PRODUCTION_HOST;
export const HOLD_GRACE_MINUTES = 5;

export function normaliseStage(stage) {
  return STAGE_ALIASES[stage] ?? stage;
}

/** JSONC → object (comments outside strings removed; trailing commas tolerated). */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") {
        out += next ?? "";
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** One readable line from a failed command (ANSI colours and command echo removed). */
export function errorLine(err) {
  try {
    const j = JSON.parse(String(err?.stdout ?? "").slice(String(err?.stdout ?? "").search(/[[{]/)));
    if (j?.error?.text) return `${j.error.text}${j.error.notes?.[0]?.text ? ` ${j.error.notes[0].text}` : ""}`.slice(0, 200);
  } catch {
    /* not JSON */
  }
  const raw = `${err?.stderr ?? ""}\n${err?.stdout ?? ""}\n${err instanceof Error ? err.message : String(err)}`.replace(/\u001b\[[0-9;]*m/g, "");
  const line = raw.split("\n").map((l) => l.trim()).find((l) => /ERROR|not found|failed|Error:/i.test(l) && !l.startsWith("Command failed"));
  return (line ?? raw.trim().split("\n")[0] ?? "failed").replace(/^✘\s*\[ERROR\]\s*/, "").slice(0, 200);
}

function jsonFrom(output) {
  const start = output.search(/[[{]/);
  if (start < 0) throw new Error("no JSON in output");
  return JSON.parse(output.slice(start));
}

function wrangler(args, config) {
  return execFileSync("npx", ["wrangler", ...args, "-c", config], { cwd: WORKER_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
}

export function selectOnly(sql) {
  for (const statement of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
    if (!/^SELECT\s/i.test(statement)) throw new Error(`preflight runs SELECT statements only: ${statement.slice(0, 40)}`);
  }
  return sql;
}

function d1Queries(has0015) {
  return selectOnly(
    [
      `SELECT a.id, a.status, a.owner_name, a.approval_date, a.label, (SELECT COUNT(*) FROM owner_approval_departures d WHERE d.approval_id = a.id) AS dates,
         (SELECT COUNT(*) FROM owner_approval_attachments t WHERE t.approval_id = a.id AND t.inspected_at IS NOT NULL) AS inspected,
         ${has0015 ? "CASE WHEN a.supplier_basis IS NOT NULL THEN 1 ELSE 0 END" : "0"} AS basis_statement,
         ${has0015 ? "a.supplier_basis_source" : "NULL"} AS basis_source
         FROM owner_approvals a ORDER BY a.created_at`,
      `SELECT product_id, departure_id, approval_id, changed_by, changed_at FROM departure_sale_releases WHERE status = 'released' ORDER BY departure_id`,
      `SELECT (SELECT COUNT(*) FROM bookings) AS bookings, (SELECT COUNT(*) FROM seat_holds WHERE status = 'held') AS held,
         (SELECT COUNT(*) FROM operator_audit_log WHERE action_type = 'email_test' AND result = 'sent') AS email_tests_sent`,
      has0015
        ? `SELECT id, gate, outcome, signed_by, signoff_date, summary, recorded_at FROM launch_gate_signoffs WHERE status = 'active' ORDER BY recorded_at, id`
        : `SELECT NULL AS gate WHERE 0`,
    ].join("; "),
  );
}

/** Latest active sign-off per gate. */
export function latestSignoffs(rows = []) {
  const out = {};
  for (const r of rows) if (r?.gate) out[r.gate] = r;
  return out;
}

/** Pure: does the zone's rate-limiting entrypoint hold an enabled checkout rule as in runbook §6.2? */
export function evaluateWafRules(rules = []) {
  const touchesForbidden = rules.filter((r) => r.enabled !== false && /\/api\/stripe\/webhook|\/health|\/admin/.test(String(r.expression ?? "")));
  const matching = rules.filter((r) => {
    const e = String(r.expression ?? "");
    const rl = r.ratelimit ?? {};
    const rate = Number(rl.requests_per_period) / Math.max(Number(rl.period) || 0, 1);
    return (
      r.enabled !== false &&
      r.action === "block" &&
      e.includes(`"${CHECKOUT_RULE_HOST}"`) &&
      e.includes('"POST"') &&
      e.includes('"/api/bookings/checkout"') &&
      Number(rl.period) > 0 &&
      rate <= 0.5 + 1e-9 &&
      (rl.characteristics ?? []).includes("ip.src")
    );
  });
  return { ok: matching.length > 0 && touchesForbidden.length === 0, matching: matching.map((r) => r.description ?? r.id), forbidden: touchesForbidden.map((r) => r.description ?? r.id) };
}

async function probe(url, init = {}) {
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000), ...init });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, location: res.headers.get("location"), acao: res.headers.get("access-control-allow-origin"), json, snippet: text.slice(0, 160) };
  } catch (err) {
    return { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }
}

async function collect({ config, baseUrl, db, stripeKey, wafToken, zoneId }) {
  const facts = { collectedAt: new Date().toISOString(), configPath: path.relative(ROOT, config), baseUrl, db };
  facts.localMigrations = readdirSync(path.join(WORKER_DIR, "migrations")).filter((f) => f.endsWith(".sql")).sort();
  try {
    facts.config = parseJsonc(readFileSync(config, "utf8"));
  } catch (err) {
    facts.config = { error: String(err) };
  }
  try {
    facts.secrets = jsonFrom(wrangler(["secret", "list", "--format", "json"], config)).map((s) => s.name).sort();
  } catch (err) {
    facts.secrets = { error: errorLine(err) };
  }
  try {
    const status = jsonFrom(wrangler(["deployments", "status", "--json"], config));
    const versionId = status.versions?.[0]?.version_id;
    const version = jsonFrom(wrangler(["versions", "view", versionId, "--json"], config));
    const bindings = version.resources?.bindings ?? [];
    facts.deployed = {
      versionId,
      deploymentId: status.id,
      createdOn: status.created_on,
      vars: Object.fromEntries(bindings.filter((b) => b.type === "plain_text").map((b) => [b.name, String(b.text)])),
      bindings: bindings.filter((b) => b.type !== "plain_text" && b.type !== "secret_text").map((b) => `${b.type}:${b.name}`).sort(),
    };
  } catch (err) {
    facts.deployed = { error: errorLine(err) };
  }
  try {
    const sql = selectOnly(`SELECT name FROM d1_migrations ORDER BY id`);
    const migrations = (jsonFrom(wrangler(["d1", "execute", db, "--remote", "--json", "--command", sql], config))[0]?.results ?? []).map((r) => r.name);
    const has0015 = migrations.some((m) => m.startsWith("0015_"));
    const results = jsonFrom(wrangler(["d1", "execute", db, "--remote", "--json", "--command", d1Queries(has0015)], config));
    facts.d1 = {
      migrations,
      approvals: results[0]?.results ?? [],
      released: results[1]?.results ?? [],
      counts: results[2]?.results?.[0] ?? {},
      gateSignoffs: has0015 ? results[3]?.results ?? [] : null,
    };
  } catch (err) {
    facts.d1 = { error: errorLine(err) };
  }
  const http = {};
  http.health = await probe(`${baseUrl}/health`);
  http.availability = await probe(`${baseUrl}/api/bookings/availability?productId=${PRODUCT_ID}`);
  http.corsEvil = await probe(`${baseUrl}/api/bookings/availability?productId=${PRODUCT_ID}`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
  http.corsSite = {};
  for (const origin of SITE_ORIGINS) {
    http.corsSite[origin] = await probe(`${baseUrl}/api/bookings/availability?productId=${PRODUCT_ID}`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } });
  }
  http.admin = await probe(`${baseUrl}/admin`);
  http.adminApprovals = await probe(`${baseUrl}/admin/approvals`);
  http.webhookUnsigned = await probe(`${baseUrl}/api/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  http.webhookUnsigned.code = http.webhookUnsigned.json?.code;
  for (const p of [http.health, http.availability, http.corsEvil, ...Object.values(http.corsSite), http.admin, http.adminApprovals, http.webhookUnsigned]) {
    if (p !== http.health && p !== http.availability) delete p.json;
  }
  facts.http = http;
  if (stripeKey) {
    facts.stripe = { keyMode: /^(rk|sk)_live_/.test(stripeKey) ? "live" : /^(rk|sk)_test_/.test(stripeKey) ? "test" : "unknown" };
    try {
      const res = await fetch("https://api.stripe.com/v1/webhook_endpoints?limit=100", { headers: { authorization: `Bearer ${stripeKey}` }, signal: AbortSignal.timeout(15_000) });
      const body = await res.json();
      if (!res.ok) facts.stripe.error = `${res.status} ${body?.error?.type ?? ""} ${body?.error?.code ?? ""}`.trim();
      else facts.stripe.endpoints = (body.data ?? []).map((e) => ({ id: e.id, url: e.url, status: e.status, enabled_events: e.enabled_events, api_version: e.api_version }));
    } catch (err) {
      facts.stripe.error = String(err).slice(0, 200);
    }
  } else facts.stripe = { skipped: true };
  if (wafToken && zoneId) {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/rulesets/phases/http_ratelimit/entrypoint`, {
        headers: { authorization: `Bearer ${wafToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 404) facts.waf = { rules: [] };
      else if (!res.ok || body.success === false) facts.waf = { error: `${res.status} ${(body.errors ?? []).map((e) => e.message).join("; ")}`.trim().slice(0, 200) };
      else
        facts.waf = {
          rules: (body.result?.rules ?? []).map((r) => ({ id: r.id, description: r.description, expression: r.expression, action: r.action, enabled: r.enabled, ratelimit: r.ratelimit })),
        };
    } catch (err) {
      facts.waf = { error: String(err).slice(0, 200) };
    }
  } else facts.waf = { skipped: true };
  return facts;
}

/**
 * Pure: turns collected facts into PASS/FAIL/WARN/MANUAL/INFO results for one stage.
 *   dark          Worker and D1 exist, payments off, every date closed. Owner steps still open are WARN.
 *   pre-payments  Stripe live keys set (owner step 1), Worker still off. Everything payment activation (step 2)
 *                 depends on must PASS: Turnstile enforce, WAF rule, production email, legal/safety gates.
 *   pre-release   Payments active (step 2). Run before and after each public date release (step 3).
 */
export function evaluate(stageName, facts, { expectReleased = [] } = {}) {
  const stage = normaliseStage(stageName);
  const results = [];
  const add = (id, status, detail) => results.push({ id, status, detail });
  const check = (id, ok, detail, failStatus = "FAIL") => add(id, ok ? "PASS" : failStatus, detail);
  const production = stage !== "staging";
  const strict = stage === "pre-payments" || stage === "pre-release";
  const ownerStep = strict ? "FAIL" : "WARN";
  const cfg = facts.config ?? {};
  const vars = facts.deployed?.vars ?? null;
  const v = (name) => (vars ? vars[name] : undefined);
  const secrets = Array.isArray(facts.secrets) ? facts.secrets : null;

  // Worker configuration (file) -------------------------------------------------------------------------
  if (cfg.error) add("config.parse", "FAIL", cfg.error);
  else if (production) {
    check("config.name", cfg.name === "chania-bookings", `name=${cfg.name}`);
    check("config.no_workers_dev", cfg.workers_dev === false && cfg.preview_urls === false, `workers_dev=${cfg.workers_dev} preview_urls=${cfg.preview_urls}`);
    check("config.custom_domain", (cfg.routes ?? []).some((r) => r.pattern === PRODUCTION_HOST && r.custom_domain === true), `routes=${JSON.stringify(cfg.routes ?? [])}`);
    const d1 = (cfg.d1_databases ?? []).find((d) => d.binding === "DB");
    check("config.d1_id", Boolean(d1?.database_id) && !/^0{8}-/.test(d1.database_id), d1 ? `database ${d1.database_name}` : "no DB binding");
    check("config.access_vars", !/REPLACE/i.test(`${cfg.vars?.ACCESS_TEAM_DOMAIN}${cfg.vars?.ACCESS_AUD}`), "ACCESS_TEAM_DOMAIN / ACCESS_AUD set (not placeholders)");
    check("config.observability", cfg.observability?.enabled === true, "Workers observability enabled");
    check("config.cron", (cfg.triggers?.crons ?? []).length > 0, `crons=${JSON.stringify(cfg.triggers?.crons ?? [])}`);
    check("config.ratelimits", (cfg.ratelimits ?? []).length === 3, `${(cfg.ratelimits ?? []).length} rate-limit bindings`);
    const senders = (cfg.send_email ?? []).flatMap((e) => e.allowed_sender_addresses ?? []);
    check("config.email_sender", senders.length === 1 && senders[0] === "bookings@chaniashoreexcursions.com", `senders=${senders.join(",")}`);
  } else {
    check("config.name", cfg.name === "chania-bookings-staging", `name=${cfg.name}`);
  }

  // Deployed version and its variables --------------------------------------------------------------------
  if (!facts.deployed || facts.deployed.error) add("deployed.version", "FAIL", facts.deployed?.error ?? "no deployment found");
  else {
    add("deployed.version", "PASS", `${facts.deployed.versionId} (deployed ${facts.deployed.createdOn})`);
    const want = {
      dark: { PAYMENTS_MODE: ["off"], BOOKINGS_ENABLED: ["false"] },
      "pre-payments": { PAYMENTS_MODE: ["off"], BOOKINGS_ENABLED: ["false"], EMAIL_DELIVERY: ["cloudflare"], EMAIL_SENDING_ENABLED: ["true"], TURNSTILE_MODE: ["enforce"] },
      "pre-release": { PAYMENTS_MODE: ["live"], BOOKINGS_ENABLED: ["true"], EMAIL_DELIVERY: ["cloudflare"], EMAIL_SENDING_ENABLED: ["true"], TURNSTILE_MODE: ["enforce"] },
      staging: { PAYMENTS_MODE: ["test"], STAGING_TEST_DEPARTURES: ["enabled"] },
    }[stage];
    for (const [name, allowed] of Object.entries(want)) check(`vars.${name}`, allowed.includes(v(name)), `${name}=${v(name) ?? "(unset)"} (expected ${allowed.join(" or ")})`);
    check("vars.HOLD_GRACE_MINUTES", String(v("HOLD_GRACE_MINUTES") ?? HOLD_GRACE_MINUTES) === String(HOLD_GRACE_MINUTES), `HOLD_GRACE_MINUTES=${v("HOLD_GRACE_MINUTES") ?? "(default 5)"} (31-minute session + 5 = 36-minute hold)`);
    if (production) {
      check("vars.STAGING_TEST_DEPARTURES", v("STAGING_TEST_DEPARTURES") === "disabled", `STAGING_TEST_DEPARTURES=${v("STAGING_TEST_DEPARTURES")}`);
      check("vars.STAGING_ALLOW_UNAPPROVED_PRICE", v("STAGING_ALLOW_UNAPPROVED_PRICE") !== "true", `STAGING_ALLOW_UNAPPROVED_PRICE=${v("STAGING_ALLOW_UNAPPROVED_PRICE")}`);
      check("vars.ABUSE_PROTECTION", v("ABUSE_PROTECTION") === "enforce", `ABUSE_PROTECTION=${v("ABUSE_PROTECTION")}`);
      const cors = (v("CORS_ALLOWED_ORIGINS") ?? "").split(",").map((x) => x.trim()).filter(Boolean).sort();
      check("vars.CORS_ALLOWED_ORIGINS", JSON.stringify(cors) === JSON.stringify([...SITE_ORIGINS].sort()), `CORS_ALLOWED_ORIGINS=${cors.join(",")}`);
      check("vars.TURNSTILE_EXPECTED_HOSTNAMES", v("TURNSTILE_EXPECTED_HOSTNAMES") === "chaniashoreexcursions.com,www.chaniashoreexcursions.com", `TURNSTILE_EXPECTED_HOSTNAMES=${v("TURNSTILE_EXPECTED_HOSTNAMES")}`);
      check("vars.ACCESS", !/REPLACE/i.test(`${v("ACCESS_TEAM_DOMAIN")}${v("ACCESS_AUD")}`) && Boolean(v("ADMIN_ALLOWED_EMAILS")), "Access team domain, AUD and admin allowlist deployed");
      if (stage === "dark") {
        const email = `${v("EMAIL_DELIVERY")}/${v("EMAIL_SENDING_ENABLED")}`;
        add("vars.EMAIL", ["sink/false", "cloudflare/true"].includes(email) ? "PASS" : "WARN", `EMAIL_DELIVERY/EMAIL_SENDING_ENABLED=${email} (cloudflare/true is needed for the production email test)`);
        add("vars.TURNSTILE_MODE", v("TURNSTILE_MODE") === "enforce" ? "PASS" : "WARN", `TURNSTILE_MODE=${v("TURNSTILE_MODE")} (must be enforce before payment activation)`);
      }
      if (v("TURNSTILE_MODE") === "enforce" || strict) check("secrets.TURNSTILE_SECRET_KEY", Boolean(secrets?.includes("TURNSTILE_SECRET_KEY")), "TURNSTILE_SECRET_KEY set (enforce mode)");
    }
  }

  // Secrets by name --------------------------------------------------------------------------------------
  if (!secrets) add("secrets.list", "FAIL", facts.secrets?.error ?? "secret list unavailable");
  else if (production) {
    const missingBase = BASE_SECRETS.filter((x) => !secrets.includes(x));
    check("secrets.required", missingBase.length === 0, missingBase.length ? `missing: ${missingBase.join(", ")}` : `present: ${BASE_SECRETS.join(", ")}`);
    const missingStripe = STRIPE_SECRETS.filter((x) => !secrets.includes(x));
    if (stage === "dark") add("secrets.stripe", "INFO", missingStripe.length ? `not set yet: ${missingStripe.join(", ")} (owner step 1, Stripe live keys)` : `present: ${STRIPE_SECRETS.join(", ")} (owner step 1 done)`);
    else check("secrets.stripe", missingStripe.length === 0, missingStripe.length ? `missing: ${missingStripe.join(", ")} (owner step 1)` : `present: ${STRIPE_SECRETS.join(", ")}`);
    check("secrets.no_test_token", !secrets.includes("OPERATOR_TEST_TOKEN"), "OPERATOR_TEST_TOKEN absent (staging only)");
    if (stage === "pre-release") check("secrets.LIVE_PAYMENTS_UNLOCK", secrets.includes("LIVE_PAYMENTS_UNLOCK"), "LIVE_PAYMENTS_UNLOCK set");
    else add("secrets.LIVE_PAYMENTS_UNLOCK", secrets.includes("LIVE_PAYMENTS_UNLOCK") ? "WARN" : "PASS", secrets.includes("LIVE_PAYMENTS_UNLOCK") ? "LIVE_PAYMENTS_UNLOCK already set: it belongs to owner step 2 (payment activation)" : "LIVE_PAYMENTS_UNLOCK absent (set only at owner step 2)");
  } else add("secrets.list", "PASS", `${secrets.length} secret names`);

  // Database ---------------------------------------------------------------------------------------------
  const d1ok = facts.d1 && !facts.d1.error;
  const signoffs = d1ok && Array.isArray(facts.d1.gateSignoffs) ? latestSignoffs(facts.d1.gateSignoffs) : null;
  if (!d1ok) add("d1.read", "FAIL", facts.d1?.error ?? "D1 unavailable");
  else {
    const local = (facts.localMigrations ?? []).map((f) => f.replace(/\.sql$/, ""));
    const applied = facts.d1.migrations.map((m) => m.replace(/\.sql$/, ""));
    const pending = local.filter((m) => !applied.includes(m));
    check("d1.migrations", pending.length === 0, pending.length ? `pending: ${pending.join(", ")}` : `${applied.length} applied, none pending`);
    const approval = facts.d1.approvals.find((a) => a.id === APPROVAL_ID);
    check("d1.approval", approval?.status === "active" && Number(approval?.dates) === 16, approval ? `${APPROVAL_ID} ${approval.status}, ${approval.dates} dates, ${approval.owner_name}, ${approval.approval_date}` : `${APPROVAL_ID} not recorded`);
    if (approval) {
      const basis = Number(approval.basis_statement) > 0 ? `owner supplier basis statement on the approval (${approval.basis_source})` : Number(approval.inspected) > 0 ? "inspected supplier document" : "missing";
      add("d1.supplier_basis", basis !== "missing" ? "PASS" : ownerStep, `commercial supplier basis: ${basis}${basis === "missing" ? " (no date can be released until the statement is confirmed)" : ""}`);
      add("d1.documents_inspected", "INFO", `${Number(approval.inspected)} supplier document(s) recorded as inspected${Number(approval.inspected) ? "" : " (none: supplier insurance/licensing not inspected in this system)"}`);
    }
    const released = facts.d1.released.filter((r) => (stage === "staging" ? !String(r.departure_id).startsWith("TEST-") : true)).map((r) => r.departure_id).sort();
    const expected = [...expectReleased].sort();
    check(
      "d1.releases",
      JSON.stringify(released) === JSON.stringify(expected),
      `${stage === "staging" ? "real dates " : ""}released: ${released.join(", ") || "none"} (expected: ${expected.join(", ") || "none"})`,
    );
  }

  // Launch gates: owner commercial approval is not legal clearance ------------------------------------------
  for (const [key, title] of LEGAL_GATES) {
    const id = `gate.${key}`;
    if (!production) {
      add(id, "INFO", `${title}: production launch gate, recorded in the production D1 (not satisfied by the owner approval)`);
      continue;
    }
    if (!signoffs) {
      add(id, d1ok ? "FAIL" : ownerStep, `${title}: launch gate sign-offs unreadable (migration 0015 missing?)`);
      continue;
    }
    const s = signoffs[key];
    if (!s) add(id, ownerStep, `${title}: OPEN. Not satisfied by the owner approval; record the owner sign-off in /admin/approvals/launch-gates`);
    else if (s.outcome === "cleared") add(id, "PASS", `${title}: cleared by ${s.signed_by}, ${s.signoff_date}: ${String(s.summary).slice(0, 120)}`);
    else add(id, "WARN", `${title}: owner accepts the risk (${s.signed_by}, ${s.signoff_date}); NOT legal clearance`);
  }

  // Abuse protection before any public checkout: WAF rule and Turnstile -----------------------------------
  if (production) {
    const waf = facts.waf ?? { skipped: true };
    const attested = signoffs?.waf_rate_limit;
    if (!waf.skipped && !waf.error) {
      const r = evaluateWafRules(waf.rules);
      add("waf.checkout_rule", r.ok ? "PASS" : "FAIL", r.ok ? `read from the zone: ${r.matching.join(", ")}` : `zone rules: matching=${r.matching.join(", ") || "none"}${r.forbidden.length ? `; rules touching webhook/health/admin: ${r.forbidden.join(", ")}` : ""} (expected runbook §6.2)`);
    } else if (attested) {
      add("waf.checkout_rule", "PASS", `owner attestation ${attested.id} (${attested.signed_by}, ${attested.signoff_date}); not read by the preflight${waf.error ? ` (API: ${waf.error})` : ""}`);
    } else {
      add("waf.checkout_rule", ownerStep, `not confirmed${waf.error ? ` (API: ${waf.error})` : ""}: set CF_WAF_READ_TOKEN + --zone-id, or record the owner attestation "waf_rate_limit" (runbook §6.2)`);
    }
  }

  // Production email -------------------------------------------------------------------------------------
  if (production) {
    const att = signoffs?.production_email_received;
    const sent = Number(facts.d1?.counts?.email_tests_sent ?? 0);
    add("email.production_received", att ? "PASS" : ownerStep, att ? `owner attestation ${att.id}: ${String(att.summary).slice(0, 100)} (${att.signoff_date}); ${sent} test(s) sent` : `OPEN: ${sent} production test(s) sent; receipt not attested (runbook §5.3)`);
  }

  // HTTP -------------------------------------------------------------------------------------------------
  const h = facts.http ?? {};
  const health = h.health?.json;
  if (!health) add("http.health", "FAIL", h.health?.error ?? `status ${h.health?.status}`);
  else {
    check("http.health", health.ok === true && health.service === "chania-bookings", `mode=${health.mode} runtime=${health.runtime} email=${health.emailDelivery} turnstile=${health.turnstile} rateLimitBindings=${health.rateLimitBindings}`);
    if (health.holdGraceMinutes !== undefined) check("http.health.hold_grace", Number(health.holdGraceMinutes) === HOLD_GRACE_MINUTES, `holdGraceMinutes=${health.holdGraceMinutes}`);
    if (production) {
      check("http.health.runtime", health.runtime === (stage === "pre-release" ? "live" : "off"), `runtime=${health.runtime} (expected ${stage === "pre-release" ? "live" : "off"})`);
      check("http.health.no_test_departures", health.testDepartures === false, `testDepartures=${health.testDepartures}`);
      check("http.health.rate_limits", health.rateLimitBindings === 3, `rateLimitBindings=${health.rateLimitBindings}`);
      add("http.health.turnstile", health.turnstile === "enforce" ? "PASS" : ownerStep, `turnstile=${health.turnstile} (enforce required before payment activation)`);
      if (stage === "dark") add("http.health.live_key", "INFO", `liveKeyPresent=${health.liveKeyPresent} liveKeyRejected=${health.liveKeyRejected} (a live key is refused while payments are off)`);
      if (stage === "pre-payments") check("http.health.live_key", health.liveKeyPresent === true && health.liveKeyRejected === true, `liveKeyPresent=${health.liveKeyPresent} liveKeyRejected=${health.liveKeyRejected} (live key set, refused until activation)`);
      if (stage === "pre-release") check("http.health.live_key", health.liveKeyPresent === true && health.liveKeyRejected === false, `liveKeyPresent=${health.liveKeyPresent} liveKeyRejected=${health.liveKeyRejected}`);
    }
  }
  const departures = h.availability?.json?.departures;
  if (!Array.isArray(departures)) add("http.availability", "FAIL", h.availability?.error ?? `status ${h.availability?.status}`);
  else {
    const open = departures.filter((d) => !String(d.id).startsWith("TEST-") && d.status === "available").map((d) => d.id).sort();
    check("http.availability", JSON.stringify(open) === JSON.stringify([...expectReleased].sort()), `bookable real dates: ${open.join(", ") || "none"}`);
  }
  if (production) {
    check("http.cors.unknown_origin", Boolean(h.corsEvil) && !h.corsEvil.error && h.corsEvil.acao !== "https://evil.example" && h.corsEvil.acao !== "*", `unknown origin → allow-origin ${h.corsEvil?.acao ?? "(none)"}`);
    for (const origin of SITE_ORIGINS) check(`http.cors.${new URL(origin).hostname}`, h.corsSite?.[origin]?.acao === origin, `${origin} → allow-origin ${h.corsSite?.[origin]?.acao ?? "(none)"}`);
    for (const [key, probeResult] of [["http.access./admin", h.admin], ["http.access./admin/approvals", h.adminApprovals]]) {
      const viaAccess = probeResult && [302, 303].includes(probeResult.status) && /cloudflareaccess\.com/.test(probeResult.location ?? "");
      add(key, viaAccess ? "PASS" : "FAIL", viaAccess ? "redirects to Cloudflare Access sign-in" : `status ${probeResult?.status ?? probeResult?.error} (expected a redirect to <team>.cloudflareaccess.com; the Worker alone refuses, but the Access application is not in front)`);
    }
  } else {
    add("http.access./admin", h.admin?.status === 503 || h.admin?.status === 403 ? "PASS" : "FAIL", `status ${h.admin?.status} (staging has no Access application; the Worker must refuse)`);
  }
  const webhookSecretAbsent = secrets != null && !secrets.includes("STRIPE_WEBHOOK_SECRET");
  if (stage === "dark" && webhookSecretAbsent && h.webhookUnsigned?.status === 503 && h.webhookUnsigned?.code === "WEBHOOK_SECRET") {
    add("http.webhook_unsigned", "PASS", "unsigned webhook → 503 WEBHOOK_SECRET (refused before reading the body; signing secret not set until owner step 1, then 400 is required)");
  } else {
    check("http.webhook_unsigned", h.webhookUnsigned?.status === 400, `unsigned webhook → ${h.webhookUnsigned?.status ?? h.webhookUnsigned?.error}${h.webhookUnsigned?.code ? ` ${h.webhookUnsigned.code}` : ""} (expected 400)`);
  }

  // Stripe webhook endpoint ------------------------------------------------------------------------------
  if (production) {
    const st = facts.stripe ?? { skipped: true };
    if (st.skipped) add("stripe.webhook", "MANUAL", "Set STRIPE_PREFLIGHT_KEY (restricted, Webhook Endpoints: Read) or check Dashboard → Developers → Webhooks");
    else if (st.error) add("stripe.webhook", "FAIL", `Stripe API: ${st.error}`);
    else {
      const url = `https://${PRODUCTION_HOST}/api/stripe/webhook`;
      const endpoints = (st.endpoints ?? []).filter((e) => e.url === url);
      const e = endpoints[0];
      const events = [...(e?.enabled_events ?? [])].sort();
      const exact = JSON.stringify(events) === JSON.stringify([...WEBHOOK_EVENTS].sort());
      check("stripe.webhook", endpoints.length === 1 && e.status === "enabled" && exact, e ? `${e.id} ${e.status}; events ${exact ? "exactly the 7 required" : events.join(",")}` : `no endpoint for ${url}`);
      if (st.keyMode !== "live") add("stripe.key_mode", "WARN", `preflight key is ${st.keyMode} mode: it inspected that mode's endpoints, not live`);
    }
  }
  return results;
}

function parseArgs(argv) {
  const flags = {};
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) flags[m[1]] = m[2] ?? "true";
  }
  return flags;
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const stage = normaliseStage(flags.stage ?? "dark");
  if (!STAGES.includes(stage)) throw new Error(`--stage must be one of ${STAGES.join(", ")} (alias: pre-live = dark)`);
  const config = path.resolve(ROOT, flags.config ?? "workers/bookings/wrangler.production.jsonc");
  const baseUrl = (flags["base-url"] ?? `https://${PRODUCTION_HOST}`).replace(/\/+$/, "");
  const db = flags.db ?? "chania-bookings";
  const expectReleased = (flags["expect-released"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const facts = await collect({
    config,
    baseUrl,
    db,
    stripeKey: process.env.STRIPE_PREFLIGHT_KEY?.trim() || null,
    wafToken: process.env.CF_WAF_READ_TOKEN?.trim() || null,
    zoneId: (flags["zone-id"] ?? process.env.CF_ZONE_ID ?? "").trim() || null,
  });
  const results = evaluate(stage, facts, { expectReleased });
  const width = Math.max(...results.map((r) => r.id.length));
  console.log(`Chania bookings preflight — stage ${stage} — ${baseUrl} — ${facts.collectedAt}`);
  for (const r of results) console.log(`${r.status.padEnd(6)} ${r.id.padEnd(width)}  ${r.detail}`);
  const counts = results.reduce((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {});
  console.log(`\n${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(" · ")}`);
  if (flags.json) writeFileSync(path.resolve(flags.json), JSON.stringify({ stage, facts, results }, null, 2), { mode: 0o600 });
  process.exitCode = results.some((r) => r.status === "FAIL") ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`preflight: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
