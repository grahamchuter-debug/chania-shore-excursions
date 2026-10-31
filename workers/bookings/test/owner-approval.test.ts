import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { setStripeFactoryForTests } from "../src/stripe";
import { setAccessJwksFetcherForTests } from "../src/access-auth";
import {
  addApprovalAttachment,
  confirmSupplierBasis,
  createOwnerApproval,
  markAttachmentInspected,
  ownerLaunchState,
  recordSupplierTerms,
  releaseDepartureForSale,
  revokeOwnerApproval,
  SUPPLIER_BASIS_MISSING,
  supplierBasis,
  withdrawDepartureFromSale,
} from "../src/owner-approvals";
import { LAUNCH_GATES, NOT_LEGAL_CLEARANCE, launchGateStates, recordGateSignoff, withdrawGateSignoff } from "../src/launch-gates";
import { acquireSeats } from "../src/inventory";
import { claimContext, findDepartureWithTour, scheduledProduct } from "../src/catalogue";
import { departureSaleBlock } from "../../../shared/world-booking/departures";
import { APTERA_DEPARTURES_2027 } from "../../../shared/destinations/chania-departures";
import { OWNER_CONFIRMED_LABEL, SUPPLIER_BASIS_STATEMENT, onlineSeatCap } from "../../../shared/world-booking/owner-approval";
// @ts-expect-error -- plain ESM script without type declarations
import * as cli from "../../../scripts/owner-approval.mjs";
import { createFakeStripe, TEST_WEBHOOK_SECRET, type FakeStripe } from "./fake-stripe";
import { createSqliteD1, type SqliteD1 } from "./sqlite-d1";

const { seedSql, releaseSql, revokeSql, attachSql, confirmBasisSql, gateSignoffSql, gateWithdrawSql, ratesFromEconomics } = cli;
const PRODUCT = "ancient-aptera-chania-old-town";
const OLD_RISK_LABEL = "Owner accepted the risk — supplier documents not inspected";
const OWNER_TEST = "TEST-APT-2027-06-24-OWNER";
const API = "https://chania-bookings-staging.test";
const ACTOR = "info@wowatour.com";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed JSON assertions in tests
type Json = Record<string, any>;

let db: SqliteD1;
let stripe: FakeStripe;
let env: Env;
let counter = 0;

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    DB: db,
    PAYMENTS_MODE: "test",
    BOOKINGS_ENABLED: "true",
    STAGING_TEST_DEPARTURES: "enabled",
    STAGING_ALLOW_UNAPPROVED_PRICE: "true",
    EMAIL_SENDING_ENABLED: "true",
    EMAIL_DELIVERY: "sink",
    EMAIL_RECIPIENT_ALLOWLIST: "info@wowatour.com",
    EMAIL_TEST_REDIRECT: "info@wowatour.com",
    OPS_ALERT_EMAIL: "info@wowatour.com",
    CORS_ALLOWED_ORIGINS: "http://localhost:3000",
    SITE_BASE_URL: "https://aptera-booking-staging.chania-shore-excursions.pages.dev",
    OPERATOR_PORTAL_BASE_URL: API,
    STRIPE_SECRET_KEY: "sk_test_unit_only",
    STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    OPS_SYNC_MODE: "off",
    ABUSE_PROTECTION: "off",
    ACCESS_TEAM_DOMAIN: "https://wowatour-test.cloudflareaccess.com",
    ACCESS_AUD: "test-aud",
    ADMIN_ALLOWED_EMAILS: ACTOR,
    ...overrides,
  } as unknown as Env;
}

function body(departureId: string, adults = 2): Json {
  counter += 1;
  return {
    productId: PRODUCT,
    departureId,
    bookingSessionId: `wbs-owner-${counter}`,
    guests: { adults, children: 0, infants: 0 },
    childrenAges: [],
    customer: { name: "Test Traveller", email: `traveller${counter}@example.com`, phone: "+447700900123" },
    acknowledgements: { request: true, minimumNumbers: true, admissionExcluded: true },
  };
}

async function call(method: string, path: string, payload?: unknown, e = env): Promise<{ status: number; json: Json }> {
  const res = await worker.fetch(
    new Request(`${API}${path}`, { method, headers: { "content-type": "application/json" }, body: payload === undefined ? undefined : JSON.stringify(payload) }),
    e,
  );
  return { status: res.status, json: (await res.json()) as Json };
}

const checkout = (departureId: string, adults = 2, e = env) => call("POST", "/api/bookings/checkout", body(departureId, adults), e);

async function availabilityOf(departureId: string, e = env): Promise<Json> {
  const res = await call("GET", `/api/bookings/availability?productId=${PRODUCT}`, undefined, e);
  return res.json.departures.find((d: Json) => d.id === departureId);
}

async function terms(id = "test-supplier", version = "v1") {
  const r = await recordSupplierTerms(env, { supplierId: id, termsVersion: version, summary: "TEST terms", ratesJson: '{"x": 1}', source: "owner_statement" }, ACTOR, "test");
  if (!r.ok) throw new Error(r.message);
  return r.id;
}

/** Combined owner approval: it records the supplier basis statement, so each date can then be released. */
async function approve(departureIds: string[], overrides: Record<string, unknown> = {}) {
  const termsId = (overrides.termsId as string) ?? (await terms(`sup-${Math.random().toString(36).slice(2, 8)}`));
  const r = await createOwnerApproval(
    env,
    {
      productId: PRODUCT,
      supplierName: "TEST supplier",
      ownerName: "Graham Chuter",
      approvalDate: "2026-10-31",
      termsId,
      seatsPerDeparture: 10,
      maxVehicles: 1,
      vehicleTypes: ["minivan6", "sprinter10"],
      licensedGuides: 1,
      englishGuides: 0,
      ownerStatement: "TEST statement",
      departureIds,
      ownerConfirms: true,
      ...overrides,
    },
    ACTOR,
    "test",
  );
  if (!r.ok) throw new Error(r.message);
  return r.id;
}

/** A database holding an approval recorded before 0015 (no statement) and a 0014 risk acceptance, then migrated. */
function legacyDatabase(departureIds: string[]): string {
  const id = "OA-LEGACY-1";
  db = createSqliteD1({
    "0015_combined_owner_approval.sql": (raw) =>
      raw.exec(`
        INSERT INTO supplier_terms (id, supplier_id, terms_version, summary, source, recorded_by, recorded_at)
          VALUES ('legacy:v1', 'legacy', 'v1', 'TEST terms', 'owner_statement', 'x', '2026-10-30T00:00:00Z');
        INSERT INTO owner_approvals (id, product_id, supplier_id, supplier_name, owner_name, approval_date, label, terms_id,
            seats_per_departure, max_vehicles, vehicle_types_json, licensed_guides, english_guides, owner_statement, created_by, created_at)
          VALUES ('${id}', '${PRODUCT}', 'legacy', 'TEST supplier', 'Graham Chuter', '2026-10-30', '${OWNER_CONFIRMED_LABEL}', 'legacy:v1',
            10, 1, '["minivan6","sprinter10"]', 1, 0, 'TEST statement', 'x', '2026-10-30T00:00:00Z');
        ${departureIds
          .map((d) => `INSERT INTO owner_approval_departures (approval_id, product_id, departure_id, departure_date) VALUES ('${id}', '${PRODUCT}', '${d}', '${findDepartureWithTour(makeEnv(), d)!.departure.date}');`)
          .join("\n")}
        INSERT INTO owner_risk_acceptances (id, approval_id, product_id, risk, label, missing_items, owner_statement, accepted_by, acceptance_date, recorded_by, source, recorded_at)
          VALUES ('RA-old', '${id}', '${PRODUCT}', 'supplier_documents', '${OLD_RISK_LABEL}', 'x', 'x', 'Graham Chuter', '2026-10-30', 'x', 'test', '2026-10-30T00:00:00Z');
      `),
  });
  env = makeEnv();
  return id;
}

const gateInput = (gate: string, outcome: string) => ({ gate, outcome, summary: "TEST", signedBy: "Graham Chuter", signoffDate: "2026-10-31", ownerConfirms: true });

const audit = () => db.query<Json>(`SELECT * FROM owner_approval_audit ORDER BY id`);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-02T10:00:00Z"));
  db = createSqliteD1();
  stripe = createFakeStripe();
  setStripeFactoryForTests(() => stripe.client);
  env = makeEnv();
});

afterEach(() => {
  setStripeFactoryForTests(null);
  setAccessJwksFetcherForTests(null);
  vi.useRealTimers();
});

describe("owner approval schema: append-only audit, revoke-only approvals", () => {
  it("refuses to update or delete audit rows, approvals, covered departures or terms", async () => {
    const id = await approve([OWNER_TEST]);
    expect(() => db.sqlite.exec(`UPDATE owner_approval_audit SET actor = 'x'`)).toThrow(/append-only/);
    expect(() => db.sqlite.exec(`DELETE FROM owner_approval_audit`)).toThrow(/append-only/);
    expect(() => db.sqlite.exec(`DELETE FROM owner_approvals`)).toThrow(/never deleted/);
    expect(() => db.sqlite.exec(`UPDATE owner_approvals SET seats_per_departure = 50 WHERE id = '${id}'`)).toThrow(/only be revoked/);
    expect(() => db.sqlite.exec(`UPDATE owner_approvals SET status = 'revoked' WHERE id = '${id}'`)).toThrow(/only be revoked/);
    expect(() => db.sqlite.exec(`DELETE FROM owner_approval_departures`)).toThrow(/fixed/);
    expect(() => db.sqlite.exec(`UPDATE owner_approval_departures SET departure_id = 'APT-2027-05-06'`)).toThrow(/fixed/);
    expect(() => db.sqlite.exec(`UPDATE supplier_terms SET summary = 'x'`)).toThrow(/versioned/);
    expect(() => db.sqlite.exec(`DELETE FROM supplier_terms`)).toThrow(/versioned/);
    expect(() =>
      db.sqlite.exec(
        `INSERT INTO owner_approvals (id, product_id, supplier_id, supplier_name, owner_name, approval_date, label, terms_id, seats_per_departure, max_vehicles, vehicle_types_json, owner_statement, created_by, created_at,
           supplier_basis, supplier_basis_confirmed_by, supplier_basis_confirmed_at, supplier_basis_source)
         VALUES ('X', 'p', 's', 's', 'o', '2026-10-31', 'Independently verified', 'test-supplier:v1', 10, 1, '[]', 'x', 'x', 'x', '${SUPPLIER_BASIS_STATEMENT}', 'o', 'x', 'with_approval')`,
      ),
    ).toThrow(/CHECK constraint/);
  });

  it("allows exactly one change to an approval: active -> revoked with who, when and why", async () => {
    const id = await approve([OWNER_TEST]);
    const r = await revokeOwnerApproval(env, id, "supplier withdrew", ACTOR, "test");
    expect(r.ok).toBe(true);
    expect(db.query<Json>(`SELECT status, revoked_by, revoke_reason FROM owner_approvals WHERE id = ?`, id)[0]).toEqual({ status: "revoked", revoked_by: ACTOR, revoke_reason: "supplier withdrew" });
    expect(() => db.sqlite.exec(`UPDATE owner_approvals SET status = 'active', revoked_by = NULL WHERE id = '${id}'`)).toThrow(/only be revoked/);
    expect((await revokeOwnerApproval(env, id, "again", ACTOR, "test")).ok).toBe(false);
  });

  it("makes a release impossible without an active approval covering the departure", async () => {
    expect(() =>
      db.sqlite.exec(`INSERT INTO departure_sale_releases (product_id, departure_id, status, approval_id, changed_by, changed_at) VALUES ('${PRODUCT}', '${OWNER_TEST}', 'released', 'NOPE', 'x', 'x')`),
    ).toThrow(/active owner approval/);
    const id = await approve(["APT-2027-05-06"]);
    expect(() =>
      db.sqlite.exec(`INSERT INTO departure_sale_releases (product_id, departure_id, status, approval_id, changed_by, changed_at) VALUES ('${PRODUCT}', '${OWNER_TEST}', 'released', '${id}', 'x', 'x')`),
    ).toThrow(/active owner approval/);
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(false);
    expect((await releaseDepartureForSale(env, PRODUCT, "APT-2027-05-06", ACTOR, "test")).ok).toBe(true);
    expect(() => db.sqlite.exec(`DELETE FROM departure_sale_releases`)).toThrow(/withdraw/);
  });

  it("records attachments optionally, never deletes them, and marks them inspected only once", async () => {
    const id = await approve([OWNER_TEST]);
    const added = await addApprovalAttachment(env, id, { fileName: "supplier.eml", sha256: "a".repeat(64), sizeBytes: 10, storageNote: "Mac" }, ACTOR, "test");
    expect(added.ok).toBe(true);
    const attId = added.ok ? added.id : "";
    expect(() => db.sqlite.exec(`DELETE FROM owner_approval_attachments`)).toThrow(/never deleted/);
    expect(() => db.sqlite.exec(`UPDATE owner_approval_attachments SET sha256 = '${"b".repeat(64)}'`)).toThrow(/inspected once/);
    expect((await markAttachmentInspected(env, attId, "read it", ACTOR, "test")).ok).toBe(true);
    expect((await markAttachmentInspected(env, attId, "again", ACTOR, "test")).ok).toBe(false);
    expect(audit().map((a) => a.action)).toEqual(["terms_recorded", "approval_created", "attachment_added", "attachment_inspected"]);
  });
});

describe("approval is not release: the server-side sale gate", () => {
  it("refuses an owner-controlled departure with no approval (409, no Stripe session)", async () => {
    expect(await availabilityOf(OWNER_TEST)).toMatchObject({ status: "not_open", blockCode: "NOT_OWNER_APPROVED", seatCap: 0 });
    const res = await checkout(OWNER_TEST);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("NOT_OWNER_APPROVED");
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("refuses an approved but unreleased departure (409 NOT_RELEASED_FOR_SALE)", async () => {
    await approve([OWNER_TEST]);
    expect(await availabilityOf(OWNER_TEST)).toMatchObject({ status: "not_open", blockCode: "NOT_RELEASED_FOR_SALE" });
    const res = await checkout(OWNER_TEST);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("NOT_RELEASED_FOR_SALE");
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("sells only after approval AND release, and stops again on withdraw and on revoke", async () => {
    const id = await approve([OWNER_TEST]);
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test", "owner opened")).ok).toBe(true);
    expect(await availabilityOf(OWNER_TEST)).toMatchObject({ status: "available", seatCap: 10 });
    const ok = await checkout(OWNER_TEST);
    expect(ok.status).toBe(200);
    expect(stripe.createCalls).toHaveLength(1);

    expect((await withdrawDepartureFromSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(true);
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");

    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(true);
    expect((await checkout(OWNER_TEST)).status).toBe(200);

    expect((await revokeOwnerApproval(env, id, "test revoke", ACTOR, "test")).ok).toBe(true);
    const after = await checkout(OWNER_TEST);
    expect(after.status).toBe(409);
    expect(after.json.code).toBe("NOT_OWNER_APPROVED");
    expect(db.query<Json>(`SELECT status FROM departure_sale_releases WHERE departure_id = ?`, OWNER_TEST)[0].status).toBe("withdrawn");
    expect(stripe.createCalls).toHaveLength(2);
    expect(audit().map((a) => a.action)).toEqual([
      "terms_recorded",
      "approval_created",
      "departure_released",
      "departure_withdrawn",
      "departure_released",
      "departure_withdrawn",
      "approval_revoked",
    ]);
  });

  it("never sells more than the approved capacity (seats and vehicle types)", async () => {
    await approve([OWNER_TEST], { seatsPerDeparture: 6, vehicleTypes: ["minivan6"] });
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    expect(await availabilityOf(OWNER_TEST)).toMatchObject({ seatCap: 6 });
    const seven = await checkout(OWNER_TEST, 7);
    expect(seven.status).toBe(409);
    expect(seven.json.code).toBe("SOLD_OUT");
    expect((await checkout(OWNER_TEST, 6)).status).toBe(200);
    expect((await checkout(OWNER_TEST, 1)).json.code).toBe("SOLD_OUT");
    const found = findDepartureWithTour(env, OWNER_TEST)!;
    const launch = await ownerLaunchState(env, PRODUCT, OWNER_TEST);
    expect(onlineSeatCap(found.departure, launch)).toBe(6);
    expect(claimContext(found.tour, found.departure, launch).pool).toMatchObject({ minivan6: 1, sprinter10: 0, maxVehicles: 1, licensedGuides: 1 });
  });

  it("refuses a departure whose approval grants no guide (licensed guide tour)", async () => {
    await approve([OWNER_TEST], { licensedGuides: 0 });
    expect(await availabilityOf(OWNER_TEST)).toMatchObject({ blockCode: "GUIDE_NOT_CONFIRMED" });
  });

  it("lets a withdraw or revoke win over a checkout already past the sale-block check", async () => {
    const id = await approve([OWNER_TEST]);
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    const found = findDepartureWithTour(env, OWNER_TEST)!;
    const launch = await ownerLaunchState(env, PRODUCT, OWNER_TEST);
    const resources = claimContext(found.tour, found.departure, launch);
    await revokeOwnerApproval(env, id, "race", ACTOR, "test");
    const now = new Date();
    const held = await acquireSeats(env, { departureId: OWNER_TEST, bookingReference: "W2CHQ-RACE0001", seats: 2, capacity: 10, expiresAt: new Date(now.getTime() + 60_000), now, resources });
    expect(held).toBe(false);
    expect(db.query(`SELECT * FROM seat_holds`)).toHaveLength(0);
  });

  it("keeps a paid booking's seats and flags it for ops when the approval was revoked after checkout (never auto-refunds)", async () => {
    const id = await approve([OWNER_TEST]);
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    const res = await checkout(OWNER_TEST);
    await revokeOwnerApproval(env, id, "revoked mid-payment", ACTOR, "test");
    const session = stripe.complete(res.json.sessionId);
    const evt = stripe.event("checkout.session.completed", session);
    const hook = await worker.fetch(
      new Request(`${API}/api/stripe/webhook`, { method: "POST", headers: { "stripe-signature": evt.signature, "content-type": "application/json" }, body: evt.payload }),
      env,
    );
    expect(hook.status).toBe(200);
    const row = db.query<Json>(`SELECT status, payment_status, action_reason FROM bookings WHERE booking_reference = ?`, res.json.reference)[0];
    expect(row).toEqual({ status: "action_required", payment_status: "paid", action_reason: "departure_not_sellable:NOT_OWNER_APPROVED" });
    expect(db.query<Json>(`SELECT status FROM seat_holds WHERE booking_reference = ?`, res.json.reference)[0].status).toBe("paid");
    expect(stripe.refunds).toHaveLength(0);
  });

  it("refuses with bookings disabled or payments off, whatever the approval says (no session)", async () => {
    await approve([OWNER_TEST]);
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    const disabled = await checkout(OWNER_TEST, 2, makeEnv({ BOOKINGS_ENABLED: "false" }));
    expect(disabled.status).toBe(503);
    expect(disabled.json.code).toBe("BOOKINGS_DISABLED");
    const off = await checkout(OWNER_TEST, 2, makeEnv({ PAYMENTS_MODE: "off" }));
    expect(off.status).toBe(503);
    expect(off.json.code).toBe("TEST_PAYMENTS_REQUIRED");
    expect(await availabilityOf(OWNER_TEST, makeEnv({ PAYMENTS_MODE: "off" }))).toBeUndefined();
    const offReal = await availabilityOf("APT-2027-05-06", makeEnv({ PAYMENTS_MODE: "off" }));
    expect(offReal).toMatchObject({ blockCode: "BOOKINGS_CLOSED" });
    const live = await checkout(OWNER_TEST, 2, makeEnv({ PAYMENTS_MODE: "live", STRIPE_SECRET_KEY: "sk_live_x" }));
    expect(live.status).toBe(503);
    expect(live.json.code).toBe("LIVE_PAYMENTS_BLOCKED");
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("keeps the 16 real Aptera dates closed under the owner approval until each is released", async () => {
    await approve(APTERA_DEPARTURES_2027.map((d) => d.id));
    for (const d of APTERA_DEPARTURES_2027) {
      const res = await checkout(d.id, 4);
      expect(res.status).toBe(409);
      expect(res.json.code).toBe("NOT_RELEASED_FOR_SALE");
    }
    expect(stripe.createCalls).toHaveLength(0);
    // In this in-memory database only: one released date sells in Stripe TEST mode, the others stay closed.
    await releaseDepartureForSale(env, PRODUCT, "APT-2027-05-06", ACTOR, "test");
    expect((await checkout("APT-2027-05-06", 4)).status).toBe(200);
    expect((await checkout("APT-2027-05-12", 4)).json.code).toBe("NOT_RELEASED_FOR_SALE");
    expect(await availabilityOf("APT-2027-05-06")).toMatchObject({ status: "available", seatCap: 10, seatsRemaining: 6 });
  });

  it("refuses an approval for a departure of another product or a coded departure", async () => {
    const termsId = await terms();
    const base = { productId: PRODUCT, supplierName: "s", ownerName: "o", approvalDate: "2026-10-31", termsId, seatsPerDeparture: 10, maxVehicles: 1, vehicleTypes: ["minivan6"], licensedGuides: 1, englishGuides: 0, ownerStatement: "x", ownerConfirms: true };
    expect((await createOwnerApproval(env, { ...base, departureIds: ["AGT-2027-06-15"] }, ACTOR, "test")).ok).toBe(false);
    expect((await createOwnerApproval(env, { ...base, departureIds: ["TEST-2027-05-12-A"] }, ACTOR, "test")).ok).toBe(false);
    expect((await createOwnerApproval(env, { ...base, departureIds: [OWNER_TEST], ownerConfirms: false }, ACTOR, "test")).ok).toBe(false);
    expect((await createOwnerApproval(env, { ...base, departureIds: [OWNER_TEST], termsId: "missing:v9" }, ACTOR, "test")).ok).toBe(false);
  });
});

describe("admin owner-approval pages (Cloudflare Access)", () => {
  let token = "";

  beforeEach(async () => {
    const keys = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
    setAccessJwksFetcherForTests(async () => ({ keys: [{ ...jwk, kid: "k1" }] }));
    const b64 = (v: string | Uint8Array) =>
      Buffer.from(typeof v === "string" ? v : v).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    const now = Math.floor(Date.now() / 1000);
    const head = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
    const payload = b64(JSON.stringify({ iss: "https://wowatour-test.cloudflareaccess.com", aud: ["test-aud"], email: ACTOR, sub: "u1", exp: now + 600, iat: now }));
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${payload}`)));
    token = `${head}.${payload}.${b64(sig)}`;
  });

  async function admin(method: string, path: string, form?: Record<string, string | string[]>, extraHeaders: Record<string, string> = {}) {
    let bodyInit: string | undefined;
    if (form) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) for (const item of Array.isArray(v) ? v : [v]) params.append(k, item);
      bodyInit = params.toString();
    }
    const res = await worker.fetch(
      new Request(`${API}${path}`, {
        method,
        headers: { "Cf-Access-Jwt-Assertion": token, origin: API, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...extraHeaders },
        body: bodyInit,
      }),
      env,
    );
    return { status: res.status, text: await res.text(), location: res.headers.get("location") };
  }

  it("requires Access and same-origin posts", async () => {
    const anon = await worker.fetch(new Request(`${API}/admin/approvals`), env);
    expect(anon.status).toBe(403);
    const cross = await admin("POST", "/admin/approvals/terms", { supplierId: "abc", termsVersion: "v1", summary: "x" }, { origin: "https://evil.example" });
    expect(cross.status).toBe(403);
    expect(db.query(`SELECT * FROM supplier_terms`)).toHaveLength(0);
  });

  it("records terms and ONE combined approval, then needs an explicit, confirmed release per date", async () => {
    expect((await admin("POST", "/admin/approvals/terms", { supplierId: "ground-partner", termsVersion: "2027-v1", summary: "TEST", ratesJson: '{"guide": 1}', source: "owner_statement" })).status).toBe(303);
    const form = await admin("GET", "/admin/approvals/new");
    expect(form.text).toContain(SUPPLIER_BASIS_STATEMENT);
    expect(form.text).toContain(NOT_LEGAL_CLEARANCE);
    const created = await admin("POST", "/admin/approvals", {
      productId: PRODUCT,
      ownerName: "Graham Chuter",
      approvalDate: "2026-10-31",
      supplierName: "TEST supplier",
      termsId: "ground-partner:2027-v1",
      seatsPerDeparture: "10",
      maxVehicles: "1",
      vehicleTypes: ["minivan6", "sprinter10"],
      licensedGuides: "1",
      englishGuides: "0",
      ownerStatement: "Supplier agreed the dates.",
      departureIds: [OWNER_TEST, "APT-2027-05-06"],
      ownerConfirms: "yes",
    });
    expect(created.status).toBe(303);
    const page = await admin("GET", "/admin/approvals");
    expect(page.status).toBe(200);
    expect(page.text).toContain(OWNER_CONFIRMED_LABEL);
    expect(page.text).not.toMatch(/independently verified/i);
    expect(page.text).toContain("NOT_RELEASED_FOR_SALE");
    expect(page.text).not.toContain('"guide": 1');
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");

    const unconfirmed = await admin("POST", "/admin/approvals/release", { productId: PRODUCT, departureId: OWNER_TEST });
    expect(unconfirmed.status).toBe(400);
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");

    expect(page.text).toContain("Commercial confirmation (supplier basis)");
    expect(page.text).toContain(SUPPLIER_BASIS_STATEMENT);
    expect(page.text).toContain("None recorded. No supplier document has been inspected in this system.");
    expect(page.text).toContain(`Not covered by this approval. ${NOT_LEGAL_CLEARANCE}`);
    expect(page.text).toContain("Legal/safety launch gates not cleared");
    expect(page.text).not.toMatch(/documents verified|risk acceptance/i);
    expect(db.query<Json>(`SELECT supplier_basis_source FROM owner_approvals`)).toEqual([{ supplier_basis_source: "with_approval" }]);

    expect((await admin("POST", "/admin/approvals/release", { productId: PRODUCT, departureId: OWNER_TEST, confirmRelease: "yes" })).status).toBe(303);
    expect((await checkout(OWNER_TEST)).status).toBe(200);
    expect((await checkout("APT-2027-05-06", 4)).json.code).toBe("NOT_RELEASED_FOR_SALE");

    expect((await admin("POST", "/admin/approvals/withdraw", { productId: PRODUCT, departureId: OWNER_TEST })).status).toBe(303);
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");
    const actors = db.query<Json>(`SELECT DISTINCT actor, source FROM owner_approval_audit`);
    expect(actors).toEqual([{ actor: ACTOR, source: "access" }]);
  });

  it("fingerprints an uploaded copy without storing it, and revokes with a confirmed reason", async () => {
    const id = await approve([OWNER_TEST]);
    const form = new FormData();
    form.append("file", new File(["From: supplier\r\n\r\nAgreed."], "agreement.eml", { type: "message/rfc822" }));
    form.append("storageNote", "Mac private folder");
    const res = await worker.fetch(
      new Request(`${API}/admin/approvals/${id}/attachments`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": token, origin: API }, body: form }),
      env,
    );
    expect(res.status).toBe(303);
    const att = db.query<Json>(`SELECT * FROM owner_approval_attachments`)[0];
    expect(att).toMatchObject({ file_name: "agreement.eml", size_bytes: 25, inspected_at: null, storage_note: "Mac private folder" });
    expect(att.sha256).toMatch(/^[0-9a-f]{64}$/);
    const before = await admin("GET", "/admin/approvals");
    expect(before.text).not.toContain("attached copy inspected");

    expect((await admin("POST", `/admin/approvals/${id}/revoke`, { reason: "test" })).status).toBe(400);
    expect((await admin("POST", `/admin/approvals/${id}/revoke`, { reason: "test", confirmRevoke: "yes" })).status).toBe(303);
    expect(db.query<Json>(`SELECT status FROM owner_approvals WHERE id = ?`, id)[0].status).toBe("revoked");
  });

  it("launch gates page: legal gates shown as not covered by the approval, owner sign-off and withdraw only", async () => {
    await approve([OWNER_TEST]);
    const page = await admin("GET", "/admin/approvals/launch-gates");
    expect(page.status).toBe(200);
    expect(page.text).toContain(NOT_LEGAL_CLEARANCE);
    for (const g of LAUNCH_GATES) expect(page.text).toContain(g.title);
    expect(page.text).toContain("No sign-offs yet. Every gate is open.");
    expect((await worker.fetch(new Request(`${API}/admin/approvals/launch-gates`), env)).status).toBe(403);
    const form = { outcome: "cleared", summary: "Accountant confirmed TOMS treatment (ref in Drive).", signedBy: "Graham Chuter", signoffDate: "2026-10-31" };
    expect((await admin("POST", "/admin/approvals/launch-gates/vat_toms/sign-off", form)).status).toBe(400);
    expect((await admin("POST", "/admin/approvals/launch-gates/vat_toms/sign-off", { ...form, ownerConfirms: "yes" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await admin("POST", "/admin/approvals/launch-gates/waf_rate_limit/sign-off", { ...form, ownerConfirms: "yes" })).status).toBe(400);
    const ok = await admin("POST", "/admin/approvals/launch-gates/vat_toms/sign-off", { ...form, ownerConfirms: "yes" });
    expect(ok.status).toBe(303);
    expect(ok.location).toContain("notice=gate_signed");
    const id = db.query<Json>(`SELECT id, source, recorded_by FROM launch_gate_signoffs`)[0];
    expect(id).toMatchObject({ source: "access", recorded_by: ACTOR });
    const approvals = await admin("GET", "/admin/approvals");
    expect(approvals.text).toContain("Supplier insurance");
    expect(approvals.text).not.toMatch(/VAT[^<]*\(open\)/);
    expect((await admin("POST", `/admin/approvals/launch-gates/signoffs/${id.id}/withdraw`, { reason: "x" })).status).toBe(400);
    expect((await admin("POST", `/admin/approvals/launch-gates/signoffs/${id.id}/withdraw`, { reason: "x", confirmWithdraw: "yes" })).status).toBe(303);
    expect(db.query<Json>(`SELECT status FROM launch_gate_signoffs`)[0].status).toBe("withdrawn");
  });

  it("an approval from before 0015 shows MISSING and a confirm-once form that records the statement", async () => {
    const id = legacyDatabase([OWNER_TEST]);
    const page = await admin("GET", "/admin/approvals");
    expect(page.text).toContain("MISSING: this approval was recorded before the supplier basis statement existed");
    expect(page.text).toContain(`/admin/approvals/${id}/supplier-basis`);
    expect((await admin("POST", `/admin/approvals/${id}/supplier-basis`, { ownerName: "Graham Chuter" })).status).toBe(400);
    expect((await admin("POST", `/admin/approvals/${id}/supplier-basis`, { ownerName: "Graham Chuter", ownerConfirms: "yes" })).status).toBe(303);
    const after = await admin("GET", "/admin/approvals");
    expect(after.text).toContain("added to this approval");
    expect(after.text).not.toContain(`/admin/approvals/${id}/supplier-basis`);
    expect((await admin("POST", `/admin/approvals/${id}/supplier-basis`, { ownerName: "Graham Chuter", ownerConfirms: "yes" })).status).toBe(409);
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");
  });

  it("email test: Access only, refuses sink delivery, sends one message to info@wowatour.com only, then waits 10 minutes", async () => {
    const anon = await worker.fetch(new Request(`${API}/admin/email-test`, { method: "POST" }), env);
    expect(anon.status).toBe(403);
    const sink = await admin("POST", "/admin/email-test", { confirmSend: "yes" });
    expect(sink.status).toBe(409);
    expect(sink.text).toContain("sink");

    const sent: Json[] = [];
    env = makeEnv({
      STAGING_TEST_DEPARTURES: "disabled",
      PAYMENTS_MODE: "off",
      EMAIL_DELIVERY: "cloudflare",
      EMAIL_FROM: "bookings@chaniashoreexcursions.com",
      OPS_ALERT_EMAIL: "someone-else@example.com",
      EMAIL: { send: async (m: Json) => (sent.push(m), { messageId: "msg-1" }) },
    });
    const page = await admin("GET", "/admin/email-test");
    expect(page.status).toBe(200);
    expect(page.text).toContain("PRODUCTION");
    expect((await admin("POST", "/admin/email-test", {})).status).toBe(400);
    expect((await admin("POST", "/admin/email-test", { confirmSend: "yes" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(sent).toHaveLength(0);

    const ok = await admin("POST", "/admin/email-test", { confirmSend: "yes" });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("Accepted by the provider");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("info@wowatour.com");
    expect(sent[0]!.subject).toMatch(/^\[Chania bookings PRODUCTION\] Email delivery test EMAILTEST-[0-9a-f]{8}$/);
    expect(db.query<Json>(`SELECT action_type, result, source, actor FROM operator_audit_log`)).toEqual([{ action_type: "email_test", result: "sent", source: "access", actor: ACTOR }]);

    const again = await admin("POST", "/admin/email-test", { confirmSend: "yes" });
    expect(again.status).toBe(429);
    db.sqlite.exec(`UPDATE email_outbox SET created_at = '${new Date(Date.now() - 11 * 60 * 1000).toISOString()}'`);
    expect((await admin("POST", "/admin/email-test", { confirmSend: "yes" })).status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(db.query(`SELECT * FROM bookings`)).toHaveLength(0);
  });
});

describe("combined owner approval: one owner step records the supplier basis (migration 0015)", () => {
  it("records the exact statement with the approval, and that satisfies the supplier basis for a release", async () => {
    const id = await approve([OWNER_TEST]);
    expect(db.query<Json>(`SELECT supplier_basis, supplier_basis_confirmed_by, supplier_basis_source FROM owner_approvals`)[0]).toEqual({
      supplier_basis: SUPPLIER_BASIS_STATEMENT,
      supplier_basis_confirmed_by: "Graham Chuter",
      supplier_basis_source: "with_approval",
    });
    expect(SUPPLIER_BASIS_STATEMENT).toBe(
      "Owner confirms supplier availability, guide arrangements and commercial terms from correspondence retained externally. Supporting supplier insurance/licensing documents have not been independently inspected unless separately recorded.",
    );
    expect(cli.SUPPLIER_BASIS_STATEMENT).toBe(SUPPLIER_BASIS_STATEMENT);
    expect(await supplierBasis(env, id)).toMatchObject({ kind: "owner_confirmed", confirmedBy: "Graham Chuter", inspectedFiles: 0 });
    expect(audit().filter((a) => a.action === "approval_created")[0].detail).toContain("supplier basis statement confirmed");
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(true);
    expect((await checkout(OWNER_TEST)).status).toBe(200);
  });

  it("refuses an approval without the statement or with other wording, and never edits it afterwards", async () => {
    const id = await approve([OWNER_TEST]);
    const insert = (basisCols: string, basisVals: string) =>
      db.sqlite.exec(
        `INSERT INTO owner_approvals (id, product_id, supplier_id, supplier_name, owner_name, approval_date, label, terms_id, seats_per_departure, max_vehicles, vehicle_types_json, owner_statement, created_by, created_at${basisCols})
         VALUES ('Y', '${PRODUCT}', 's', 's', 'o', '2026-10-31', '${OWNER_CONFIRMED_LABEL}', 'test-supplier:v1', 10, 1, '[]', 'x', 'x', 'x'${basisVals})`,
      );
    expect(() => insert("", "")).toThrow(/must record the supplier basis statement/);
    const cols = ", supplier_basis, supplier_basis_confirmed_by, supplier_basis_confirmed_at, supplier_basis_source";
    expect(() => insert(cols, ", 'Supplier documents verified', 'o', 'x', 'with_approval'")).toThrow(/CHECK constraint/);
    expect(() => insert(cols, `, '${SUPPLIER_BASIS_STATEMENT}', 'o', 'x', 'added_to_existing_approval'`)).toThrow(/must record the supplier basis statement/);
    expect(() => db.sqlite.exec(`UPDATE owner_approvals SET supplier_basis = NULL WHERE id = '${id}'`)).toThrow(/only be revoked, or given the supplier basis statement once/);
    expect(() => db.sqlite.exec(`UPDATE owner_approvals SET supplier_basis_confirmed_by = 'someone else' WHERE id = '${id}'`)).toThrow(/only be revoked/);
    expect((await confirmSupplierBasis(env, id, { ownerName: "Graham Chuter", ownerConfirms: true }, ACTOR)).ok).toBe(false);
    expect((await createOwnerApproval(env, { productId: PRODUCT, ownerConfirms: false } as never, ACTOR, "test")).ok).toBe(false);
  });

  it("never records a supplier document as inspected unless an inspection is recorded", async () => {
    const id = await approve([OWNER_TEST]);
    expect(db.query(`SELECT * FROM owner_approval_attachments`)).toHaveLength(0);
    const added = await addApprovalAttachment(env, id, { fileName: "insurance.pdf", sha256: "f".repeat(64), sizeBytes: 5, storageNote: "Mac" }, ACTOR, "test");
    expect(db.query<Json>(`SELECT inspected_at, inspected_by FROM owner_approval_attachments`)).toEqual([{ inspected_at: null, inspected_by: null }]);
    expect(await supplierBasis(env, id)).toMatchObject({ kind: "owner_confirmed", inspectedFiles: 0 });
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    expect(db.query<Json>(`SELECT COUNT(*) AS n FROM owner_approval_attachments WHERE inspected_at IS NOT NULL`)[0].n).toBe(0);
    await markAttachmentInspected(env, added.ok ? added.id : "", "read the insurance certificate", ACTOR, "test");
    expect(await supplierBasis(env, id)).toMatchObject({ kind: "owner_confirmed", inspectedFiles: 1 });
  });

  it("does not clear the legal and safety launch gates: they stay open until their own owner sign-off", async () => {
    await approve(APTERA_DEPARTURES_2027.map((d) => d.id));
    await releaseDepartureForSale(env, PRODUCT, "APT-2027-05-06", ACTOR, "test");
    const states = await launchGateStates(env);
    expect(states.map((s) => [s.gate.key, s.gate.kind, s.signoff])).toEqual([
      ["supplier_due_diligence", "legal_safety", null],
      ["vat_toms", "legal_safety", null],
      ["operating_licensing_liability", "legal_safety", null],
      ["waf_rate_limit", "technical", null],
      ["production_email_received", "technical", null],
    ]);
    expect(db.query(`SELECT * FROM launch_gate_signoffs`)).toHaveLength(0);
    expect([...cli.LEGAL_GATES, ...cli.ATTESTATION_GATES]).toEqual(LAUNCH_GATES.map((g) => g.key));
  });

  it("keeps launch gate sign-offs append-only: technical gates only attested, withdraw once, never delete or edit", async () => {
    expect((await recordGateSignoff(env, { ...gateInput("vat_toms", "cleared"), ownerConfirms: false }, ACTOR, "test")).ok).toBe(false);
    expect((await recordGateSignoff(env, gateInput("vat_toms", "attested"), ACTOR, "test")).ok).toBe(false);
    expect((await recordGateSignoff(env, gateInput("waf_rate_limit", "cleared"), ACTOR, "test")).ok).toBe(false);
    expect((await recordGateSignoff(env, gateInput("no_such_gate", "cleared"), ACTOR, "test")).ok).toBe(false);
    expect((await recordGateSignoff(env, { ...gateInput("vat_toms", "cleared"), signoffDate: "31/10/2026" }, ACTOR, "test")).ok).toBe(false);
    const vat = await recordGateSignoff(env, gateInput("vat_toms", "owner_accepts_risk"), ACTOR, "test");
    const waf = await recordGateSignoff(env, gateInput("waf_rate_limit", "attested"), ACTOR, "test");
    expect(vat.ok && waf.ok).toBe(true);
    const states = Object.fromEntries((await launchGateStates(env)).map((s) => [s.gate.key, s.signoff?.outcome ?? null]));
    expect(states).toMatchObject({ vat_toms: "owner_accepts_risk", waf_rate_limit: "attested", operating_licensing_liability: null });
    expect(() => db.sqlite.exec(`DELETE FROM launch_gate_signoffs`)).toThrow(/never deleted/);
    expect(() => db.sqlite.exec(`UPDATE launch_gate_signoffs SET outcome = 'cleared'`)).toThrow(/only be withdrawn/);
    expect(() =>
      db.sqlite.exec(
        `INSERT INTO launch_gate_signoffs (id, gate, outcome, summary, signed_by, signoff_date, recorded_by, source, recorded_at) VALUES ('LG-x', 'production_email_received', 'cleared', 'x', 'x', '2026-10-31', 'x', 'test', 'x')`,
      ),
    ).toThrow(/CHECK constraint/);
    const vatId = vat.ok ? vat.id : "";
    expect((await withdrawGateSignoff(env, vatId, "", ACTOR)).ok).toBe(false);
    expect((await withdrawGateSignoff(env, vatId, "adviser said otherwise", ACTOR)).ok).toBe(true);
    expect((await withdrawGateSignoff(env, vatId, "again", ACTOR)).ok).toBe(false);
    expect(() => db.sqlite.exec(`UPDATE launch_gate_signoffs SET status = 'active', withdrawn_by = NULL WHERE id = '${vatId}'`)).toThrow(/only be withdrawn/);
    expect((await launchGateStates(env)).find((s) => s.gate.key === "vat_toms")!.signoff).toBeNull();
  });

  it("still needs a release per date, and a revoke takes every date off sale", async () => {
    const id = await approve([OWNER_TEST, "APT-2027-05-06"]);
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");
    expect((await availabilityOf("APT-2027-05-06")).blockCode).toBe("NOT_RELEASED_FOR_SALE");
    expect(db.query(`SELECT * FROM departure_sale_releases`)).toHaveLength(0);
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    expect((await checkout(OWNER_TEST)).status).toBe(200);
    expect((await ownerLaunchState(env, PRODUCT, "APT-2027-05-06")).released).toBe(false);
    expect((await revokeOwnerApproval(env, id, "supplier withdrew", ACTOR, "test")).ok).toBe(true);
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_OWNER_APPROVED");
    expect(await ownerLaunchState(env, PRODUCT, OWNER_TEST)).toEqual({ grant: null, released: false });
    expect(db.query<Json>(`SELECT status FROM departure_sale_releases`)).toEqual([{ status: "withdrawn" }]);
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(false);
    expect(db.query<Json>(`SELECT supplier_basis FROM owner_approvals`)[0].supplier_basis).toBe(SUPPLIER_BASIS_STATEMENT);
  });

  it("an approval from before 0015 needs the statement once; old risk acceptances are kept but no longer count", async () => {
    const id = legacyDatabase([OWNER_TEST]);
    expect(db.query<Json>(`SELECT id, status FROM retired_owner_risk_acceptances`)).toEqual([{ id: "RA-old", status: "active" }]);
    expect(db.query(`SELECT name FROM sqlite_master WHERE name = 'owner_risk_acceptances'`)).toHaveLength(0);
    expect(() => db.sqlite.exec(`UPDATE retired_owner_risk_acceptances SET status = 'withdrawn'`)).toThrow(/retired/);
    expect(() =>
      db.sqlite.exec(
        `INSERT INTO retired_owner_risk_acceptances (id, approval_id, product_id, risk, label, missing_items, owner_statement, accepted_by, acceptance_date, recorded_by, source, recorded_at)
         VALUES ('RA-new', '${id}', '${PRODUCT}', 'supplier_documents', '${OLD_RISK_LABEL}', 'x', 'x', 'x', '2026-10-31', 'x', 'test', 'x')`,
      ),
    ).toThrow(/retired/);
    expect(await supplierBasis(env, id)).toEqual({ kind: "missing" });
    expect(await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).toEqual({ ok: false, status: 409, message: SUPPLIER_BASIS_MISSING });
    expect(() =>
      db.sqlite.exec(`INSERT INTO departure_sale_releases (product_id, departure_id, status, approval_id, changed_by, changed_at) VALUES ('${PRODUCT}', '${OWNER_TEST}', 'released', '${id}', 'x', 'x')`),
    ).toThrow(/supplier basis statement on the approval or an inspected supplier document/);

    expect((await confirmSupplierBasis(env, id, { ownerName: "Graham Chuter", ownerConfirms: false }, ACTOR)).ok).toBe(false);
    expect((await confirmSupplierBasis(env, id, { ownerName: "", ownerConfirms: true }, ACTOR)).ok).toBe(false);
    expect((await confirmSupplierBasis(env, id, { ownerName: "Graham Chuter", ownerConfirms: true }, ACTOR)).ok).toBe(true);
    expect(db.query<Json>(`SELECT supplier_basis, supplier_basis_confirmed_by, supplier_basis_source FROM owner_approvals`)[0]).toEqual({
      supplier_basis: SUPPLIER_BASIS_STATEMENT,
      supplier_basis_confirmed_by: `Graham Chuter (recorded by ${ACTOR})`,
      supplier_basis_source: "added_to_existing_approval",
    });
    expect((await confirmSupplierBasis(env, id, { ownerName: "Graham Chuter", ownerConfirms: true }, ACTOR)).ok).toBe(false);
    expect(() => db.sqlite.exec(`UPDATE owner_approvals SET supplier_basis_confirmed_at = 'x' WHERE id = '${id}'`)).toThrow(/only be revoked/);
    expect(await ownerLaunchState(env, PRODUCT, OWNER_TEST)).toMatchObject({ released: false });
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(true);
    expect((await checkout(OWNER_TEST)).status).toBe(200);
  });

  it("an older approval with an inspected attachment can be released; an uninspected one is not enough", async () => {
    const id = legacyDatabase([OWNER_TEST]);
    const added = await addApprovalAttachment(env, id, { fileName: "terms.pdf", sha256: "d".repeat(64), sizeBytes: 5, storageNote: "Mac" }, ACTOR, "test");
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(false);
    await markAttachmentInspected(env, added.ok ? added.id : "", "read", ACTOR, "test");
    expect(await supplierBasis(env, id)).toEqual({ kind: "inspected", inspectedFiles: 1 });
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(true);
  });

  it("generates confirm-basis and launch-gate SQL that obeys the same rules", async () => {
    const id = legacyDatabase([OWNER_TEST]);
    db.sqlite.exec(releaseSql({ product: PRODUCT, departure: OWNER_TEST, by: "x", at: "2026-10-31T08:00:00.000Z" }));
    expect((await ownerLaunchState(env, PRODUCT, OWNER_TEST)).released).toBe(false);
    const confirm = confirmBasisSql({ approval: id, owner: "Graham Chuter (owner brief 2026-10-31 08:54 UTC)", by: "release agent", at: "2026-10-31T09:00:00.000Z" });
    db.sqlite.exec(confirm);
    db.sqlite.exec(confirm);
    expect(db.query<Json>(`SELECT supplier_basis_source, supplier_basis_confirmed_at FROM owner_approvals`)).toEqual([
      { supplier_basis_source: "added_to_existing_approval", supplier_basis_confirmed_at: "2026-10-31T09:00:00.000Z" },
    ]);
    expect((await ownerLaunchState(env, PRODUCT, OWNER_TEST)).released).toBe(false);
    db.sqlite.exec(releaseSql({ product: PRODUCT, departure: OWNER_TEST, by: "x", at: "2026-10-31T09:10:00.000Z" }));
    expect((await ownerLaunchState(env, PRODUCT, OWNER_TEST)).released).toBe(true);

    const signoff = gateSignoffSql({ gate: "production_email_received", outcome: "attested", summary: "EMAILTEST-x received", owner: "Graham Chuter", date: "2026-11-01", by: "x", at: "t1", id: "LG-sql-1" });
    db.sqlite.exec(signoff);
    db.sqlite.exec(signoff);
    expect(db.query<Json>(`SELECT gate, outcome, status, source FROM launch_gate_signoffs`)).toEqual([{ gate: "production_email_received", outcome: "attested", status: "active", source: "seed_sql" }]);
    db.sqlite.exec(gateWithdrawSql({ signoff: "LG-sql-1", reason: "wrong", by: "x", at: "t2" }));
    expect(db.query<Json>(`SELECT status FROM launch_gate_signoffs`)[0].status).toBe("withdrawn");
    expect(() => gateSignoffSql({ gate: "vat_toms", outcome: "attested", summary: "x", owner: "G", date: "2026-11-01", by: "x", at: "t" })).toThrow(/outcome/);
    expect(() => gateSignoffSql({ gate: "waf_rate_limit", outcome: "cleared", summary: "x", owner: "G", date: "2026-11-01", by: "x", at: "t" })).toThrow(/outcome/);
    expect(() => gateSignoffSql({ gate: "vat_toms", outcome: "cleared", summary: "x", owner: "G", date: "31/10/2026", by: "x", at: "t" })).toThrow(/YYYY-MM-DD/);
    expect(() => gateSignoffSql({ gate: "nope", outcome: "cleared", summary: "x", owner: "G", date: "2026-11-01", by: "x", at: "t" })).toThrow(/--gate/);
  });
});

describe("release day: going live cannot open a date by itself", () => {
  it("in the live runtime, an approved date with a supplier basis stays closed until its own release", async () => {
    const id = await approve(APTERA_DEPARTURES_2027.map((d) => d.id));
    const scheduled = scheduledProduct(env, PRODUCT)!;
    for (const d of APTERA_DEPARTURES_2027) {
      const launch = await ownerLaunchState(env, PRODUCT, d.id);
      expect(launch).toMatchObject({ released: false, grant: { approvalId: id } });
      const block = departureSaleBlock({ departure: d, commercials: scheduled.commercials, runtime: "live", now: new Date(), ownerLaunch: launch });
      expect(block?.code).toBe("NOT_RELEASED_FOR_SALE");
    }
    const live = makeEnv({ PAYMENTS_MODE: "live", BOOKINGS_ENABLED: "true", STAGING_TEST_DEPARTURES: "disabled", STRIPE_SECRET_KEY: "rk_live_unit_only" });
    for (const d of APTERA_DEPARTURES_2027) {
      const res = await checkout(d.id, 4, live);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    const found = findDepartureWithTour(env, "APT-2027-05-06")!;
    const launch = await ownerLaunchState(env, PRODUCT, "APT-2027-05-06");
    const now = new Date();
    const held = await acquireSeats(env, {
      departureId: "APT-2027-05-06",
      bookingReference: "W2CHQ-NORELEASE",
      seats: 2,
      capacity: 10,
      expiresAt: new Date(now.getTime() + 60_000),
      now,
      resources: claimContext(found.tour, found.departure, launch),
    });
    expect(held).toBe(false);
    expect(db.query(`SELECT * FROM seat_holds`)).toHaveLength(0);
    expect(db.query(`SELECT * FROM departure_sale_releases`)).toHaveLength(0);
    expect(stripe.createCalls).toHaveLength(0);
  });
});

describe("seed SQL (scripts/owner-approval.mjs)", () => {
  const economics = { currency: "EUR", vehicles: { minivan6: { vehicle: 11 }, sprinter10: { vehicle: 12 }, sprinter19: { vehicle: 13 } }, guidePerDeparture: 14 };
  const config = {
    approvalId: "OA-APTERA-2027-V1",
    productId: PRODUCT,
    supplier: { id: "ground-partner", name: "Ground Partner" },
    owner: "Graham Chuter",
    approvalDate: "2026-10-31",
    terms: { version: "aptera-2027-v1", summary: "Transport per vehicle size and one licensed guide per departure.", source: "owner_statement" },
    capacity: { seatsPerDeparture: 10, maxVehicles: 1, vehicleTypes: ["minivan6", "sprinter10"], licensedGuides: 1, englishGuides: 0 },
    ownerStatement: "Owner's statement, it's quoted.",
    departures: APTERA_DEPARTURES_2027.map((d) => d.id),
  };

  it("seeds the labelled approval for the 16 dates, idempotently, without releasing anything", async () => {
    const sql = seedSql(config, ratesFromEconomics(economics), { by: "release agent on owner instruction", at: "2026-10-31T08:00:00.000Z" });
    db.sqlite.exec(sql);
    db.sqlite.exec(sql);
    const approval = db.query<Json>(`SELECT * FROM owner_approvals`);
    expect(approval).toHaveLength(1);
    expect(approval[0]).toMatchObject({
      label: OWNER_CONFIRMED_LABEL,
      owner_name: "Graham Chuter",
      approval_date: "2026-10-31",
      status: "active",
      seats_per_departure: 10,
      supplier_basis: SUPPLIER_BASIS_STATEMENT,
      supplier_basis_confirmed_by: "Graham Chuter",
      supplier_basis_source: "with_approval",
    });
    expect(db.query(`SELECT * FROM launch_gate_signoffs`)).toHaveLength(0);
    expect(db.query(`SELECT * FROM owner_approval_departures`)).toHaveLength(16);
    expect(db.query(`SELECT * FROM departure_sale_releases`)).toHaveLength(0);
    expect(JSON.parse(db.query<Json>(`SELECT rates_json FROM supplier_terms`)[0].rates_json)).toEqual({
      currency: "EUR",
      transportPerDeparture: { minivan6: 11, sprinter10: 12, sprinter19: 13 },
      licensedGuidePerDeparture: 14,
    });
    expect(audit().map((a) => [a.action, a.source])).toEqual([
      ["terms_recorded", "seed_sql"],
      ["approval_created", "seed_sql"],
    ]);
    for (const d of APTERA_DEPARTURES_2027) expect((await checkout(d.id, 4)).json.code).toBe("NOT_RELEASED_FOR_SALE");
  });

  it("generates release, revoke and attachment SQL that obeys the same rules", async () => {
    db.sqlite.exec(seedSql(config, ratesFromEconomics(economics), { by: "x", at: "2026-10-31T08:00:00.000Z" }));
    expect((await ownerLaunchState(env, PRODUCT, "APT-2027-05-06")).released).toBe(false);
    db.sqlite.exec(releaseSql({ product: PRODUCT, departure: "APT-2027-05-06", by: "x", at: "2026-10-31T09:00:00.000Z" }));
    expect((await ownerLaunchState(env, PRODUCT, "APT-2027-05-06")).released).toBe(true);
    db.sqlite.exec(releaseSql({ product: PRODUCT, departure: OWNER_TEST, by: "x", at: "2026-10-31T09:00:00.000Z" }));
    expect(db.query(`SELECT * FROM departure_sale_releases WHERE departure_id = ?`, OWNER_TEST)).toHaveLength(0);
    const files = [{ fileName: "a.eml", sha256: "c".repeat(64), sizeBytes: 3 }];
    const attach = attachSql({ approval: "OA-APTERA-2027-V1", files, by: "x", inspectedBy: null, storageNote: "Mac", at: "2026-10-31T09:30:00.000Z" });
    db.sqlite.exec(attach);
    db.sqlite.exec(attach);
    expect(db.query(`SELECT * FROM owner_approval_attachments`)).toHaveLength(1);
    db.sqlite.exec(revokeSql({ approval: "OA-APTERA-2027-V1", reason: "test", by: "x", at: "2026-10-31T10:00:00.000Z" }));
    expect(await ownerLaunchState(env, PRODUCT, "APT-2027-05-06")).toEqual({ grant: null, released: false });
    expect(audit().map((a) => a.action)).toEqual(["terms_recorded", "approval_created", "departure_released", "attachment_added", "departure_withdrawn", "approval_revoked"]);
  });

  it("refuses incomplete private economics", () => {
    expect(() => ratesFromEconomics({ currency: "EUR", vehicles: {}, guidePerDeparture: 1 })).toThrow(/missing/);
  });
});
