#!/usr/bin/env node
/**
 * Read-only preflight for the Chania bookings Worker. Run by the owner before each release-day step; it
 * changes nothing (Wrangler reads, SELECT-only D1 queries, unauthenticated HTTP probes) and never prints a
 * secret value: secrets are checked by name only, the Stripe key only by its mode prefix.
 *
 *   node scripts/production-preflight.mjs --stage=pre-live      # Worker deployed, payments off, bookings closed
 *   node scripts/production-preflight.mjs --stage=pre-release   # after the live switch, before releasing a date
 *   node scripts/production-preflight.mjs --stage=pre-release --expect-released=APT-2027-05-06
 *   node scripts/production-preflight.mjs --stage=staging --config=workers/bookings/wrangler.jsonc \
 *     --base-url=https://chania-bookings-staging.dark-violet-8d91.workers.dev --db=chania-bookings-staging
 *
 * Options: --json=<file> writes the collected facts and results (no secret values).
 * Optional env STRIPE_PREFLIGHT_KEY: a separate restricted key with only "Webhook Endpoints: Read", used to
 * compare the live webhook endpoint and its events; without it that check is reported as MANUAL.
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
export const REQUIRED_SECRETS = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "RATE_LIMIT_SALT", "PASSENGER_DATA_ENCRYPTION_KEY", "SUPPLIER_COSTS_JSON", "OPERATOR_TOKEN"];
export const STAGES = ["pre-live", "pre-release", "staging"];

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

function d1Queries(hasRiskTable) {
  return selectOnly(
    [
      `SELECT a.id, a.status, a.owner_name, a.approval_date, a.label, (SELECT COUNT(*) FROM owner_approval_departures d WHERE d.approval_id = a.id) AS dates,
         (SELECT COUNT(*) FROM owner_approval_attachments t WHERE t.approval_id = a.id AND t.inspected_at IS NOT NULL) AS inspected,
         ${hasRiskTable ? "(SELECT COUNT(*) FROM owner_risk_acceptances r WHERE r.approval_id = a.id AND r.status = 'active')" : "0"} AS risk_accepted
         FROM owner_approvals a ORDER BY a.created_at`,
      `SELECT product_id, departure_id, approval_id, changed_by, changed_at FROM departure_sale_releases WHERE status = 'released' ORDER BY departure_id`,
      `SELECT (SELECT COUNT(*) FROM bookings) AS bookings, (SELECT COUNT(*) FROM seat_holds WHERE status = 'held') AS held`,
    ].join("; "),
  );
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

async function collect({ config, baseUrl, db, stripeKey }) {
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
    const results = jsonFrom(wrangler(["d1", "execute", db, "--remote", "--json", "--command", d1Queries(migrations.some((m) => m.startsWith("0014_")))], config));
    facts.d1 = {
      migrations,
      approvals: results[0]?.results ?? [],
      released: results[1]?.results ?? [],
      counts: results[2]?.results?.[0] ?? {},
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
  return facts;
}

/** Pure: turns collected facts into PASS/FAIL/WARN/MANUAL results for one stage. */
export function evaluate(stage, facts, { expectReleased = [] } = {}) {
  const results = [];
  const add = (id, status, detail) => results.push({ id, status, detail });
  const check = (id, ok, detail, failStatus = "FAIL") => add(id, ok ? "PASS" : failStatus, detail);
  const production = stage !== "staging";
  const cfg = facts.config ?? {};
  const vars = facts.deployed?.vars ?? null;
  const v = (name) => (vars ? vars[name] : undefined);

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
      "pre-live": { PAYMENTS_MODE: ["off"], BOOKINGS_ENABLED: ["false"] },
      "pre-release": { PAYMENTS_MODE: ["live"], BOOKINGS_ENABLED: ["true"], EMAIL_DELIVERY: ["cloudflare"], EMAIL_SENDING_ENABLED: ["true"], TURNSTILE_MODE: ["enforce"] },
      staging: { PAYMENTS_MODE: ["test"], STAGING_TEST_DEPARTURES: ["enabled"] },
    }[stage];
    for (const [name, allowed] of Object.entries(want)) check(`vars.${name}`, allowed.includes(v(name)), `${name}=${v(name) ?? "(unset)"} (expected ${allowed.join(" or ")})`);
    if (production) {
      check("vars.STAGING_TEST_DEPARTURES", v("STAGING_TEST_DEPARTURES") === "disabled", `STAGING_TEST_DEPARTURES=${v("STAGING_TEST_DEPARTURES")}`);
      check("vars.STAGING_ALLOW_UNAPPROVED_PRICE", v("STAGING_ALLOW_UNAPPROVED_PRICE") !== "true", `STAGING_ALLOW_UNAPPROVED_PRICE=${v("STAGING_ALLOW_UNAPPROVED_PRICE")}`);
      check("vars.ABUSE_PROTECTION", v("ABUSE_PROTECTION") === "enforce", `ABUSE_PROTECTION=${v("ABUSE_PROTECTION")}`);
      const cors = (v("CORS_ALLOWED_ORIGINS") ?? "").split(",").map((s) => s.trim()).filter(Boolean).sort();
      check("vars.CORS_ALLOWED_ORIGINS", JSON.stringify(cors) === JSON.stringify([...SITE_ORIGINS].sort()), `CORS_ALLOWED_ORIGINS=${cors.join(",")}`);
      check("vars.TURNSTILE_EXPECTED_HOSTNAMES", v("TURNSTILE_EXPECTED_HOSTNAMES") === "chaniashoreexcursions.com,www.chaniashoreexcursions.com", `TURNSTILE_EXPECTED_HOSTNAMES=${v("TURNSTILE_EXPECTED_HOSTNAMES")}`);
      check("vars.ACCESS", !/REPLACE/i.test(`${v("ACCESS_TEAM_DOMAIN")}${v("ACCESS_AUD")}`) && Boolean(v("ADMIN_ALLOWED_EMAILS")), "Access team domain, AUD and admin allowlist deployed");
      if (stage === "pre-live") {
        const email = `${v("EMAIL_DELIVERY")}/${v("EMAIL_SENDING_ENABLED")}`;
        add("vars.EMAIL", ["sink/false", "cloudflare/true"].includes(email) ? "PASS" : "WARN", `EMAIL_DELIVERY/EMAIL_SENDING_ENABLED=${email} (cloudflare/true is needed for the production email test)`);
        add("vars.TURNSTILE_MODE", v("TURNSTILE_MODE") === "enforce" ? "PASS" : "WARN", `TURNSTILE_MODE=${v("TURNSTILE_MODE")} (enforce before the live switch)`);
      }
      if (v("TURNSTILE_MODE") === "enforce") check("secrets.TURNSTILE_SECRET_KEY", Array.isArray(facts.secrets) && facts.secrets.includes("TURNSTILE_SECRET_KEY"), "TURNSTILE_SECRET_KEY set (enforce mode)");
    }
  }

  // Secrets by name --------------------------------------------------------------------------------------
  if (!Array.isArray(facts.secrets)) add("secrets.list", "FAIL", facts.secrets?.error ?? "secret list unavailable");
  else if (production) {
    const missing = REQUIRED_SECRETS.filter((s) => !facts.secrets.includes(s));
    check("secrets.required", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : `present: ${REQUIRED_SECRETS.join(", ")}`);
    check("secrets.no_test_token", !facts.secrets.includes("OPERATOR_TEST_TOKEN"), "OPERATOR_TEST_TOKEN absent (staging only)");
    if (stage === "pre-release") check("secrets.LIVE_PAYMENTS_UNLOCK", facts.secrets.includes("LIVE_PAYMENTS_UNLOCK"), "LIVE_PAYMENTS_UNLOCK set");
  } else add("secrets.list", "PASS", `${facts.secrets.length} secret names`);

  // Database ---------------------------------------------------------------------------------------------
  if (!facts.d1 || facts.d1.error) add("d1.read", "FAIL", facts.d1?.error ?? "D1 unavailable");
  else {
    const local = (facts.localMigrations ?? []).map((f) => f.replace(/\.sql$/, ""));
    const applied = facts.d1.migrations.map((m) => m.replace(/\.sql$/, ""));
    const pending = local.filter((m) => !applied.includes(m));
    check("d1.migrations", pending.length === 0, pending.length ? `pending: ${pending.join(", ")}` : `${applied.length} applied, none pending`);
    const approval = facts.d1.approvals.find((a) => a.id === APPROVAL_ID);
    check("d1.approval", approval?.status === "active" && Number(approval?.dates) === 16, approval ? `${APPROVAL_ID} ${approval.status}, ${approval.dates} dates, ${approval.owner_name}, ${approval.approval_date}` : `${APPROVAL_ID} not recorded`);
    if (approval) {
      const basis = Number(approval.inspected) > 0 ? "inspected supplier document" : Number(approval.risk_accepted) > 0 ? "owner risk acceptance" : "missing";
      add("d1.supplier_basis", basis !== "missing" ? "PASS" : stage === "pre-release" ? "FAIL" : "WARN", `supplier basis: ${basis}${basis === "missing" ? " (no date can be released until one is recorded)" : ""}`);
    }
    const released = facts.d1.released.filter((r) => (stage === "staging" ? !String(r.departure_id).startsWith("TEST-") : true)).map((r) => r.departure_id).sort();
    const expected = [...expectReleased].sort();
    check(
      "d1.releases",
      JSON.stringify(released) === JSON.stringify(expected),
      `${stage === "staging" ? "real dates " : ""}released: ${released.join(", ") || "none"} (expected: ${expected.join(", ") || "none"})`,
    );
  }

  // HTTP -------------------------------------------------------------------------------------------------
  const h = facts.http ?? {};
  const health = h.health?.json;
  if (!health) add("http.health", "FAIL", h.health?.error ?? `status ${h.health?.status}`);
  else {
    check("http.health", health.ok === true && health.service === "chania-bookings", `mode=${health.mode} runtime=${health.runtime} email=${health.emailDelivery} turnstile=${health.turnstile} rateLimitBindings=${health.rateLimitBindings}`);
    if (production) {
      check("http.health.no_test_departures", health.testDepartures === false, `testDepartures=${health.testDepartures}`);
      check("http.health.rate_limits", health.rateLimitBindings === 3, `rateLimitBindings=${health.rateLimitBindings}`);
      check("http.health.key_mode", health.liveKeyRejected === false, `liveKeyRejected=${health.liveKeyRejected}`);
      if (stage === "pre-release") check("http.health.live_key", health.liveKeyPresent === true, `liveKeyPresent=${health.liveKeyPresent}`);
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
  check("http.webhook_unsigned", h.webhookUnsigned?.status === 400, `unsigned webhook → ${h.webhookUnsigned?.status ?? h.webhookUnsigned?.error} (expected 400)`);

  // Stripe webhook endpoint ------------------------------------------------------------------------------
  if (production) {
    const s = facts.stripe ?? { skipped: true };
    if (s.skipped) add("stripe.webhook", "MANUAL", "Set STRIPE_PREFLIGHT_KEY (restricted, Webhook Endpoints: Read) or check Dashboard → Developers → Webhooks");
    else if (s.error) add("stripe.webhook", "FAIL", `Stripe API: ${s.error}`);
    else {
      const url = `https://${PRODUCTION_HOST}/api/stripe/webhook`;
      const endpoints = (s.endpoints ?? []).filter((e) => e.url === url);
      const e = endpoints[0];
      const events = [...(e?.enabled_events ?? [])].sort();
      const exact = JSON.stringify(events) === JSON.stringify([...WEBHOOK_EVENTS].sort());
      check("stripe.webhook", endpoints.length === 1 && e.status === "enabled" && exact, e ? `${e.id} ${e.status}; events ${exact ? "exactly the 7 required" : events.join(",")}` : `no endpoint for ${url}`);
      if (s.keyMode !== "live") add("stripe.key_mode", "WARN", `preflight key is ${s.keyMode} mode: it inspected that mode's endpoints, not live`);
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
  const stage = flags.stage ?? "pre-live";
  if (!STAGES.includes(stage)) throw new Error(`--stage must be one of ${STAGES.join(", ")}`);
  const config = path.resolve(ROOT, flags.config ?? "workers/bookings/wrangler.production.jsonc");
  const baseUrl = (flags["base-url"] ?? `https://${PRODUCTION_HOST}`).replace(/\/+$/, "");
  const db = flags.db ?? "chania-bookings";
  const expectReleased = (flags["expect-released"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const facts = await collect({ config, baseUrl, db, stripeKey: process.env.STRIPE_PREFLIGHT_KEY?.trim() || null });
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
