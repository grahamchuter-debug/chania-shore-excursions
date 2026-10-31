import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { setStripeFactoryForTests } from "../src/stripe";
import { setAccessJwksFetcherForTests } from "../src/access-auth";
import {
  addApprovalAttachment,
  createOwnerApproval,
  markAttachmentInspected,
  ownerLaunchState,
  recordRiskAcceptance,
  recordSupplierTerms,
  releaseDepartureForSale,
  revokeOwnerApproval,
  SUPPLIER_BASIS_MISSING,
  withdrawDepartureFromSale,
  withdrawRiskAcceptance,
} from "../src/owner-approvals";
import { acquireSeats } from "../src/inventory";
import { claimContext, findDepartureWithTour, scheduledProduct } from "../src/catalogue";
import { departureSaleBlock } from "../../../shared/world-booking/departures";
import { APTERA_DEPARTURES_2027 } from "../../../shared/destinations/chania-departures";
import { OWNER_CONFIRMED_LABEL, RISK_ACCEPTED_LABEL, onlineSeatCap } from "../../../shared/world-booking/owner-approval";
// @ts-expect-error -- plain ESM script without type declarations
import { seedSql, releaseSql, revokeSql, attachSql, riskAcceptSql, riskWithdrawSql, ratesFromEconomics } from "../../../scripts/owner-approval.mjs";
import { createFakeStripe, TEST_WEBHOOK_SECRET, type FakeStripe } from "./fake-stripe";
import { createSqliteD1, type SqliteD1 } from "./sqlite-d1";

const PRODUCT = "ancient-aptera-chania-old-town";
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

async function acceptRisk(approvalId: string) {
  const r = await recordRiskAcceptance(
    env,
    { approvalId, acceptedBy: "Graham Chuter", acceptanceDate: "2026-10-31", missingItems: "TEST: written terms", ownerStatement: "TEST acceptance", ownerAccepts: true },
    ACTOR,
    "test",
  );
  if (!r.ok) throw new Error(r.message);
  return r.id;
}

/** Approval plus, unless `basis: "none"`, an owner risk acceptance so that its dates can be released. */
async function approve(departureIds: string[], overrides: Record<string, unknown> = {}, { basis = "risk" }: { basis?: "risk" | "none" } = {}) {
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
  if (basis === "risk") await acceptRisk(r.id);
  return r.id;
}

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
        `INSERT INTO owner_approvals (id, product_id, supplier_id, supplier_name, owner_name, approval_date, label, terms_id, seats_per_departure, max_vehicles, vehicle_types_json, owner_statement, created_by, created_at)
         VALUES ('X', 'p', 's', 's', 'o', '2026-10-31', 'Independently verified', 'test-supplier:v1', 10, 1, '[]', 'x', 'x', 'x')`,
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

  it("records terms and an approval, then needs an explicit, confirmed release per date", async () => {
    expect((await admin("POST", "/admin/approvals/terms", { supplierId: "ground-partner", termsVersion: "2027-v1", summary: "TEST", ratesJson: '{"guide": 1}', source: "owner_statement" })).status).toBe(303);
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

    expect(page.text).toContain("MISSING: no inspected supplier document and no owner risk acceptance");
    const noBasis = await admin("POST", "/admin/approvals/release", { productId: PRODUCT, departureId: OWNER_TEST, confirmRelease: "yes" });
    expect(noBasis.status).toBe(409);
    expect(noBasis.text).toContain("no owner risk acceptance");
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");

    const approvalId = db.query<Json>(`SELECT id FROM owner_approvals`)[0].id as string;
    const riskForm = { acceptedBy: "Graham Chuter", acceptanceDate: "2026-10-31", missingItems: "Written rate confirmation", ownerStatement: "Long-standing supplier; terms agreed by phone." };
    expect((await admin("POST", `/admin/approvals/${approvalId}/risk-acceptance`, riskForm)).status).toBe(400);
    expect((await admin("POST", `/admin/approvals/${approvalId}/risk-acceptance`, { ...riskForm, ownerAccepts: "yes" })).status).toBe(303);
    const withRisk = await admin("GET", "/admin/approvals");
    expect(withRisk.text).toContain(RISK_ACCEPTED_LABEL);
    expect(withRisk.text).not.toMatch(/independently verified|documents verified/i);

    expect((await admin("POST", "/admin/approvals/release", { productId: PRODUCT, departureId: OWNER_TEST, confirmRelease: "yes" })).status).toBe(303);
    expect((await checkout(OWNER_TEST)).status).toBe(200);
    expect((await checkout("APT-2027-05-06", 4)).json.code).toBe("NOT_RELEASED_FOR_SALE");

    expect((await admin("POST", "/admin/approvals/withdraw", { productId: PRODUCT, departureId: OWNER_TEST })).status).toBe(303);
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");
    const actors = db.query<Json>(`SELECT DISTINCT actor, source FROM owner_approval_audit`);
    expect(actors).toEqual([{ actor: ACTOR, source: "access" }]);
  });

  it("fingerprints an uploaded copy without storing it, and revokes with a confirmed reason", async () => {
    const id = await approve([OWNER_TEST], {}, { basis: "none" });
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

describe("supplier basis for a release: inspected document OR owner risk acceptance (migration 0014)", () => {
  it("refuses a release without a basis, in the database and in the Worker", async () => {
    const id = await approve([OWNER_TEST], {}, { basis: "none" });
    expect(() =>
      db.sqlite.exec(`INSERT INTO departure_sale_releases (product_id, departure_id, status, approval_id, changed_by, changed_at) VALUES ('${PRODUCT}', '${OWNER_TEST}', 'released', '${id}', 'x', 'x')`),
    ).toThrow(/supplier document or an owner risk acceptance/);
    const r = await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    expect(r).toEqual({ ok: false, status: 409, message: SUPPLIER_BASIS_MISSING });
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");
    expect(audit().map((a) => a.action)).not.toContain("departure_released");
  });

  it("accepts an inspected attachment as the basis; an uninspected one is not enough", async () => {
    const id = await approve([OWNER_TEST], {}, { basis: "none" });
    const added = await addApprovalAttachment(env, id, { fileName: "terms.pdf", sha256: "d".repeat(64), sizeBytes: 5, storageNote: "Mac" }, ACTOR, "test");
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(false);
    await markAttachmentInspected(env, added.ok ? added.id : "", "read", ACTOR, "test");
    expect((await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test")).ok).toBe(true);
    expect((await checkout(OWNER_TEST)).status).toBe(200);
  });

  it("keeps risk acceptances labelled and append-only: withdraw once, never delete, never edit", async () => {
    const id = await approve([OWNER_TEST], {}, { basis: "none" });
    const ra = await acceptRisk(id);
    const row = db.query<Json>(`SELECT * FROM owner_risk_acceptances`)[0];
    expect(row).toMatchObject({ id: ra, approval_id: id, label: RISK_ACCEPTED_LABEL, accepted_by: "Graham Chuter", recorded_by: ACTOR, source: "test", status: "active" });
    expect(() => db.sqlite.exec(`DELETE FROM owner_risk_acceptances`)).toThrow(/never deleted/);
    expect(() => db.sqlite.exec(`UPDATE owner_risk_acceptances SET missing_items = 'none'`)).toThrow(/only be withdrawn/);
    expect(() =>
      db.sqlite.exec(
        `INSERT INTO owner_risk_acceptances (id, approval_id, product_id, risk, label, missing_items, owner_statement, accepted_by, acceptance_date, recorded_by, source, recorded_at)
         VALUES ('RA-x', '${id}', '${PRODUCT}', 'supplier_documents', 'Supplier documents verified', 'x', 'x', 'x', '2026-10-31', 'x', 'test', 'x')`,
      ),
    ).toThrow(/CHECK constraint/);
    expect((await recordRiskAcceptance(env, { approvalId: id, acceptedBy: "G", acceptanceDate: "2026-10-31", missingItems: "x", ownerStatement: "x", ownerAccepts: false }, ACTOR, "test")).ok).toBe(false);
    expect((await withdrawRiskAcceptance(env, ra, "", ACTOR, "test")).ok).toBe(false);
    expect((await withdrawRiskAcceptance(env, ra, "documents received", ACTOR, "test")).ok).toBe(true);
    expect((await withdrawRiskAcceptance(env, ra, "again", ACTOR, "test")).ok).toBe(false);
    expect(() => db.sqlite.exec(`UPDATE owner_risk_acceptances SET status = 'active', withdrawn_by = NULL`)).toThrow(/only be withdrawn/);
    await revokeOwnerApproval(env, id, "revoked", ACTOR, "test");
    expect((await recordRiskAcceptance(env, { approvalId: id, acceptedBy: "G", acceptanceDate: "2026-10-31", missingItems: "x", ownerStatement: "x", ownerAccepts: true }, ACTOR, "test")).ok).toBe(false);
    expect(() =>
      db.sqlite.exec(
        `INSERT INTO owner_risk_acceptances (id, approval_id, product_id, risk, label, missing_items, owner_statement, accepted_by, acceptance_date, recorded_by, source, recorded_at)
         VALUES ('RA-y', '${id}', '${PRODUCT}', 'supplier_documents', '${RISK_ACCEPTED_LABEL}', 'x', 'x', 'x', '2026-10-31', 'x', 'test', 'x')`,
      ),
    ).toThrow(/active owner approval/);
  });

  it("withdrawing the only basis takes its released dates off sale; an inspected document keeps them on", async () => {
    const id = await approve([OWNER_TEST], {}, { basis: "none" });
    const ra = await acceptRisk(id);
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    expect((await checkout(OWNER_TEST)).status).toBe(200);
    await withdrawRiskAcceptance(env, ra, "changed my mind", ACTOR, "test");
    expect((await checkout(OWNER_TEST)).json.code).toBe("NOT_RELEASED_FOR_SALE");
    expect(db.query<Json>(`SELECT status, reason FROM departure_sale_releases`)[0]).toEqual({ status: "withdrawn", reason: "risk acceptance withdrawn: changed my mind" });
    expect(audit().filter((a) => a.action === "departure_withdrawn").map((a) => a.detail)).toEqual(["owner risk acceptance withdrawn"]);

    const ra2 = await acceptRisk(id);
    const added = await addApprovalAttachment(env, id, { fileName: "terms.pdf", sha256: "e".repeat(64), sizeBytes: 5, storageNote: "Mac" }, ACTOR, "test");
    await markAttachmentInspected(env, added.ok ? added.id : "", "read", ACTOR, "test");
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    await withdrawRiskAcceptance(env, ra2, "document now inspected", ACTOR, "test");
    expect((await checkout(OWNER_TEST)).status).toBe(200);
  });

  it("generates risk-withdraw SQL that also takes unsupported releases off sale", async () => {
    const id = await approve([OWNER_TEST], {}, { basis: "none" });
    db.sqlite.exec(riskAcceptSql({ approval: id, owner: "Graham Chuter", date: "2026-10-31", missing: "terms", statement: "ok", by: "x", at: "2026-10-31T08:00:00.000Z", id: "RA-sql-1" }));
    await releaseDepartureForSale(env, PRODUCT, OWNER_TEST, ACTOR, "test");
    db.sqlite.exec(riskWithdrawSql({ acceptance: "RA-sql-1", reason: "test", by: "x", at: "2026-10-31T09:00:00.000Z" }));
    expect(db.query<Json>(`SELECT status FROM owner_risk_acceptances`)[0].status).toBe("withdrawn");
    expect((await ownerLaunchState(env, PRODUCT, OWNER_TEST)).released).toBe(false);
    expect(() => riskAcceptSql({ approval: id, owner: "G", date: "31/10/2026", missing: "x", statement: "x", by: "x", at: "t" })).toThrow(/YYYY-MM-DD/);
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
    expect(approval[0]).toMatchObject({ label: OWNER_CONFIRMED_LABEL, owner_name: "Graham Chuter", approval_date: "2026-10-31", status: "active", seats_per_departure: 10 });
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
    db.sqlite.exec(releaseSql({ product: PRODUCT, departure: "APT-2027-05-06", by: "x", at: "2026-10-31T08:30:00.000Z" }));
    expect((await ownerLaunchState(env, PRODUCT, "APT-2027-05-06")).released).toBe(false);
    const risk = riskAcceptSql({ approval: "OA-APTERA-2027-V1", owner: "Graham Chuter", date: "2026-10-31", missing: "written terms", statement: "owner accepts", by: "x", at: "2026-10-31T08:45:00.000Z" });
    db.sqlite.exec(risk);
    db.sqlite.exec(risk);
    expect(db.query<Json>(`SELECT label, status FROM owner_risk_acceptances`)).toEqual([{ label: RISK_ACCEPTED_LABEL, status: "active" }]);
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
