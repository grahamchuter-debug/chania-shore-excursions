import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { APPROVAL_ID, BASE_SECRETS, REQUIRED_SECRETS, SITE_ORIGINS, WEBHOOK_EVENTS, evaluate, evaluateWafRules, parseJsonc, selectOnly } from "./production-preflight.mjs";

const MIGRATIONS = readdirSync(new URL("../workers/bookings/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort().map((f) => f.replace(/\.sql$/, ""));
const CLEARED = [
  { id: "LG-1", gate: "supplier_due_diligence", outcome: "cleared", signed_by: "Graham Chuter", signoff_date: "2027-03-01", summary: "Insurance and licence copies read" },
  { id: "LG-2", gate: "vat_toms", outcome: "cleared", signed_by: "Graham Chuter", signoff_date: "2027-03-01", summary: "Accountant advice" },
  { id: "LG-3", gate: "operating_licensing_liability", outcome: "cleared", signed_by: "Graham Chuter", signoff_date: "2027-03-01", summary: "Adviser and insurer" },
  { id: "LG-4", gate: "waf_rate_limit", outcome: "attested", signed_by: "Graham Chuter", signoff_date: "2027-03-01", summary: "Rule active" },
  { id: "LG-5", gate: "production_email_received", outcome: "attested", signed_by: "Graham Chuter", signoff_date: "2027-03-01", summary: "EMAILTEST-abcd1234 in inbox" },
];
const STRIPE_READY = [...REQUIRED_SECRETS, "TURNSTILE_SECRET_KEY"];
const LIVE_SECRETS = [...STRIPE_READY, "LIVE_PAYMENTS_UNLOCK"];
const LIVE_VARS = { PAYMENTS_MODE: "live", BOOKINGS_ENABLED: "true" };

function facts(over = {}) {
  const vars = {
    PAYMENTS_MODE: "off",
    BOOKINGS_ENABLED: "false",
    STAGING_TEST_DEPARTURES: "disabled",
    STAGING_ALLOW_UNAPPROVED_PRICE: "false",
    ABUSE_PROTECTION: "enforce",
    CORS_ALLOWED_ORIGINS: SITE_ORIGINS.join(","),
    TURNSTILE_EXPECTED_HOSTNAMES: "chaniashoreexcursions.com,www.chaniashoreexcursions.com",
    TURNSTILE_MODE: "enforce",
    EMAIL_DELIVERY: "cloudflare",
    EMAIL_SENDING_ENABLED: "true",
    ACCESS_TEAM_DOMAIN: "https://wowatour.cloudflareaccess.com",
    ACCESS_AUD: "aud123",
    ADMIN_ALLOWED_EMAILS: "info@wowatour.com",
    ...(over.vars ?? {}),
  };
  const access = { status: 302, location: "https://wowatour.cloudflareaccess.com/cdn-cgi/access/login/x" };
  return {
    localMigrations: MIGRATIONS.map((m) => `${m}.sql`),
    config: {
      name: "chania-bookings",
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: "bookings.chaniashoreexcursions.com", custom_domain: true }],
      d1_databases: [{ binding: "DB", database_name: "chania-bookings", database_id: "3f725837-7886-46ca-969d-681a06c65b49" }],
      vars,
      observability: { enabled: true },
      triggers: { crons: ["*/5 * * * *"] },
      ratelimits: [{}, {}, {}],
      send_email: [{ name: "EMAIL", allowed_sender_addresses: ["bookings@chaniashoreexcursions.com"] }],
      ...(over.config ?? {}),
    },
    secrets: over.secrets ?? [...BASE_SECRETS, "TURNSTILE_SECRET_KEY"],
    deployed: { versionId: "v1", createdOn: "2027-04-01", vars },
    d1: {
      migrations: over.migrations ?? MIGRATIONS,
      approvals: over.approvals ?? [{ id: APPROVAL_ID, status: "active", dates: 16, owner_name: "Graham Chuter", approval_date: "2026-10-31", inspected: 0, basis_statement: 1, basis_source: "with_approval" }],
      released: over.released ?? [],
      counts: { email_tests_sent: 1 },
      gateSignoffs: over.gateSignoffs === undefined ? CLEARED : over.gateSignoffs,
    },
    http: {
      health: {
        status: 200,
        json: {
          ok: true,
          service: "chania-bookings",
          mode: vars.PAYMENTS_MODE,
          runtime: vars.PAYMENTS_MODE === "live" ? "live" : "off",
          testDepartures: false,
          rateLimitBindings: 3,
          turnstile: vars.TURNSTILE_MODE === "enforce" ? "enforce" : "off",
          holdGraceMinutes: 5,
          liveKeyPresent: over.liveKey ?? vars.PAYMENTS_MODE === "live",
          liveKeyRejected: (over.liveKey ?? vars.PAYMENTS_MODE === "live") && vars.PAYMENTS_MODE !== "live",
          ...(over.health ?? {}),
        },
      },
      availability: { status: 200, json: { departures: over.departures ?? [{ id: "APT-2027-05-06", status: "not_open" }] } },
      corsEvil: { status: 204, acao: null },
      corsSite: Object.fromEntries(SITE_ORIGINS.map((o) => [o, { status: 204, acao: o }])),
      admin: over.admin ?? access,
      adminApprovals: over.admin ?? access,
      webhookUnsigned: over.webhookUnsigned ?? { status: 400 },
    },
    stripe: over.stripe ?? { skipped: true },
    waf: over.waf ?? { skipped: true },
  };
}

const failures = (results) => results.filter((r) => r.status === "FAIL").map((r) => r.id);

const status = (results, id) => results.find((r) => r.id === id)?.status;
const WAF_RULE = {
  description: "Chania checkout POST limit",
  expression: '(http.host eq "bookings.chaniashoreexcursions.com" and http.request.method eq "POST" and http.request.uri.path eq "/api/bookings/checkout")',
  action: "block",
  enabled: true,
  ratelimit: { characteristics: ["cf.colo.id", "ip.src"], period: 60, requests_per_period: 10, mitigation_timeout: 600 },
};

describe("production preflight (read-only)", () => {
  it("dark stage: passes a dark Worker with every owner step still open as WARN, never FAIL", () => {
    const results = evaluate("dark", facts({ gateSignoffs: [], vars: { TURNSTILE_MODE: "off" }, secrets: BASE_SECRETS }));
    expect(failures(results)).toEqual([]);
    for (const id of ["gate.supplier_due_diligence", "gate.vat_toms", "gate.operating_licensing_liability", "waf.checkout_rule", "email.production_received", "vars.TURNSTILE_MODE", "http.health.turnstile"]) {
      expect(status(results, id)).toBe("WARN");
    }
    expect(status(results, "secrets.stripe")).toBe("INFO");
    expect(status(results, "stripe.webhook")).toBe("MANUAL");
    expect(evaluate("pre-live", facts()).length).toBe(evaluate("dark", facts()).length);
  });

  it("unsigned webhook: the dark stage accepts the 503 refusal only while the signing secret is absent", () => {
    const refused = { status: 503, code: "WEBHOOK_SECRET" };
    expect(status(evaluate("dark", facts({ secrets: BASE_SECRETS, webhookUnsigned: refused })), "http.webhook_unsigned")).toBe("PASS");
    expect(status(evaluate("dark", facts({ secrets: [...BASE_SECRETS, "STRIPE_WEBHOOK_SECRET"], webhookUnsigned: refused })), "http.webhook_unsigned")).toBe("FAIL");
    expect(status(evaluate("dark", facts({ secrets: BASE_SECRETS, webhookUnsigned: { status: 503, code: "LIVE_PAYMENTS_BLOCKED" } })), "http.webhook_unsigned")).toBe("FAIL");
    expect(status(evaluate("dark", facts({ secrets: BASE_SECRETS, webhookUnsigned: { status: 200 } })), "http.webhook_unsigned")).toBe("FAIL");
    expect(status(evaluate("pre-payments", facts({ secrets: STRIPE_READY, liveKey: true, webhookUnsigned: refused })), "http.webhook_unsigned")).toBe("FAIL");
  });

  it("fails when any date is released or bookable before the owner's release", () => {
    const released = evaluate("dark", facts({ released: [{ departure_id: "APT-2027-05-06" }], departures: [{ id: "APT-2027-05-06", status: "available" }] }));
    expect(failures(released)).toEqual(["d1.releases", "http.availability"]);
    const expected = evaluate("pre-release", facts({ vars: LIVE_VARS, secrets: LIVE_SECRETS, released: [{ departure_id: "APT-2027-05-06" }], departures: [{ id: "APT-2027-05-06", status: "available" }] }), {
      expectReleased: ["APT-2027-05-06"],
    });
    expect(failures(expected)).toEqual([]);
  });

  it("pre-payments: Stripe live keys set, still off, everything payment activation depends on confirmed", () => {
    const ok = evaluate("pre-payments", facts({ secrets: STRIPE_READY, liveKey: true }));
    expect(failures(ok)).toEqual([]);
    expect(status(ok, "http.health.live_key")).toBe("PASS");
    const noKeys = evaluate("pre-payments", facts({ secrets: [...BASE_SECRETS, "TURNSTILE_SECRET_KEY"], liveKey: false }));
    expect(failures(noKeys)).toEqual(expect.arrayContaining(["secrets.stripe", "http.health.live_key"]));
    const alreadyLive = evaluate("pre-payments", facts({ secrets: LIVE_SECRETS, vars: LIVE_VARS }));
    expect(failures(alreadyLive)).toEqual(expect.arrayContaining(["vars.PAYMENTS_MODE", "vars.BOOKINGS_ENABLED", "http.health.runtime"]));
    expect(status(evaluate("pre-payments", facts({ secrets: LIVE_SECRETS, liveKey: true })), "secrets.LIVE_PAYMENTS_UNLOCK")).toBe("WARN");
  });

  it("refuses payment activation and release without Turnstile enforce and a confirmed WAF rule", () => {
    for (const stage of ["pre-payments", "pre-release"]) {
      const base = stage === "pre-release" ? { vars: LIVE_VARS, secrets: LIVE_SECRETS } : { secrets: STRIPE_READY, liveKey: true };
      const noTurnstile = evaluate(stage, facts({ ...base, vars: { ...(base.vars ?? {}), TURNSTILE_MODE: "off" }, secrets: base.secrets.filter((x) => x !== "TURNSTILE_SECRET_KEY") }));
      expect(failures(noTurnstile)).toEqual(expect.arrayContaining(["vars.TURNSTILE_MODE", "secrets.TURNSTILE_SECRET_KEY", "http.health.turnstile"]));
      const noWaf = evaluate(stage, facts({ ...base, gateSignoffs: CLEARED.filter((g) => g.gate !== "waf_rate_limit") }));
      expect(failures(noWaf)).toEqual(["waf.checkout_rule"]);
      const wafApi = evaluate(stage, facts({ ...base, gateSignoffs: CLEARED.filter((g) => g.gate !== "waf_rate_limit"), waf: { rules: [WAF_RULE] } }));
      expect(status(wafApi, "waf.checkout_rule")).toBe("PASS");
      const wafApiError = evaluate(stage, facts({ ...base, gateSignoffs: CLEARED.filter((g) => g.gate !== "waf_rate_limit"), waf: { error: "403 Authentication error" } }));
      expect(status(wafApiError, "waf.checkout_rule")).toBe("FAIL");
    }
  });

  it("reads the WAF rule strictly: checkout path, POST, block, at most 10/min per IP, never the webhook", () => {
    expect(evaluateWafRules([WAF_RULE]).ok).toBe(true);
    expect(evaluateWafRules([{ ...WAF_RULE, ratelimit: { ...WAF_RULE.ratelimit, period: 10, requests_per_period: 5 } }]).ok).toBe(true);
    expect(evaluateWafRules([{ ...WAF_RULE, enabled: false }]).ok).toBe(false);
    expect(evaluateWafRules([{ ...WAF_RULE, action: "log" }]).ok).toBe(false);
    expect(evaluateWafRules([{ ...WAF_RULE, ratelimit: { ...WAF_RULE.ratelimit, requests_per_period: 100 } }]).ok).toBe(false);
    expect(evaluateWafRules([WAF_RULE, { ...WAF_RULE, description: "bad", expression: '(http.request.uri.path eq "/api/stripe/webhook")' }]).ok).toBe(false);
    expect(evaluateWafRules([]).ok).toBe(false);
  });

  it("keeps legal and safety gates separate: open FAILs from pre-payments on, owner risk acceptance is WARN, never PASS", () => {
    const base = { secrets: STRIPE_READY, liveKey: true };
    const open = evaluate("pre-payments", facts({ ...base, gateSignoffs: CLEARED.filter((g) => !["vat_toms", "operating_licensing_liability"].includes(g.gate)) }));
    expect(failures(open)).toEqual(["gate.vat_toms", "gate.operating_licensing_liability"]);
    expect(open.find((r) => r.id === "gate.vat_toms").detail).toMatch(/Not satisfied by the owner approval/);
    const risk = evaluate("pre-release", facts({ vars: LIVE_VARS, secrets: LIVE_SECRETS, gateSignoffs: [...CLEARED, { id: "LG-9", gate: "vat_toms", outcome: "owner_accepts_risk", signed_by: "Graham Chuter", signoff_date: "2027-03-02", summary: "x" }] }));
    expect(failures(risk)).toEqual([]);
    expect(status(risk, "gate.vat_toms")).toBe("WARN");
    expect(risk.find((r) => r.id === "gate.vat_toms").detail).toMatch(/NOT legal clearance/);
    const unreadable = evaluate("pre-payments", facts({ ...base, gateSignoffs: null }));
    expect(failures(unreadable)).toEqual(expect.arrayContaining(["gate.supplier_due_diligence", "gate.vat_toms", "gate.operating_licensing_liability", "waf.checkout_rule", "email.production_received"]));
  });

  it("requires the production email receipt to be attested before payment activation", () => {
    const missing = evaluate("pre-payments", facts({ secrets: STRIPE_READY, liveKey: true, gateSignoffs: CLEARED.filter((g) => g.gate !== "production_email_received") }));
    expect(failures(missing)).toEqual(["email.production_received"]);
    expect(status(evaluate("dark", facts({ gateSignoffs: [] })), "email.production_received")).toBe("WARN");
  });

  it("checks the combined supplier basis and never treats it as a document inspection", () => {
    const results = evaluate("dark", facts());
    expect(results.find((r) => r.id === "d1.supplier_basis").detail).toMatch(/owner supplier basis statement on the approval/);
    expect(results.find((r) => r.id === "d1.documents_inspected")).toMatchObject({ status: "INFO", detail: expect.stringMatching(/none: supplier insurance\/licensing not inspected/) });
    const missing = { approvals: [{ id: APPROVAL_ID, status: "active", dates: 16, inspected: 0, basis_statement: 0 }] };
    expect(status(evaluate("dark", facts(missing)), "d1.supplier_basis")).toBe("WARN");
    expect(status(evaluate("pre-payments", facts({ ...missing, secrets: STRIPE_READY, liveKey: true })), "d1.supplier_basis")).toBe("FAIL");
  });

  it("keeps the 36-minute hold: HOLD_GRACE_MINUTES 5", () => {
    expect(failures(evaluate("dark", facts({ vars: { HOLD_GRACE_MINUTES: "0" }, health: { holdGraceMinutes: 0 } })))).toEqual(["vars.HOLD_GRACE_MINUTES", "http.health.hold_grace"]);
  });

  it("fails on unsafe production configuration", () => {
    const results = evaluate(
      "dark",
      facts({
        vars: { PAYMENTS_MODE: "test", STAGING_TEST_DEPARTURES: "enabled", CORS_ALLOWED_ORIGINS: "https://chaniashoreexcursions.com,http://localhost:3000", ACCESS_AUD: "REPLACE_WITH_ACCESS_APPLICATION_AUD" },
        config: { workers_dev: true, d1_databases: [{ binding: "DB", database_id: "00000000-0000-0000-0000-000000000000" }] },
        secrets: ["STRIPE_SECRET_KEY", "OPERATOR_TEST_TOKEN", "TURNSTILE_SECRET_KEY"],
        admin: { status: 403, location: null },
        migrations: MIGRATIONS.slice(0, 13),
      }),
    );
    expect(failures(results)).toEqual(
      expect.arrayContaining([
        "config.no_workers_dev",
        "config.d1_id",
        "vars.PAYMENTS_MODE",
        "vars.STAGING_TEST_DEPARTURES",
        "vars.CORS_ALLOWED_ORIGINS",
        "vars.ACCESS",
        "secrets.required",
        "secrets.no_test_token",
        "d1.migrations",
        "http.access./admin",
        "http.access./admin/approvals",
      ]),
    );
  });

  it("pre-release requires live flags, the unlock secret, a live key and a supplier basis", () => {
    const results = evaluate("pre-release", facts({ approvals: [{ id: APPROVAL_ID, status: "active", dates: 16, inspected: 0, basis_statement: 0 }] }));
    expect(failures(results)).toEqual(expect.arrayContaining(["vars.PAYMENTS_MODE", "vars.BOOKINGS_ENABLED", "secrets.stripe", "secrets.LIVE_PAYMENTS_UNLOCK", "d1.supplier_basis", "http.health.live_key", "http.health.runtime"]));
  });

  it("compares the live webhook endpoint and its exact events when a read-only key is given", () => {
    const url = "https://bookings.chaniashoreexcursions.com/api/stripe/webhook";
    const good = evaluate("dark", facts({ stripe: { keyMode: "live", endpoints: [{ id: "we_1", url, status: "enabled", enabled_events: [...WEBHOOK_EVENTS] }] } }));
    expect(good.find((r) => r.id === "stripe.webhook").status).toBe("PASS");
    const extra = evaluate("dark", facts({ stripe: { keyMode: "live", endpoints: [{ id: "we_1", url, status: "enabled", enabled_events: [...WEBHOOK_EVENTS, "*"] }] } }));
    expect(extra.find((r) => r.id === "stripe.webhook").status).toBe("FAIL");
  });

  it("parses JSONC without touching URLs in strings, and runs SELECT statements only", () => {
    expect(parseJsonc('{\n // c\n "a": "https://x.y//z", /* b */ "b": [1,],\n}')).toEqual({ a: "https://x.y//z", b: [1] });
    expect(() => selectOnly("SELECT 1; DELETE FROM bookings")).toThrow(/SELECT statements only/);
    expect(selectOnly("SELECT 1; SELECT 2")).toBe("SELECT 1; SELECT 2");
  });
});
