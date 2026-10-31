import { describe, expect, it } from "vitest";
import { APPROVAL_ID, REQUIRED_SECRETS, SITE_ORIGINS, WEBHOOK_EVENTS, evaluate, parseJsonc, selectOnly } from "./production-preflight.mjs";

const MIGRATIONS = Array.from({ length: 14 }, (_, i) => `${String(i + 1).padStart(4, "0")}_m`);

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
    secrets: over.secrets ?? [...REQUIRED_SECRETS, "TURNSTILE_SECRET_KEY"],
    deployed: { versionId: "v1", createdOn: "2027-04-01", vars },
    d1: {
      migrations: over.migrations ?? MIGRATIONS,
      approvals: over.approvals ?? [{ id: APPROVAL_ID, status: "active", dates: 16, owner_name: "Graham Chuter", approval_date: "2026-10-31", inspected: 0, risk_accepted: 1 }],
      released: over.released ?? [],
      counts: {},
    },
    http: {
      health: { status: 200, json: { ok: true, service: "chania-bookings", mode: vars.PAYMENTS_MODE, testDepartures: false, rateLimitBindings: 3, liveKeyRejected: false, liveKeyPresent: vars.PAYMENTS_MODE === "live" } },
      availability: { status: 200, json: { departures: over.departures ?? [{ id: "APT-2027-05-06", status: "not_open" }] } },
      corsEvil: { status: 204, acao: null },
      corsSite: Object.fromEntries(SITE_ORIGINS.map((o) => [o, { status: 204, acao: o }])),
      admin: over.admin ?? access,
      adminApprovals: over.admin ?? access,
      webhookUnsigned: { status: 400 },
    },
    stripe: over.stripe ?? { skipped: true },
  };
}

const failures = (results) => results.filter((r) => r.status === "FAIL").map((r) => r.id);

describe("production preflight (read-only)", () => {
  it("passes a correctly prepared pre-live Worker, leaving the webhook as a manual check", () => {
    const results = evaluate("pre-live", facts());
    expect(failures(results)).toEqual([]);
    expect(results.find((r) => r.id === "stripe.webhook").status).toBe("MANUAL");
  });

  it("fails when any date is released or bookable before the owner's release", () => {
    const released = evaluate("pre-live", facts({ released: [{ departure_id: "APT-2027-05-06" }], departures: [{ id: "APT-2027-05-06", status: "available" }] }));
    expect(failures(released)).toEqual(["d1.releases", "http.availability"]);
    const expected = evaluate("pre-release", facts({ vars: { PAYMENTS_MODE: "live", BOOKINGS_ENABLED: "true" }, secrets: [...REQUIRED_SECRETS, "TURNSTILE_SECRET_KEY", "LIVE_PAYMENTS_UNLOCK"], released: [{ departure_id: "APT-2027-05-06" }], departures: [{ id: "APT-2027-05-06", status: "available" }] }), {
      expectReleased: ["APT-2027-05-06"],
    });
    expect(failures(expected)).toEqual([]);
  });

  it("fails on unsafe production configuration", () => {
    const results = evaluate(
      "pre-live",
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
    const results = evaluate("pre-release", facts({ approvals: [{ id: APPROVAL_ID, status: "active", dates: 16, inspected: 0, risk_accepted: 0 }] }));
    expect(failures(results)).toEqual(expect.arrayContaining(["vars.PAYMENTS_MODE", "vars.BOOKINGS_ENABLED", "secrets.LIVE_PAYMENTS_UNLOCK", "d1.supplier_basis", "http.health.live_key"]));
  });

  it("compares the live webhook endpoint and its exact events when a read-only key is given", () => {
    const url = "https://bookings.chaniashoreexcursions.com/api/stripe/webhook";
    const good = evaluate("pre-live", facts({ stripe: { keyMode: "live", endpoints: [{ id: "we_1", url, status: "enabled", enabled_events: [...WEBHOOK_EVENTS] }] } }));
    expect(good.find((r) => r.id === "stripe.webhook").status).toBe("PASS");
    const extra = evaluate("pre-live", facts({ stripe: { keyMode: "live", endpoints: [{ id: "we_1", url, status: "enabled", enabled_events: [...WEBHOOK_EVENTS, "*"] }] } }));
    expect(extra.find((r) => r.id === "stripe.webhook").status).toBe("FAIL");
  });

  it("parses JSONC without touching URLs in strings, and runs SELECT statements only", () => {
    expect(parseJsonc('{\n // c\n "a": "https://x.y//z", /* b */ "b": [1,],\n}')).toEqual({ a: "https://x.y//z", b: [1] });
    expect(() => selectOnly("SELECT 1; DELETE FROM bookings")).toThrow(/SELECT statements only/);
    expect(selectOnly("SELECT 1; SELECT 2")).toBe("SELECT 1; SELECT 2");
  });
});
