import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runScheduledJobs } from "../src/cron";
import { deliverPendingOutbox, maskEmail, routeRecipient } from "../src/email";
import { setStripeFactoryForTests } from "../src/stripe";
import { sanitizeAttribution } from "../src/checkout-input";
import {
  AGIA_TRIADA_DEPARTURES_2027,
  APTERA_DEPARTURES_2027,
  FALASSARNA_DEPARTURES_2027,
  TEST_POOL_ONE_GUIDE,
  TEST_POOL_ONE_VEHICLE,
} from "../../../shared/destinations/chania-departures";
import {
  AGIA_TRIADA_COMMERCIALS,
  AGIA_TRIADA_PRODUCT_ID,
  APTERA_COMMERCIALS,
  FALASSARNA_COMMERCIALS,
  FALASSARNA_PRODUCT_ID,
} from "../../../shared/destinations/chania-products";
import { CHANIA_RESOURCE_POOLS_2027, SUPPLIER_STATED_POTENTIAL, poolSeatCap, resourcePoolFor } from "../../../shared/destinations/chania-resources";
import { CHANIA_TOURS } from "../../../shared/destinations/chania-tours";
import { departureCapacity, departureSaleBlock, returnBufferMinutes, weekdayOf } from "../../../shared/world-booking/departures";
import { CHANNEL_APPROVALS, CHANNEL_ENABLED, CHANNEL_RULES, allExposures, channelExposure, warningHoursFor, type ChannelId, type ChannelRules } from "../src/channels";
import { productDepartureCostCents, supplierCosts } from "../src/vehicles";
import { departureRows, paymentRows } from "../src/notify";
import { operationalStatus, scheduleNote } from "../src/routes/admin";
import { notifyAllocationChanges } from "../src/vehicles";
import { validDescriptorSuffix } from "../src/stripe-session-options";
import { createFakeStripe, TEST_WEBHOOK_SECRET, type FakeStripe } from "./fake-stripe";
import { createSqliteD1, type SqliteD1 } from "./sqlite-d1";

const PRODUCT = "ancient-aptera-chania-old-town";
/** Minivan only: online cap 6. */
const ONE_VAN = "TEST-2027-05-12-A";
/** 10-seat Sprinter confirmed: online cap 10. */
const SPRINTER = "TEST-2027-06-02-B";
const API = "https://chania-bookings-staging.test";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed JSON assertions in tests
type Json = Record<string, any>;

let db: SqliteD1;
let stripe: FakeStripe;
let env: Env;
let sessionCounter = 0;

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
    OPERATOR_TEST_TOKEN: "operator-unit-token",
    OPS_SYNC_MODE: "off",
    // Inventory and lifecycle tests reuse one customer email many times; abuse limits are covered in abuse.test.ts.
    ABUSE_PROTECTION: "off",
    ...overrides,
  } as unknown as Env;
}

function body(overrides: Json = {}): Json {
  sessionCounter += 1;
  return {
    productId: PRODUCT,
    departureId: ONE_VAN,
    bookingSessionId: `wbs-test-${sessionCounter}`,
    guests: { adults: 2, children: 0, infants: 0 },
    childrenAges: [],
    customer: { name: "Test Traveller", email: "traveller@example.com", phone: "+447700900123" },
    acknowledgements: { request: true, minimumNumbers: true, admissionExcluded: true },
    attribution: { utm_source: "google", utm_medium: "cpc", utm_campaign: "aptera-test" },
    ...overrides,
  };
}

async function call(method: string, path: string, payload?: unknown, headers: Record<string, string> = {}, e = env): Promise<{ status: number; json: Json }> {
  const res = await worker.fetch(
    new Request(`${API}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }),
    e,
  );
  return { status: res.status, json: (await res.json()) as Json };
}

const checkout = (payload: Json, e = env) => call("POST", "/api/bookings/checkout", payload, {}, e);

async function webhook(type: string, object: unknown, id?: string, e = env) {
  const evt = stripe.event(type, object, id);
  const res = await worker.fetch(
    new Request(`${API}/api/stripe/webhook`, {
      method: "POST",
      headers: { "stripe-signature": evt.signature, "content-type": "application/json" },
      body: evt.payload,
    }),
    e,
  );
  return { status: res.status, json: (await res.json()) as Json, eventId: evt.id };
}

async function payFor(sessionId: string) {
  const session = stripe.complete(sessionId);
  return webhook("checkout.session.completed", session);
}

const booking = (ref: string) => db.query<Json>(`SELECT * FROM bookings WHERE booking_reference = ?`, ref)[0];
const hold = (ref: string) => db.query<Json>(`SELECT * FROM seat_holds WHERE booking_reference = ?`, ref)[0];
const alerts = (kind?: string) =>
  kind ? db.query<Json>(`SELECT * FROM ops_alerts WHERE kind = ?`, kind) : db.query<Json>(`SELECT * FROM ops_alerts`);
const outbox = (ref: string) => db.query<Json>(`SELECT * FROM email_outbox WHERE booking_reference = ? ORDER BY kind`, ref);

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
  vi.useRealTimers();
});

describe("checkout: party composition", () => {
  it("books an adult-only party, holds seats and carries attribution into Stripe", async () => {
    const res = await checkout(body());
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.reference).toMatch(/^W2CHQ-/);
    const h = hold(res.json.reference);
    expect(h).toMatchObject({ departure_id: ONE_VAN, seats: 2, status: "held" });

    const call0 = stripe.createCalls[0].params as Json;
    expect(call0.metadata).toMatchObject({
      destination: "chania",
      departure_id: ONE_VAN,
      utm_source: "google",
      utm_campaign: "aptera-test",
      payments_mode: "test",
    });
    expect(call0.success_url).toContain("/book/ancient-aptera-chania-old-town/received/?session_id={CHECKOUT_SESSION_ID}");
    expect(call0.success_url).toContain("utm_source=google");
    expect(call0.line_items).toHaveLength(1);
    expect((call0.line_items as Json[])[0]).toMatchObject({ quantity: 2, price_data: { unit_amount: 16900 } });
    // Stripe minimum is 30 minutes; the hold outlives the session.
    const sessionExpiry = (call0.expires_at as number) * 1000;
    expect(sessionExpiry - Date.now()).toBeGreaterThanOrEqual(30 * 60_000);
    expect(new Date(h.expires_at).getTime()).toBeGreaterThan(sessionExpiry);
  });

  it("books children only when every child's age (2–11) is supplied", async () => {
    const missing = await checkout(body({ guests: { adults: 2, children: 2, infants: 0 }, childrenAges: [5] }));
    expect(missing.status).toBe(400);
    expect(missing.json.code).toBe("CHILDREN_AGES");

    const tooOld = await checkout(body({ guests: { adults: 1, children: 1, infants: 0 }, childrenAges: [12] }));
    expect(tooOld.json.code).toBe("CHILDREN_AGES");

    const ok = await checkout(body({ guests: { adults: 2, children: 2, infants: 0 }, childrenAges: [4, 9] }));
    expect(ok.status).toBe(200);
    expect(JSON.parse(booking(ok.json.reference).children_ages_json)).toEqual([4, 9]);
    const items = stripe.createCalls.at(-1)!.params.line_items as Json[];
    expect(items.map((i) => [i.quantity, i.price_data.unit_amount])).toEqual([
      [2, 16900],
      [2, 16900],
    ]);
  });

  it("gives infants a seat at the full €169 seat price", async () => {
    const res = await checkout(body({ guests: { adults: 2, children: 0, infants: 1 } }));
    expect(res.status).toBe(200);
    expect(hold(res.json.reference).seats).toBe(3);
    expect(booking(res.json.reference).amount_total_cents).toBe(3 * 16900);
    const items = stripe.createCalls.at(-1)!.params.line_items as Json[];
    expect(items.at(-1)).toMatchObject({ quantity: 1, price_data: { unit_amount: 16900 } });
  });

  it.each([4, 6, 7, 10])("accepts a party of %i on a departure with the 10-seat Sprinter confirmed", async (n) => {
    const res = await checkout(body({ departureId: SPRINTER, guests: { adults: n, children: 0, infants: 0 } }));
    expect(res.status).toBe(200);
    expect(booking(res.json.reference).amount_total_cents).toBe(n * 16900);
    const alloc = db.query<Json>(`SELECT * FROM departure_allocations WHERE departure_id = ?`, SPRINTER)[0];
    expect(alloc).toMatchObject({ occupied_seats: n, vehicle: n <= 6 ? "minivan6" : "sprinter10", paid_seats: 0, paid_vehicle: null });
  });

  it("rejects 11 passengers (maximum 10, infants count)", async () => {
    const eleven = await checkout(body({ departureId: SPRINTER, guests: { adults: 9, children: 1, infants: 1 }, childrenAges: [7] }));
    expect(eleven.status).toBe(400);
    expect(eleven.json.code).toBe("PRICE");
    expect(eleven.json.message).toMatch(/1–10 guests/);
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("rejects a 7th seat when only the minivan is confirmed", async () => {
    const seven = await checkout(body({ guests: { adults: 5, children: 1, infants: 1 }, childrenAges: [7] }));
    expect(seven.status).toBe(409);
    expect(seven.json.code).toBe("SOLD_OUT");
    expect(seven.json.message).toMatch(/Only 6 seats left/);
    const six = await checkout(body({ guests: { adults: 4, children: 1, infants: 1 }, childrenAges: [7] }));
    expect(six.status).toBe(200);
    const seventh = await checkout(body({ guests: { adults: 1, children: 0, infants: 0 } }));
    expect(seventh.json.code).toBe("SOLD_OUT");
    expect(seventh.json.message).toMatch(/full/);
  });

  it("requires at least one adult and all acknowledgements", async () => {
    const noAdult = await checkout(body({ guests: { adults: 0, children: 1, infants: 0 }, childrenAges: [8] }));
    expect(noAdult.json.code).toBe("PRICE");
    const noAck = await checkout(body({ acknowledgements: { request: true, minimumNumbers: false, admissionExcluded: true } }));
    expect(noAck.json.code).toBe("CONSENT");
  });

  it("rejects a tampered client total", async () => {
    const res = await checkout(body({ clientDisplayedTotalCents: 100 }));
    expect(res.json.code).toBe("PRICE");
    expect(stripe.createCalls).toHaveLength(0);
  });
});

describe("checkout: inventory", () => {
  it("sells the final seat, then reports sold out", async () => {
    const five = await checkout(body({ guests: { adults: 5, children: 0, infants: 0 } }));
    expect(five.status).toBe(200);
    const last = await checkout(body({ guests: { adults: 1, children: 0, infants: 0 } }));
    expect(last.status).toBe(200);
    const extra = await checkout(body({ guests: { adults: 1, children: 0, infants: 0 } }));
    expect(extra.status).toBe(409);
    expect(extra.json.code).toBe("SOLD_OUT");
    expect(extra.json.seatsRemaining).toBe(0);
    expect(booking(extra.json.reference ?? "") ?? null).toBeNull();
  });

  it("lets exactly one of two simultaneous last-seat bookings through", async () => {
    await checkout(body({ guests: { adults: 5, children: 0, infants: 0 } }));
    const results = await Promise.all([
      checkout(body({ guests: { adults: 1, children: 0, infants: 0 }, customer: { name: "Racer One", email: "one@example.com", phone: "+447700900001" } })),
      checkout(body({ guests: { adults: 1, children: 0, infants: 0 }, customer: { name: "Racer Two", email: "two@example.com", phone: "+447700900002" } })),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    const taken = db.query<Json>(`SELECT SUM(seats) AS n FROM seat_holds WHERE departure_id = ? AND status = 'held'`, ONE_VAN)[0].n;
    expect(taken).toBe(6);
  });

  it("reports a partial fit honestly", async () => {
    await checkout(body({ guests: { adults: 4, children: 0, infants: 0 } }));
    const res = await checkout(body({ guests: { adults: 3, children: 0, infants: 0 } }));
    expect(res.json.code).toBe("SOLD_OUT");
    expect(res.json.message).toMatch(/Only 2 seats left/);
  });

  it("re-uses the open Checkout for a duplicate submission instead of holding twice", async () => {
    const payload = body();
    const first = await checkout(payload);
    const second = await checkout(payload);
    expect(second.status).toBe(200);
    expect(second.json.reused).toBe(true);
    expect(second.json.reference).toBe(first.json.reference);
    expect(db.query<Json>(`SELECT COUNT(*) AS n FROM seat_holds`)[0].n).toBe(1);
  });

  it("replaces an earlier unpaid checkout from the same browser session and frees its seats", async () => {
    const first = await checkout(body({ bookingSessionId: "wbs-same", guests: { adults: 5, children: 0, infants: 0 } }));
    const second = await checkout(body({ bookingSessionId: "wbs-same", guests: { adults: 6, children: 0, infants: 0 } }));
    expect(second.status).toBe(200);
    expect(hold(first.json.reference).status).toBe("released");
    expect(booking(first.json.reference).status).toBe("cancelled");
    expect(stripe.sessions.get(first.json.sessionId)!.status).toBe("expired");
  });

  it("releases the hold when Stripe session creation fails", async () => {
    stripe.failNextCreate();
    const failed = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    expect(failed.status).toBe(502);
    expect(failed.json.message).toMatch(/No payment was taken/);
    const retry = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    expect(retry.status).toBe(200);
  });
});

describe("checkout: departure rules", () => {
  it("refuses every real 2027 Aptera departure without an owner approval and release, even with the vehicle confirmed", async () => {
    for (const d of APTERA_DEPARTURES_2027) {
      const res = await checkout(body({ departureId: d.id, guests: { adults: 4, children: 0, infants: 0 } }));
      expect(res.status).toBe(409);
      expect(res.json.code).toBe("NOT_OWNER_APPROVED");
    }
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("still refuses a reserve date outright", async () => {
    const reserve = { ...APTERA_DEPARTURES_2027[0], planStatus: "reserve" as const };
    const block = departureSaleBlock({ departure: reserve, commercials: APTERA_COMMERCIALS, runtime: "test", now: new Date("2027-01-01T00:00:00Z") });
    expect(block?.code).toBe("RESERVE_DATE");
  });

  it("refuses Tuesdays (Aptera closed)", async () => {
    const res = await checkout(body({ departureId: "TEST-2027-05-11-TUESDAY" }));
    expect(res.json.code).toBe("CLOSED_WEEKDAY");
  });

  it("refuses bookings after the 48-hour supplier cutoff", async () => {
    // TEST-2027-05-12-A: ship arrives 08:00 Crete time (05:00Z); cutoff 2027-05-10 05:00Z.
    vi.setSystemTime(new Date("2027-05-10T04:59:00Z"));
    expect((await checkout(body())).status).toBe(200);
    vi.setSystemTime(new Date("2027-05-10T05:01:00Z"));
    const late = await checkout(body());
    expect(late.json.code).toBe("PAST_CUTOFF");
  });

  it("refuses past dates", async () => {
    vi.setSystemTime(new Date("2027-05-13T08:00:00Z"));
    expect((await checkout(body())).json.code).toBe("PAST_DATE");
  });

  it("refuses unknown departures", async () => {
    expect((await checkout(body({ departureId: "APT-2099-01-01" }))).json.code).toBe("UNKNOWN_DEPARTURE");
  });

  it("refuses TEST departures unless explicitly enabled in Stripe TEST mode", async () => {
    const res = await checkout(body(), makeEnv({ STAGING_TEST_DEPARTURES: "disabled" }));
    expect(res.json.code).toBe("UNKNOWN_DEPARTURE");
  });

  it("sells the owner-approved Aptera price without the staging override", async () => {
    const res = await checkout(body(), makeEnv({ STAGING_ALLOW_UNAPPROVED_PRICE: "false" }));
    expect(res.status).toBe(200);
    expect(res.json.sessionId).toBeTruthy();
  });

  it("never takes live payments from this branch", async () => {
    const res = await checkout(body(), makeEnv({ PAYMENTS_MODE: "live", STRIPE_SECRET_KEY: "sk_live_never_used", LIVE_PAYMENTS_UNLOCK: "CHANIA_LIVE_UNLOCK" }));
    expect(res.status).toBe(503);
    expect(res.json.code).toBe("LIVE_PAYMENTS_BLOCKED");
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("refuses a live key in test mode", async () => {
    const res = await checkout(body(), makeEnv({ STRIPE_SECRET_KEY: "sk_live_never_used" }));
    expect(res.status).toBe(503);
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("closes checkout entirely when bookings are disabled", async () => {
    const res = await checkout(body(), makeEnv({ BOOKINGS_ENABLED: "false" }));
    expect(res.json.code).toBe("BOOKINGS_DISABLED");
  });
});

describe("payment webhooks", () => {
  it("marks a paid booking as awaiting supplier confirmation and queues acknowledgement emails to the sink", async () => {
    const res = await checkout(body({ guests: { adults: 2, children: 1, infants: 0 }, childrenAges: [6] }));
    const hook = await payFor(res.json.sessionId);
    expect(hook.status).toBe(200);
    const b = booking(res.json.reference);
    expect(b).toMatchObject({ status: "requested", payment_status: "paid", customer_name: "Test Traveller" });
    expect(hold(res.json.reference).status).toBe("paid");

    const mails = outbox(res.json.reference);
    expect(mails.map((m) => m.kind)).toEqual(["customer_requested", "ops_request"]);
    for (const mail of mails) {
      expect(mail.status).toBe("sent");
      // Staging never emails the customer: the sink records the routed recipient.
      expect(mail.provider_message_id).toMatch(/^sink:info@wowatour\.com:/);
    }
    const customer = JSON.parse(mails[0].payload_json);
    expect(customer.text).toMatch(/not a confirmation/i);
    expect(customer.text).not.toMatch(/your (excursion|booking|tour) is confirmed/i);
    expect(customer.text).toMatch(/Children's ages\s+6/i);
    const ops = JSON.parse(mails[1].payload_json);
    expect(ops.text).toMatch(/TEST-2027-05-12-A/);
    expect(ops.text).toMatch(/minimum of 4 paying passengers/);
    expect(customer.text).toMatch(/provisional/i);
    expect(customer.text).toMatch(/Small-group vehicle, maximum 10 passengers/);
    expect(customer.text).toMatch(/Payment reference/i);
    expect(customer.text).not.toMatch(/Stripe receipt/i);
    expect(customer.text).not.toMatch(/card statement/i);
  });

  it("shows the card statement text only when it has been configured", () => {
    const booking = { stripe_payment_intent_id: "pi_test_1", updated_at: "2026-10-30T10:00:00Z" } as Parameters<typeof paymentRows>[0];
    expect(paymentRows(booking, {}).map((r) => r.label)).toEqual(["Payment date", "Charged by", "Payment reference"]);
    expect(paymentRows(booking, { STATEMENT_DESCRIPTOR_DISPLAY: "WOWATOUR* CHANIA" })).toContainEqual({ label: "Card statement", value: "WOWATOUR* CHANIA" });
  });

  it("deduplicates repeated webhook deliveries by event id", async () => {
    const res = await checkout(body());
    const session = stripe.complete(res.json.sessionId);
    const first = await webhook("checkout.session.completed", session, "evt_dup_1");
    const again = await webhook("checkout.session.completed", session, "evt_dup_1");
    expect(first.json.duplicate).toBeUndefined();
    expect(again.json.duplicate).toBe(true);
    // A different event for the same session (e.g. async_payment_succeeded) is also harmless.
    await webhook("checkout.session.async_payment_succeeded", session, "evt_dup_2");
    expect(outbox(res.json.reference)).toHaveLength(2);
    expect(db.query<Json>(`SELECT COUNT(*) AS n FROM bookings WHERE status = 'requested'`)[0].n).toBe(1);
  });

  it("rejects unsigned or wrongly signed webhooks", async () => {
    const res = await worker.fetch(
      new Request(`${API}/api/stripe/webhook`, { method: "POST", headers: { "stripe-signature": "t=1,v1=bad" }, body: "{}" }),
      env,
    );
    expect(res.status).toBe(400);
  });

  it("records a declined card without failing the booking (Checkout stays open for retry)", async () => {
    const res = await checkout(body());
    const intent = {
      id: "pi_declined_1",
      object: "payment_intent",
      metadata: { booking_ref: res.json.reference, destination: "chania" },
      last_payment_error: { code: "card_declined", decline_code: "generic_decline" },
    };
    const hook = await webhook("payment_intent.payment_failed", intent);
    expect(hook.status).toBe(200);
    const b = booking(res.json.reference);
    expect(b.status).toBe("payment_pending");
    expect(b.last_payment_error).toBe("card_declined:generic_decline");
    expect(hold(res.json.reference).status).toBe("held");
    expect(alerts("payment_failed")).toHaveLength(1);
    // info-level alerts are logged and stored but not emailed
    expect(db.query<Json>(`SELECT COUNT(*) AS n FROM email_outbox WHERE kind = 'ops_alert'`)[0].n).toBe(0);
  });

  it("completes a 3-D Secure payment the same way once authenticated", async () => {
    const res = await checkout(body());
    // After the 3DS challenge Stripe sends checkout.session.completed with payment_status=paid.
    await payFor(res.json.sessionId);
    expect(booking(res.json.reference).status).toBe("requested");
  });

  it("releases seats when an abandoned Checkout expires", async () => {
    const res = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    const session = stripe.sessions.get(res.json.sessionId)!;
    session.status = "expired";
    await webhook("checkout.session.expired", session);
    expect(hold(res.json.reference).status).toBe("released");
    expect(booking(res.json.reference).status).toBe("cancelled");
    expect((await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }))).status).toBe(200);
  });

  it("releases abandoned holds on the cron sweep even if the expiry webhook never arrives", async () => {
    const res = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    const report = await runScheduledJobs(env);
    expect(report.holdsReleased).toBe(1);
    expect(booking(res.json.reference).status).toBe("cancelled");
  });

  it("flags a payment that arrives after its seats were resold as action_required with a critical alert", async () => {
    const first = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    await runScheduledJobs(env);
    const second = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    expect(second.status).toBe(200);
    // The first customer somehow completes payment late (e.g. delayed async confirmation).
    await payFor(first.json.sessionId);
    const b = booking(first.json.reference);
    expect(b).toMatchObject({ status: "action_required", payment_status: "paid", action_reason: "no_seat_at_payment" });
    const a = alerts("paid_without_inventory");
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe("critical");
    const alertMail = db.query<Json>(`SELECT * FROM email_outbox WHERE kind = 'ops_alert'`);
    expect(alertMail).toHaveLength(1);
    expect(JSON.parse(alertMail[0].payload_json).to).toBe("info@wowatour.com");
    // The customer still gets an honest acknowledgement, and ops gets ACTION REQUIRED.
    const ops = outbox(first.json.reference).find((m) => m.kind === "ops_request")!;
    expect(JSON.parse(ops.payload_json).subject).toMatch(/ACTION REQUIRED/);
  });

  it("alerts on a paid Chania session that matches no booking", async () => {
    const orphan = {
      id: "cs_test_orphan",
      object: "checkout.session",
      payment_status: "paid",
      status: "complete",
      client_reference_id: "W2CHQ-NOPE",
      payment_intent: "pi_orphan",
      amount_total: 27800,
      currency: "eur",
      metadata: { destination: "chania", booking_ref: "W2CHQ-NOPE", departure_id: ONE_VAN },
    };
    const hook = await webhook("checkout.session.completed", orphan);
    expect(hook.status).toBe(200);
    expect(alerts("unmatched_payment")).toHaveLength(1);
  });

  it("ignores other Wow A Tour sites' sessions on the shared Stripe account", async () => {
    const foreign = { id: "cs_test_cadiz", object: "checkout.session", payment_status: "paid", metadata: { destination: "cadiz" } };
    const hook = await webhook("checkout.session.completed", foreign);
    expect(hook.json.ignored).toBe("other_site");
    expect(alerts()).toHaveLength(0);
  });

  it("raises a webhook_error alert and returns 500 so Stripe retries when handling fails", async () => {
    const res = await checkout(body());
    const session = stripe.complete(res.json.sessionId);
    const broken = makeEnv({
      DB: new Proxy(db, {
        get(target, key) {
          if (key === "prepare") {
            return (sql: string) => {
              if (/^\s*UPDATE bookings/i.test(sql)) throw new Error("D1 unavailable (simulated)");
              return target.prepare(sql);
            };
          }
          return Reflect.get(target, key);
        },
      }),
    });
    const hook = await webhook("checkout.session.completed", session, undefined, broken);
    expect(hook.status).toBe(500);
    expect(alerts("webhook_error")).toHaveLength(1);
    // Stripe's retry succeeds once the database is back.
    const retry = await webhook("checkout.session.completed", session);
    expect(retry.status).toBe(200);
    expect(booking(res.json.reference).status).toBe("requested");
  });
});

describe("operator actions", () => {
  const op = { "X-Chania-Operator-Token": "operator-unit-token" };

  it("confirms with a supplier reference and emails the confirmation to the sink", async () => {
    const res = await checkout(body());
    await payFor(res.json.sessionId);
    const confirm = await call("POST", "/api/bookings/operator/confirm", { reference: res.json.reference, supplierReference: "SUP-TEST-001", vehicle: "minivan6" }, op);
    expect(confirm.json).toMatchObject({ ok: true, status: "confirmed" });
    expect(booking(res.json.reference).supplier_reference).toBe("SUP-TEST-001");
    const mail = outbox(res.json.reference).find((m) => m.kind === "customer_confirmed")!;
    expect(mail.provider_message_id).toMatch(/^sink:info@wowatour\.com:/);
  });

  it("declines with a full refund and releases the seats", async () => {
    const res = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    const decline = await call("POST", "/api/bookings/operator/decline", { reference: res.json.reference }, op);
    expect(decline.json).toMatchObject({ ok: true, status: "supplier_declined", refunded: true });
    expect(stripe.refunds).toHaveLength(1);
    expect(hold(res.json.reference).status).toBe("released");
    expect((await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }))).status).toBe(200);
  });

  it("alerts when a refund cannot be created", async () => {
    const res = await checkout(body());
    await payFor(res.json.sessionId);
    stripe.failNextRefund();
    const decline = await call("POST", "/api/bookings/operator/decline", { reference: res.json.reference }, op);
    expect(decline.status).toBe(502);
    expect(alerts("refund_failed")).toHaveLength(1);
    expect(hold(res.json.reference).status).toBe("paid");
  });

  it("can resolve an action_required booking once ops secures capacity", async () => {
    const first = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    await runScheduledJobs(env);
    const second = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    await payFor(second.json.sessionId);
    await payFor(first.json.sessionId);
    expect(booking(first.json.reference).status).toBe("action_required");
    // 12 paid seats: the minivan cannot carry them, and the 19-seat vehicle needs recorded customer consent.
    const small = await call("POST", "/api/bookings/operator/confirm", { reference: first.json.reference, supplierReference: "SUP-VAN-2", vehicle: "minivan6" }, op);
    expect(small.json.code).toBe("VEHICLE_TOO_SMALL");
    const noConsent = await call("POST", "/api/bookings/operator/confirm", { reference: first.json.reference, supplierReference: "SUP-VAN-2", vehicle: "sprinter19" }, op);
    expect(noConsent.json.code).toBe("VEHICLE_TOO_SMALL");
    const confirm = await call(
      "POST",
      "/api/bookings/operator/confirm",
      { reference: first.json.reference, supplierReference: "SUP-VAN-2", vehicle: "sprinter19", largeVehicleConsent: true },
      op,
    );
    expect(confirm.json.status).toBe("confirmed");
    expect(booking(first.json.reference).supplier_vehicle).toBe("sprinter19");
    expect(hold(first.json.reference).status).toBe("paid");
  });

  it("refuses operator calls without the token", async () => {
    const res = await call("POST", "/api/bookings/operator/confirm", { reference: "W2CHQ-X" });
    expect(res.status).toBe(403);
  });

  it("releases seats when Stripe reports a full refund made from the dashboard", async () => {
    const res = await checkout(body());
    await payFor(res.json.sessionId);
    const pi = stripe.sessions.get(res.json.sessionId)!.payment_intent!;
    await webhook("charge.refunded", { id: "ch_1", object: "charge", payment_intent: pi, refunded: true, amount: 27800, amount_refunded: 27800 });
    expect(booking(res.json.reference)).toMatchObject({ status: "refunded", payment_status: "refunded" });
    expect(hold(res.json.reference).status).toBe("released");
  });
});

describe("minimum numbers at the run/cancel decision point", () => {
  it("puts a below-minimum departure in front of ops at T-72h without auto-refunding", async () => {
    const res = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    // TEST-2027-05-12-A arrives 05:00Z; the decision point is 72h earlier.
    vi.setSystemTime(new Date("2027-05-09T04:55:00Z"));
    expect((await runScheduledJobs(env)).departuresBelowMinimum).toEqual([]);
    vi.setSystemTime(new Date("2027-05-09T05:05:00Z"));
    const report = await runScheduledJobs(env);
    expect(report.departuresBelowMinimum).toEqual([ONE_VAN]);
    expect(booking(res.json.reference)).toMatchObject({ status: "action_required", action_reason: "minimum_not_met_at_cutoff", payment_status: "paid" });
    expect(alerts("minimum_not_met_at_cutoff")).toHaveLength(1);
    expect(stripe.refunds).toHaveLength(0);
    // Re-running the cron does not duplicate the alert.
    await runScheduledJobs(env);
    expect(alerts("minimum_not_met_at_cutoff")).toHaveLength(1);
  });

  it("counts infants as paying passengers towards the minimum of 4", async () => {
    const res = await checkout(body({ guests: { adults: 3, children: 0, infants: 1 } }));
    await payFor(res.json.sessionId);
    vi.setSystemTime(new Date("2027-05-09T05:05:00Z"));
    const report = await runScheduledJobs(env);
    expect(report.departuresBelowMinimum).toEqual([]);
    expect(booking(res.json.reference).status).toBe("requested");
  });

  it("flags a departure that met the minimum but is still unconfirmed at the cutoff", async () => {
    const res = await checkout(body({ guests: { adults: 4, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    vi.setSystemTime(new Date("2027-05-10T05:05:00Z"));
    const report = await runScheduledJobs(env);
    expect(report.departuresAwaitingConfirmation).toEqual([ONE_VAN]);
    expect(booking(res.json.reference).status).toBe("requested");
  });

  it("keeps selling to 12h before arrival once a booking on the departure is confirmed", async () => {
    const res = await checkout(body({ guests: { adults: 4, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    await call("POST", "/api/bookings/operator/confirm", { reference: res.json.reference, supplierReference: "SUP-1", vehicle: "minivan6" }, { "X-Chania-Operator-Token": "operator-unit-token" });
    vi.setSystemTime(new Date("2027-05-11T12:00:00Z"));
    expect((await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }))).status).toBe(200);
    vi.setSystemTime(new Date("2027-05-11T17:01:00Z"));
    expect((await checkout(body({ guests: { adults: 1, children: 0, infants: 0 } }))).json.code).toBe("PAST_CUTOFF");
  });
});

describe("availability endpoint", () => {
  it("returns seats and selling prices only — never supplier costs or bookings", async () => {
    await checkout(body({ guests: { adults: 5, children: 0, infants: 0 } }));
    const res = await call("GET", `/api/bookings/availability?productId=${PRODUCT}`);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.json);
    expect(text).not.toMatch(/net|cost|supplier|traveller@example\.com|pendingCommercialRules|supplierReferenceNotes/i);
    const one = res.json.departures.find((d: Json) => d.id === ONE_VAN);
    expect(one).toMatchObject({ status: "few_left", seatsRemaining: 1 });
    const core = APTERA_DEPARTURES_2027.find((d) => d.planStatus === "core")!;
    const real = res.json.departures.find((d: Json) => d.id === core.id);
    expect(real).toMatchObject({ status: "not_open", blockCode: "NOT_OWNER_APPROVED", seatsRemaining: null, seatCap: 0 });
    expect(res.json.pricing).toMatchObject({ adult: 169, child: 169, infant: 169, proposedNotApproved: false });
    expect(res.json.inclusions).toMatchObject({ admissionAcknowledgement: null });
    expect(res.json.inclusions.summary).toMatch(/admission is included/i);
    expect(res.json.maxSeatsPerBooking).toBe(10);
    expect(one.seatCap).toBe(6);
    expect(res.json.departures.find((d: Json) => d.id === SPRINTER).seatCap).toBe(10);
  });

  it("shows the approved price but hides TEST departures when the staging overrides are off", async () => {
    const res = await call("GET", `/api/bookings/availability?productId=${PRODUCT}`, undefined, {}, makeEnv({ STAGING_ALLOW_UNAPPROVED_PRICE: "false", STAGING_TEST_DEPARTURES: "disabled" }));
    expect(res.json.pricing).toMatchObject({ adult: 169, proposedNotApproved: false });
    expect(res.json.departures.some((d: Json) => d.testOnly)).toBe(false);
    // All 16 supplier-confirmed vehicle dates are listed, none open for booking.
    expect(res.json.departures.map((d: Json) => d.id)).toEqual(APTERA_DEPARTURES_2027.map((d) => d.id));
    expect(res.json.departures.every((d: Json) => d.status === "not_open" && d.blockCode === "NOT_OWNER_APPROVED")).toBe(true);
  });
});

describe("email routing guard", () => {
  it("redirects every non-allowlisted recipient to Wow A Tour outside live mode", () => {
    const e = { PAYMENTS_MODE: "test", EMAIL_RECIPIENT_ALLOWLIST: "info@wowatour.com", EMAIL_TEST_REDIRECT: "info@wowatour.com" };
    expect(routeRecipient(e, "customer@example.com")).toEqual({ to: "info@wowatour.com", redirectedFrom: "customer@example.com" });
    expect(routeRecipient(e, "bookings@ground-partner.example")).toEqual({ to: "info@wowatour.com", redirectedFrom: "bookings@ground-partner.example" });
    expect(routeRecipient(e, "INFO@wowatour.com")).toEqual({ to: "info@wowatour.com", redirectedFrom: null });
  });

  it("keeps full addresses out of the email log line", async () => {
    expect(maskEmail("cardholder@example.com")).toBe("c***@example.com");
    expect(maskEmail("not-an-address")).toBe("***");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const res = await checkout(body());
    await payFor(res.json.sessionId);
    await deliverPendingOutbox(env);
    const lines = info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("email_sink"));
    info.mockRestore();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toMatch(/cardholder@example\.com|info@wowatour\.com/);
  });

  it("never redirects to an address outside the allowlist, even if misconfigured", () => {
    const e = { PAYMENTS_MODE: "test", EMAIL_RECIPIENT_ALLOWLIST: "info@wowatour.com", EMAIL_TEST_REDIRECT: "someone@gmail.com" };
    expect(routeRecipient(e, "customer@example.com").to).toBe("info@wowatour.com");
  });

  it("raises an email_delivery_failed alert when the provider rejects mail (but never alerts about alert emails)", async () => {
    const res = await checkout(body());
    const resendEnv = makeEnv({ EMAIL_DELIVERY: "resend", RESEND_API_KEY: undefined });
    await payFor(res.json.sessionId);
    db.sqlite.exec(`UPDATE email_outbox SET status = 'failed', sent_at = NULL, provider_message_id = NULL`);
    await deliverPendingOutbox(resendEnv);
    expect(alerts("email_delivery_failed").length).toBeGreaterThanOrEqual(1);
  });
});

describe("attribution", () => {
  it("keeps only campaign keys and drops anything that looks like personal data", () => {
    expect(
      sanitizeAttribution({ utm_source: "google", utm_term: "jane@example.com", email: "x@y.z", gclid: "abc-123_DEF", utm_content: "<script>" }),
    ).toEqual({ utm_source: "google", gclid: "abc-123_DEF" });
  });
});

describe("2027 departure configuration", () => {
  it("has the 16 supplier-confirmed dates, all listed, none sellable today, none on a Tuesday", () => {
    expect(APTERA_DEPARTURES_2027.map((d) => `${d.date} ${d.shipName} ${d.portArrival}-${d.portDeparture}`)).toEqual([
      "2027-05-06 Celebrity Ascent 09:00-18:00",
      "2027-05-12 Sun Princess 08:00-18:00",
      "2027-05-19 Enchanted Princess 07:00-17:00",
      "2027-06-02 Sun Princess 08:00-18:00",
      "2027-06-11 Explorer of the Seas 08:00-17:00",
      "2027-06-14 Resilient Lady 08:00-18:00",
      "2027-07-09 Sun Princess 08:00-18:00",
      "2027-07-23 Scarlet Lady 09:00-18:00",
      "2027-08-05 Sun Princess 07:00-17:00",
      "2027-08-30 Enchanted Princess 07:00-16:00",
      "2027-09-03 Explorer of the Seas 08:00-17:00",
      "2027-09-15 Sun Princess 08:00-18:00",
      "2027-09-23 Celebrity Xcel 08:00-17:00",
      "2027-10-06 Sun Princess 08:00-18:00",
      "2027-10-15 Sky Princess 08:00-17:00",
      "2027-10-21 Explorer of the Seas 08:00-17:00",
    ]);
    expect(APTERA_DEPARTURES_2027.every((d) => d.planStatus === "core")).toBe(true);
    for (const d of APTERA_DEPARTURES_2027) {
      expect(d.testOnly).toBeFalsy();
      expect(d.sellable.approved).toBe(false);
      expect(weekdayOf(d.date)).not.toBe(2);
      expect(d.launchControl).toBe("owner_approval");
      const block = departureSaleBlock({ departure: d, commercials: APTERA_COMMERCIALS, runtime: "live", now: new Date("2027-01-01T00:00:00Z") });
      expect(block?.code).toBe("NOT_OWNER_APPROVED");
      expect(returnBufferMinutes(d, APTERA_COMMERCIALS.tourDurationMinutes!)).toBeGreaterThanOrEqual(75);
    }
  });

  it("records the owner's price approval for Aptera only", () => {
    expect(APTERA_COMMERCIALS.priceApproval).toMatchObject({ approved: true, approvedBy: "owner", approvedAt: "2026-10-30" });
    expect(AGIA_TRIADA_COMMERCIALS.priceApproval.approved).toBe(false);
    expect(FALASSARNA_COMMERCIALS.priceApproval.approved).toBe(false);
  });

  it("keeps every date closed until the owner approves it AND releases it for sale", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    const first = APTERA_DEPARTURES_2027[0];
    const grant = { approvalId: "OA-1", seatsPerDeparture: 10, maxVehicles: 1, vehicleTypes: ["minivan6", "sprinter10"] as const, licensedGuides: 1, englishGuides: 0 };
    const block = (ownerLaunch: Parameters<typeof departureSaleBlock>[0]["ownerLaunch"]) =>
      departureSaleBlock({ departure: first, commercials: APTERA_COMMERCIALS, runtime: "live", now, ownerLaunch })?.code ?? null;
    expect(block(undefined)).toBe("NOT_OWNER_APPROVED");
    expect(block({ grant: null, released: true })).toBe("NOT_OWNER_APPROVED");
    expect(block({ grant, released: false })).toBe("NOT_RELEASED_FOR_SALE");
    expect(block({ grant: { ...grant, licensedGuides: 0 }, released: true })).toBe("GUIDE_NOT_CONFIRMED");
    expect(block({ grant: { ...grant, vehicleTypes: ["sprinter19"] }, released: true })).toBe("VEHICLE_NOT_CONFIRMED");
    expect(block({ grant, released: true })).toBeNull();
    // The coded per-date flags no longer open or close an owner-controlled date.
    expect(first.sellable.approved).toBe(false);
    expect(first.supplier.guideReservationVerified).toBe(false);
    // Payments off still wins over everything.
    expect(departureSaleBlock({ departure: first, commercials: APTERA_COMMERCIALS, runtime: "off", now, ownerLaunch: { grant, released: true } })?.code).toBe("BOOKINGS_CLOSED");
  });

  it("records the flexible vehicle as supplier confirmed and the guide as reserved with date coverage unverified", () => {
    for (const d of APTERA_DEPARTURES_2027) {
      expect(d.supplier.vehicles).toEqual({ minivan6: "confirmed", sprinter10: "confirmed", sprinter19: "manual_only" });
      expect(d.supplier.vehicleConfirmation).toMatchObject({
        status: "supplier_confirmed",
        flexible: true,
        source: "owner-relayed supplier confirmation 2026-10-30",
        writtenReference: null,
        writtenCopyFiled: false,
      });
      expect(d.supplier.guide).toBe("reserved");
      expect(d.supplier.guideReservationVerified).toBe(false);
      expect(departureCapacity(d)).toBe(10);
      const pool = resourcePoolFor(d);
      expect(pool).toMatchObject({ key: d.date, minivan6: 1, sprinter10: 1, maxVehicles: 1, verified: true });
      expect(pool.licensedGuides).toBe(d.supplier.guideReservationVerified ? 1 : 0);
      expect(pool.licensedGuides).toBe(0);
      expect(poolSeatCap(pool, { kind: "licensed", fromSeats: 1 })).toBe(0);
    }
  });

  it("records the corrected 9 July site-file row and the shortest call", () => {
    const jul9 = APTERA_DEPARTURES_2027.find((d) => d.date === "2027-07-09")!;
    expect(jul9.scheduleCrossCheck).toMatchObject({ status: "match" });
    expect(jul9.scheduleCrossCheck.note).toMatch(/corrected 2026-10-30 \(was 07:00–18:00\)/);
    expect(APTERA_DEPARTURES_2027.every((d) => d.scheduleCrossCheck.status === "match")).toBe(true);
    expect(jul9.portArrival).toBe("08:00");
    const aug30 = APTERA_DEPARTURES_2027.find((d) => d.date === "2027-08-30")!;
    expect(returnBufferMinutes(aug30, APTERA_COMMERCIALS.tourDurationMinutes!)).toBe(75);
  });

  it("does not touch Agia Triada or Falassarna dates", () => {
    for (const d of [...AGIA_TRIADA_DEPARTURES_2027, ...FALASSARNA_DEPARTURES_2027]) {
      expect(d.supplier.vehicleConfirmation).toBeUndefined();
      expect(departureCapacity(d)).toBe(0);
      if (!APTERA_DEPARTURES_2027.some((a) => a.date === d.date)) expect(CHANIA_RESOURCE_POOLS_2027[d.date]).toBeUndefined();
    }
    expect(Object.keys(CHANIA_RESOURCE_POOLS_2027).sort()).toEqual(APTERA_DEPARTURES_2027.map((d) => d.date).sort());
  });
});

const COSTS = JSON.stringify({
  currency: "EUR",
  vehicleCents: { minivan6: 13300, sprinter10: 22200, sprinter19: 33300 },
  guideCents: 4400,
  stripeFeePercent: 2.5,
  stripeFeeFixedCents: 25,
});

describe("vehicle allocation (6 -> 7 -> 6)", () => {
  const op = { "X-Chania-Operator-Token": "operator-unit-token" };
  const allocation = (id = SPRINTER) => db.query<Json>(`SELECT * FROM departure_allocations WHERE departure_id = ?`, id)[0];

  it("lets simultaneous checkouts cross the 6/7 boundary only when the Sprinter is confirmed", async () => {
    await checkout(body({ departureId: SPRINTER, guests: { adults: 5, children: 0, infants: 0 } }));
    const pair = await Promise.all([
      checkout(body({ departureId: SPRINTER, guests: { adults: 2, children: 0, infants: 0 }, customer: { name: "A One", email: "a1@example.com", phone: "+447700900011" } })),
      checkout(body({ departureId: SPRINTER, guests: { adults: 2, children: 0, infants: 0 }, customer: { name: "B Two", email: "b2@example.com", phone: "+447700900012" } })),
    ]);
    expect(pair.map((r) => r.status)).toEqual([200, 200]);
    expect(allocation()).toMatchObject({ occupied_seats: 9, vehicle: "sprinter10" });

    // Same race on the minivan-only departure: never more than 6 seats, never a partial booking.
    await checkout(body({ guests: { adults: 5, children: 0, infants: 0 } }));
    const race = await Promise.all([
      checkout(body({ guests: { adults: 1, children: 0, infants: 0 }, customer: { name: "C Three", email: "c3@example.com", phone: "+447700900013" } })),
      checkout(body({ guests: { adults: 2, children: 0, infants: 0 }, customer: { name: "D Four", email: "d4@example.com", phone: "+447700900014" } })),
    ]);
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(race.find((r) => r.status === 409)!.json.message).toMatch(/full|Only 1 seat left/);
    expect(allocation(ONE_VAN)).toMatchObject({ occupied_seats: 6, vehicle: "minivan6" });
  });

  it("never sells past 10 under simultaneous checkouts", async () => {
    await checkout(body({ departureId: SPRINTER, guests: { adults: 8, children: 0, infants: 0 } }));
    const results = await Promise.all(
      [1, 2, 3].map((i) =>
        checkout(body({ departureId: SPRINTER, guests: { adults: 2, children: 0, infants: 0 }, customer: { name: `Racer ${i}`, email: `r${i}@example.com`, phone: `+44770090002${i}` } })),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(allocation()).toMatchObject({ occupied_seats: 10, vehicle: "sprinter10" });
    const taken = db.query<Json>(`SELECT SUM(seats) AS n FROM seat_holds WHERE departure_id = ? AND status = 'held'`, SPRINTER)[0].n;
    expect(taken).toBe(10);
  });

  it("upgrades to the Sprinter when the 7th seat is paid and recomputes to the minivan after a cancellation", async () => {
    const four = await checkout(body({ departureId: SPRINTER, guests: { adults: 4, children: 0, infants: 0 } }));
    await payFor(four.json.sessionId);
    expect(allocation()).toMatchObject({ paid_seats: 4, paid_vehicle: "minivan6" });
    expect(alerts("vehicle_allocation_changed")).toHaveLength(0);

    const three = await checkout(body({ departureId: SPRINTER, guests: { adults: 2, children: 0, infants: 1 } }));
    await payFor(three.json.sessionId);
    expect(allocation()).toMatchObject({ paid_seats: 7, paid_vehicle: "sprinter10" });
    const up = alerts("vehicle_allocation_changed");
    expect(up).toHaveLength(1);
    expect(up[0].severity).toBe("warning");
    expect(up[0].message).toMatch(/6-seat minivan to 10-seat Sprinter/);

    const decline = await call("POST", "/api/bookings/operator/decline", { reference: three.json.reference }, op);
    expect(decline.json.ok).toBe(true);
    expect(allocation()).toMatchObject({ paid_seats: 4, paid_vehicle: "minivan6", notified_vehicle: "minivan6" });
    const notices = alerts("vehicle_allocation_changed");
    expect(notices).toHaveLength(2);
    expect(notices.map((a) => a.message).join(" ")).toMatch(/10-seat Sprinter to 6-seat minivan/);
    // Admin notices go to the Wow A Tour inbox only; nothing is addressed to the supplier.
    for (const m of db.query<Json>(`SELECT kind, payload_json FROM email_outbox WHERE kind NOT LIKE 'customer_%'`)) {
      expect(JSON.parse(m.payload_json).to).toBe("info@wowatour.com");
    }
  });

  it("raises one vehicle notice when concurrent payments race to report the same change", async () => {
    const four = await checkout(body({ departureId: SPRINTER, guests: { adults: 4, children: 0, infants: 0 } }));
    await payFor(four.json.sessionId);
    db.sqlite.prepare(`UPDATE departure_allocations SET paid_seats = 7, paid_vehicle = 'sprinter10' WHERE departure_id = ?`).run(SPRINTER);
    const raised = await Promise.all([notifyAllocationChanges(env), notifyAllocationChanges(env), notifyAllocationChanges(env)]);
    expect(raised.reduce((a, b) => a + b, 0)).toBe(1);
    expect(alerts("vehicle_allocation_changed")).toHaveLength(1);
  });

  it("recomputes the allocation when an unpaid hold lapses", async () => {
    await checkout(body({ departureId: SPRINTER, guests: { adults: 7, children: 0, infants: 0 } }));
    expect(allocation()).toMatchObject({ occupied_seats: 7, vehicle: "sprinter10" });
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    await runScheduledJobs(env);
    expect(allocation()).toMatchObject({ occupied_seats: 0, vehicle: null });
  });

  it("requires a supplier reference and a vehicle that fits the paid seats to confirm", async () => {
    const res = await checkout(body({ departureId: SPRINTER, guests: { adults: 8, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    const noRef = await call("POST", "/api/bookings/operator/confirm", { reference: res.json.reference, vehicle: "sprinter10" }, op);
    expect(noRef.json.code).toBe("SUPPLIER_REFERENCE_REQUIRED");
    const noVehicle = await call("POST", "/api/bookings/operator/confirm", { reference: res.json.reference, supplierReference: "SUP-8" }, op);
    expect(noVehicle.json.code).toBe("VEHICLE_REQUIRED");
    const tooSmall = await call("POST", "/api/bookings/operator/confirm", { reference: res.json.reference, supplierReference: "SUP-8", vehicle: "minivan6" }, op);
    expect(tooSmall.json.code).toBe("VEHICLE_TOO_SMALL");
    const ok = await call("POST", "/api/bookings/operator/confirm", { reference: res.json.reference, supplierReference: "SUP-8", vehicle: "sprinter10" }, op);
    expect(ok.json.status).toBe("confirmed");
    expect(booking(res.json.reference)).toMatchObject({ supplier_reference: "SUP-8", supplier_vehicle: "sprinter10" });
  });
});

describe("T-7 day / T-72h viability alerts (alert only)", () => {
  it("warns below minimum and on a projected loss at T-7 days, without cancelling or refunding", async () => {
    const e = makeEnv({ SUPPLIER_COSTS_JSON: COSTS });
    const res = await checkout(body({ guests: { adults: 1, children: 0, infants: 0 } }), e);
    await payFor(res.json.sessionId);
    // TEST-2027-05-12-A arrives 2027-05-12 05:00Z.
    vi.setSystemTime(new Date("2027-05-05T04:00:00Z"));
    expect((await runScheduledJobs(e)).viability.belowMinimum).toEqual([]);
    vi.setSystemTime(new Date("2027-05-05T06:00:00Z"));
    const report = await runScheduledJobs(e);
    expect(report.viability.belowMinimum).toEqual([ONE_VAN]);
    expect(report.viability.projectedLoss).toEqual([ONE_VAN]);
    const loss = alerts("projected_loss")[0];
    expect(loss.message).toMatch(/T-168h/);
    expect(alerts("below_minimum_warning")).toHaveLength(1);
    expect(booking(res.json.reference).status).toBe("requested");
    expect(stripe.refunds).toHaveLength(0);
    // Second window (T-72h) raises its own warning once; re-runs do not duplicate.
    vi.setSystemTime(new Date("2027-05-09T06:00:00Z"));
    await runScheduledJobs(e);
    await runScheduledJobs(e);
    expect(alerts("below_minimum_warning")).toHaveLength(2);
    expect(alerts("projected_loss")).toHaveLength(2);
  });

  it("does not warn of a loss once the paid seats cover the vehicle", async () => {
    const e = makeEnv({ SUPPLIER_COSTS_JSON: COSTS });
    const res = await checkout(body({ guests: { adults: 4, children: 0, infants: 0 } }), e);
    await payFor(res.json.sessionId);
    vi.setSystemTime(new Date("2027-05-05T06:00:00Z"));
    const report = await runScheduledJobs(e);
    expect(report.viability).toEqual({ belowMinimum: [], projectedLoss: [], sprinterUnconfirmed: [] });
  });

  it("skips the loss check (but still warns on the minimum) when no private cost model is configured", async () => {
    const res = await checkout(body({ guests: { adults: 1, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    vi.setSystemTime(new Date("2027-05-05T06:00:00Z"));
    const report = await runScheduledJobs(env);
    expect(report.viability.belowMinimum).toEqual([ONE_VAN]);
    expect(report.viability.projectedLoss).toEqual([]);
  });

  it("flags 7+ seats on a date without a confirmed Sprinter", async () => {
    const first = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }));
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    await runScheduledJobs(env);
    const second = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }));
    await payFor(second.json.sessionId);
    await payFor(first.json.sessionId);
    // Ops records a 19-seat vehicle with consent for the late payment; the date now has 8 seats.
    await call(
      "POST",
      "/api/bookings/operator/confirm",
      { reference: first.json.reference, supplierReference: "SUP-X", vehicle: "sprinter19", largeVehicleConsent: true },
      { "X-Chania-Operator-Token": "operator-unit-token" },
    );
    const report = await runScheduledJobs(env);
    expect(report.viability.sprinterUnconfirmed).toEqual([ONE_VAN]);
    expect(alerts("sprinter_not_confirmed")[0].severity).toBe("critical");
  });
});

describe("no supplier costs in public output", () => {
  it("keeps the private cost model out of availability, checkout and customer emails", async () => {
    const e = makeEnv({ SUPPLIER_COSTS_JSON: COSTS });
    const res = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }), e);
    await payFor(res.json.sessionId);
    const avail = await call("GET", `/api/bookings/availability?productId=${PRODUCT}`, undefined, {}, e);
    const publicText = [
      JSON.stringify(avail.json),
      JSON.stringify(res.json),
      JSON.stringify(stripe.createCalls),
      ...outbox(res.json.reference).filter((m) => m.kind.startsWith("customer")).map((m) => m.payload_json),
    ].join("\n");
    for (const secret of ["133", "222", "333", "44.00", "13300", "22200", "33300", "4400", "vehicleCents", "guideCents"]) {
      expect(publicText).not.toContain(secret);
    }
  });
});

describe("Stripe Checkout session settings", () => {
  it("charges EUR only (Adaptive Pricing off per session) and adds the configured statement suffix", async () => {
    await checkout(body(), makeEnv({ STRIPE_STATEMENT_DESCRIPTOR_SUFFIX: "chania" }));
    const params = stripe.createCalls.at(-1)!.params as Json;
    expect(params.adaptive_pricing).toEqual({ enabled: false });
    expect(params.payment_intent_data.statement_descriptor_suffix).toBe("CHANIA");
    expect(params.line_items[0].price_data.currency).toBe("eur");
  });

  it("omits the suffix when unset or invalid, and can defer to the account currency setting", async () => {
    await checkout(body(), makeEnv({ STRIPE_STATEMENT_DESCRIPTOR_SUFFIX: "WAY TOO LONG SUFFIX", STRIPE_ADAPTIVE_PRICING: "account_default" }));
    const params = stripe.createCalls.at(-1)!.params as Json;
    expect(params.adaptive_pricing).toBeUndefined();
    expect(params.payment_intent_data.statement_descriptor_suffix).toBeUndefined();
    expect(validDescriptorSuffix("CH*NIA")).toBeNull();
    expect(validDescriptorSuffix("1234")).toBeNull();
    expect(validDescriptorSuffix("Aptera 2027")).toBe("APTERA 2027");
  });
});

// ---------------------------------------------------------------------------------------------
// Three tours on one shared supplier pool (staging TEST rows only; real pools stay empty).
// ---------------------------------------------------------------------------------------------

const AGT = AGIA_TRIADA_PRODUCT_ID;
const FAL = FALASSARNA_PRODUCT_ID;
const OP = { "X-Chania-Operator-Token": "operator-unit-token" };
const tourBody = (productId: string, departureId: string, overrides: Json = {}) =>
  body({ productId, departureId, acknowledgements: { request: true, minimumNumbers: true, admissionExcluded: false }, ...overrides });
const claims = (pool?: string) =>
  pool
    ? db.query<Json>(`SELECT * FROM resource_claims WHERE pool_key = ? ORDER BY departure_id, kind`, pool)
    : db.query<Json>(`SELECT * FROM resource_claims ORDER BY departure_id, kind`);

describe("shared supplier pool across tours", () => {
  it("gives the pool's only guide to one tour when two tours race for it", async () => {
    const [a, b] = await Promise.all([
      checkout(body({ departureId: "TEST-APT-2027-06-16-POOL" })),
      checkout(tourBody(AGT, "TEST-AGT-2027-06-16-POOL")),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(loser.json.code).toBe("RESOURCES_UNAVAILABLE");
    const guides = claims(TEST_POOL_ONE_GUIDE).filter((c) => c.kind === "guide");
    expect(guides).toHaveLength(1);
    // Only one Stripe session was created: the loser never reached payment.
    expect(stripe.createCalls).toHaveLength(1);
  });

  it("gives the pool's only vehicle to one tour when two tours race for it", async () => {
    const [a, b] = await Promise.all([
      checkout(body({ departureId: "TEST-APT-2027-06-17-POOL" })),
      checkout(tourBody(AGT, "TEST-AGT-2027-06-17-POOL")),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((a.status === 409 ? a : b).json.code).toBe("RESOURCES_UNAVAILABLE");
    expect(claims(TEST_POOL_ONE_VEHICLE).filter((c) => c.kind === "vehicle")).toHaveLength(1);
  });

  it("never allocates more guides or vehicles than the pool holds across many concurrent checkouts", async () => {
    const attempts = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        i % 2 ? checkout(tourBody(AGT, "TEST-AGT-2027-06-16-POOL")) : checkout(body({ departureId: "TEST-APT-2027-06-16-POOL" })),
      ),
    );
    const winners = attempts.filter((r) => r.status === 200);
    const departuresWon = new Set(winners.map((r) => hold(r.json.reference).departure_id));
    expect(departuresWon.size).toBe(1);
    const rows = claims(TEST_POOL_ONE_GUIDE);
    expect(rows.filter((c) => c.kind === "guide")).toHaveLength(1);
    expect(rows.filter((c) => c.kind === "vehicle").length).toBeLessThanOrEqual(2);
  });

  it("shows the other tour as unavailable, then frees the guide when the hold expires", async () => {
    const first = await checkout(body({ departureId: "TEST-APT-2027-06-16-POOL" }));
    expect(first.status).toBe(200);
    const avail = await call("GET", `/api/bookings/availability?productId=${AGT}`);
    const row = avail.json.departures.find((d: Json) => d.id === "TEST-AGT-2027-06-16-POOL");
    expect(row).toMatchObject({ status: "not_open", blockCode: "RESOURCES_UNAVAILABLE" });
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    await runScheduledJobs(env);
    expect(claims(TEST_POOL_ONE_GUIDE)).toHaveLength(0);
    expect((await checkout(tourBody(AGT, "TEST-AGT-2027-06-16-POOL"))).status).toBe(200);
  });

  it("frees the guide when ops declines (full refund) the paid booking", async () => {
    const first = await checkout(body({ departureId: "TEST-APT-2027-06-16-POOL" }));
    await payFor(first.json.sessionId);
    expect((await checkout(tourBody(AGT, "TEST-AGT-2027-06-16-POOL"))).json.code).toBe("RESOURCES_UNAVAILABLE");
    await call("POST", "/api/bookings/operator/decline", { reference: first.json.reference }, OP);
    expect(claims(TEST_POOL_ONE_GUIDE)).toHaveLength(0);
    expect((await checkout(tourBody(AGT, "TEST-AGT-2027-06-16-POOL"))).status).toBe(200);
  });

  it("routes a late payment to ops when the other tour took the guide after the hold expired", async () => {
    const late = await checkout(body({ departureId: "TEST-APT-2027-06-16-POOL" }));
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    await runScheduledJobs(env);
    const other = await checkout(tourBody(AGT, "TEST-AGT-2027-06-16-POOL"));
    expect(other.status).toBe(200);
    await payFor(late.json.sessionId);
    expect(booking(late.json.reference).status).toBe("action_required");
    const guides = claims(TEST_POOL_ONE_GUIDE).filter((c) => c.kind === "guide");
    expect(guides).toHaveLength(1);
    expect(guides[0].departure_id).toBe("TEST-AGT-2027-06-16-POOL");
  });

  it("keeps derived pools for the original single-tour TEST rows", async () => {
    const res = await checkout(body({ departureId: SPRINTER, guests: { adults: 8, children: 0, infants: 0 } }));
    expect(res.status).toBe(200);
    const rows = claims();
    expect(rows.map((c) => [c.kind, c.resource])).toEqual([
      ["guide", "licensed"],
      ["vehicle", "sprinter10"],
    ]);
    expect(rows[0].pool_key).toBe(`TEST-DEP-${SPRINTER}`);
  });
});

describe("Falassarna (T3): driver-led below 10, English-speaking guide at 10", () => {
  it("claims no guide for 9 seats and the English-speaking guide for the 10th", async () => {
    const nine = await checkout(tourBody(FAL, "TEST-FAL-2027-06-06-GUIDE", { guests: { adults: 9, children: 0, infants: 0 } }));
    expect(nine.status).toBe(200);
    expect(claims("TEST-POOL-FAL-GUIDE").map((c) => c.kind)).toEqual(["vehicle"]);
    const tenth = await checkout(tourBody(FAL, "TEST-FAL-2027-06-06-GUIDE", { guests: { adults: 1, children: 0, infants: 0 } }));
    expect(tenth.status).toBe(200);
    const rows = claims("TEST-POOL-FAL-GUIDE");
    expect(rows.find((c) => c.kind === "guide")).toMatchObject({ resource: "english", min_occupancy: 10 });
    // Back to 9: the guide claim lapses.
    vi.setSystemTime(new Date(Date.now() + 45 * 60_000));
    await runScheduledJobs(env);
    expect(claims("TEST-POOL-FAL-GUIDE").some((c) => c.kind === "guide")).toBe(false);
  });

  it("caps a date with no English-speaking guide at 9 seats", async () => {
    const avail = await call("GET", `/api/bookings/availability?productId=${FAL}`);
    expect(avail.json.departures.find((d: Json) => d.id === "TEST-FAL-2027-06-07-NOGUIDE").seatCap).toBe(9);
    expect(avail.json.departures.find((d: Json) => d.id === "TEST-FAL-2027-06-06-GUIDE").seatCap).toBe(10);
    const ten = await checkout(tourBody(FAL, "TEST-FAL-2027-06-07-NOGUIDE", { guests: { adults: 10, children: 0, infants: 0 } }));
    expect(ten.status).toBe(409);
    const nine = await checkout(tourBody(FAL, "TEST-FAL-2027-06-07-NOGUIDE", { guests: { adults: 9, children: 0, infants: 0 } }));
    expect(nine.status).toBe(200);
  });

  it("prices adults and children separately and accepts children up to 17 (wine is adults only)", async () => {
    const res = await checkout(tourBody(FAL, "TEST-FAL-2027-06-06-GUIDE", { guests: { adults: 2, children: 1, infants: 0 }, childrenAges: [15] }));
    expect(res.status).toBe(200);
    const items = (stripe.createCalls.at(-1)!.params as Json).line_items as Json[];
    expect(items.map((i) => [i.quantity, i.price_data.unit_amount])).toEqual([
      [2, 13900],
      [1, 12900],
    ]);
    expect(items[1].price_data.product_data.name).toMatch(/Child \(2–17\)/);
    const avail = await call("GET", `/api/bookings/availability?productId=${FAL}`);
    expect(avail.json.ageBands.find((b: Json) => b.id === "adult").minAge).toBe(18);
    expect(avail.json.inclusions.admissionAcknowledgement).toBeNull();
    // Aptera keeps its 2–11 child band.
    expect((await checkout(body({ guests: { adults: 2, children: 1, infants: 0 }, childrenAges: [15] }))).status).toBe(400);
  });

  it("refuses a call too short for the provisional itinerary plus the return buffer", async () => {
    const res = await checkout(tourBody(FAL, "TEST-FAL-2027-06-09-SHORT"));
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("RETURN_BUFFER");
  });
});

describe("tour-specific rules", () => {
  it("sells Agia Triada on a Tuesday (Aptera stays closed) without the admission acknowledgement", async () => {
    expect((await checkout(body({ departureId: "TEST-2027-05-11-TUESDAY" }))).json.code).toBe("CLOSED_WEEKDAY");
    const res = await checkout(tourBody(AGT, "TEST-AGT-2027-06-15-TUESDAY"));
    expect(res.status).toBe(200);
    expect((stripe.createCalls.at(-1)!.params as Json).line_items[0].price_data.unit_amount).toBe(15400);
  });

  it("no longer asks for an Aptera admission acknowledgement (adult admission is included)", async () => {
    const res = await checkout(body({ acknowledgements: { request: true, minimumNumbers: true, admissionExcluded: false } }));
    expect(res.status).toBe(200);
  });

  it("blocks dates whose opening is still to verify (holiday), in TEST and in the real plan", async () => {
    const res = await checkout(tourBody(AGT, "TEST-AGT-2027-06-22-OPENING"));
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("OPENING_TO_VERIFY");
    const real = AGIA_TRIADA_DEPARTURES_2027.find((d) => d.date === "2027-06-22")!;
    const block = departureSaleBlock({ departure: real, commercials: AGIA_TRIADA_COMMERCIALS, runtime: "live", now: new Date("2027-01-01T00:00:00Z") });
    expect(block?.code).toBe("OPENING_TO_VERIFY");
  });

  it("keeps every real T2/T3 date unsellable until the supplier confirms", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    for (const d of AGIA_TRIADA_DEPARTURES_2027) {
      const code = departureSaleBlock({ departure: d, commercials: AGIA_TRIADA_COMMERCIALS, runtime: "live", now })?.code;
      expect(code).toBe(d.planStatus === "reserve" ? "RESERVE_DATE" : d.opening?.status === "to_verify" ? "OPENING_TO_VERIFY" : "VEHICLE_NOT_CONFIRMED");
    }
    for (const d of FALASSARNA_DEPARTURES_2027) {
      const code = departureSaleBlock({ departure: d, commercials: FALASSARNA_COMMERCIALS, runtime: "live", now })?.code;
      expect(code).toBe("ITINERARY_NOT_CONFIRMED");
    }
  });

  it("puts a below-minimum T2 departure in front of ops at its decision point", async () => {
    const res = await checkout(tourBody(AGT, "TEST-AGT-2027-06-15-TUESDAY", { guests: { adults: 2, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    // Arrives 2027-06-15 08:00 Crete (05:00Z); decision at T-72h.
    vi.setSystemTime(new Date("2027-06-12T05:05:00Z"));
    const report = await runScheduledJobs(env);
    expect(report.departuresBelowMinimum).toContain("TEST-AGT-2027-06-15-TUESDAY");
    expect(alerts("minimum_not_met_at_cutoff")[0].message).toMatch(/Agia Triada/);
    expect(stripe.refunds).toHaveLength(0);
  });
});

const TOUR_COSTS = JSON.stringify({
  currency: "EUR",
  vehicleCents: { minivan6: 20000, sprinter10: 30000, sprinter19: 40000 },
  guideCents: 5000,
  stripeFeePercent: 2,
  stripeFeeFixedCents: 20,
  products: {
    [AGT]: { guideCents: 5000, guideFromSeats: 1, perAdultCents: 100, perChildCents: 100, perInfantCents: 0 },
    [FAL]: { guideCents: 7000, guideFromSeats: 10, perAdultCents: 900, perChildCents: 400, perInfantCents: 0 },
  },
  channels: {
    getyourguide: { status: "assumed", commissionPercent: 23.7, retailCents: { [FAL]: 98765 }, netCents: { [FAL]: 87654 } },
  },
});

describe("economics and warnings across tours (alert only)", () => {
  it("costs admissions and tastings per age band, and the T3 guide only from 10 seats", () => {
    const costs = supplierCosts({ SUPPLIER_COSTS_JSON: TOUR_COSTS })!;
    expect(productDepartureCostCents(costs, FAL, "minivan6", { adults: 2, children: 2, infants: 0 })).toBe(20000 + 2 * 900 + 2 * 400);
    expect(productDepartureCostCents(costs, FAL, "sprinter10", { adults: 10, children: 0, infants: 0 })).toBe(30000 + 7000 + 10 * 900);
    expect(productDepartureCostCents(costs, FAL, "sprinter10", { adults: 9, children: 0, infants: 0 })).toBe(30000 + 9 * 900);
    expect(productDepartureCostCents(costs, AGT, "minivan6", { adults: 4, children: 0, infants: 0 })).toBe(20000 + 5000 + 4 * 100);
    expect(costs.channels.getyourguide).toMatchObject({ status: "assumed", commissionPercent: 23.7 });
  });

  it("warns at T-7 days for T3 below minimum and on a projected loss, without cancelling", async () => {
    const e = makeEnv({ SUPPLIER_COSTS_JSON: TOUR_COSTS });
    const res = await checkout(tourBody(FAL, "TEST-FAL-2027-06-06-GUIDE", { guests: { adults: 1, children: 0, infants: 0 } }), e);
    await payFor(res.json.sessionId);
    vi.setSystemTime(new Date("2027-05-30T06:00:00Z"));
    const report = await runScheduledJobs(e);
    expect(report.viability.belowMinimum).toContain("TEST-FAL-2027-06-06-GUIDE");
    expect(report.viability.projectedLoss).toContain("TEST-FAL-2027-06-06-GUIDE");
    expect(alerts("projected_loss")[0].message).toMatch(/T-168h.*Falassarna/);
    expect(booking(res.json.reference).status).toBe("requested");
  });

  it("derives warning points from the tour and from verified channel deadlines only", () => {
    expect(warningHoursFor(AGIA_TRIADA_COMMERCIALS).map((w) => w.hours)).toEqual([168, 72]);
    const withDeadline = (status: "verified" | "unverified"): Record<ChannelId, ChannelRules> => ({
      ...CHANNEL_RULES,
      viator: { ...CHANNEL_RULES.viator, deadlines: [{ label: "TEST deadline", hoursBeforeStart: 96, status }] },
    });
    expect(warningHoursFor(FALASSARNA_COMMERCIALS, withDeadline("verified")).map((w) => w.hours)).toEqual([168, 120, 72]);
    expect(warningHoursFor(FALASSARNA_COMMERCIALS, withDeadline("unverified")).map((w) => w.hours)).toEqual([168, 72]);
  });

  it("never exposes channel retail, net, commission or costs in public responses", async () => {
    const e = makeEnv({ SUPPLIER_COSTS_JSON: TOUR_COSTS });
    const texts: string[] = [];
    for (const productId of [PRODUCT, AGT, FAL]) {
      texts.push(JSON.stringify((await call("GET", `/api/bookings/availability?productId=${productId}`, undefined, {}, e)).json));
    }
    const res = await checkout(tourBody(FAL, "TEST-FAL-2027-06-06-GUIDE"), e);
    texts.push(JSON.stringify(res.json), JSON.stringify(stripe.createCalls));
    const publicText = texts.join("\n");
    for (const secret of ["98765", "87654", "23.7", "commission", "netCents", "retailCents", "getyourguide", "viator", "guideCents", "7000", "perAdultCents"]) {
      expect(publicText).not.toContain(secret);
    }
  });
});

describe("channel exposure gates (gate only, no integration)", () => {
  const open = { saleBlock: null, paidSeats: 0, minimum: 4 };
  const allVerified = (): Record<ChannelId, ChannelRules> => {
    const out = {} as Record<ChannelId, ChannelRules>;
    for (const [id, rules] of Object.entries(CHANNEL_RULES) as Array<[ChannelId, ChannelRules]>) {
      out[id] = { ...rules, rules: Object.fromEntries(Object.entries(rules.rules).map(([k, r]) => [k, { ...r, status: "verified" }])) as ChannelRules["rules"] };
    }
    return out;
  };

  it("blocks every OTA today: unverified rules and no owner approvals", () => {
    const [direct, viator, gyg] = allExposures(open);
    expect(direct).toMatchObject({ channel: "direct", exposed: true });
    expect(viator.exposed).toBe(false);
    expect(viator.reasons.join(" ")).toMatch(/rules unverified/);
    expect(gyg.exposed).toBe(false);
    expect(gyg.reasons.join(" ")).toMatch(/commission/);
    expect(CHANNEL_APPROVALS.getyourguide.cancellationTermsApproved).toBe(false);
    expect(CHANNEL_APPROVALS.viator.termsApproved).toBe(false);
  });

  it("hard-disables Viator and GetYourGuide (direct bookings only), even with verified rules and approvals", () => {
    expect(CHANNEL_ENABLED).toEqual({ direct: true, viator: false, getyourguide: false });
    const rules = allVerified();
    const approvals: typeof CHANNEL_APPROVALS = {
      getyourguide: { cancellationTermsApproved: true, approvedBy: "x", approvedAt: "x" },
      viator: { termsApproved: true, approvedBy: "x", approvedAt: "x" },
    };
    for (const channel of ["viator", "getyourguide"] as const) {
      const e = channelExposure(channel, { ...open, paidSeats: 10 }, { rules, approvals });
      expect(e.exposed).toBe(false);
      expect(e.reasons.join(" ")).toMatch(/disabled by the owner/);
    }
    expect(channelExposure("direct", open, { rules, approvals }).exposed).toBe(true);
  });

  it("still applies the GetYourGuide minimum and Viator approval rules behind the owner disable", () => {
    const rules = allVerified();
    expect(channelExposure("getyourguide", { ...open, paidSeats: 3 }, { rules }).reasons.join(" ")).toMatch(/minimum not secured/);
    expect(channelExposure("viator", open, { rules }).reasons.join(" ")).toMatch(/Viator terms not approved/);
    const blocked = channelExposure("direct", { ...open, saleBlock: { code: "VEHICLE_NOT_CONFIRMED", message: "x" } });
    expect(blocked.exposed).toBe(false);
  });

  it("cites a dated source for every verified rule", () => {
    for (const channel of Object.values(CHANNEL_RULES)) {
      for (const source of channel.sources) {
        expect(source.url).toMatch(/^https:\/\//);
        expect(source.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
      for (const rule of Object.values(channel.rules)) if (rule.status === "verified" && channel.id !== "direct") expect(rule.source).toBeTruthy();
    }
  });
});

describe("2027 three-tour lean plan", () => {
  const real = CHANIA_TOURS.flatMap((t) => t.departures.map((d) => ({ tour: t, d })));

  it("runs at most one tour per date across the plan, core and reserve", () => {
    const dates = real.map(({ d }) => d.date);
    expect(new Set(dates).size).toBe(dates.length);
  });

  it("keeps Aptera off Tuesdays and puts every core Agia Triada date on a Tuesday", () => {
    for (const d of APTERA_DEPARTURES_2027) expect(weekdayOf(d.date)).not.toBe(2);
    for (const d of AGIA_TRIADA_DEPARTURES_2027.filter((x) => x.planStatus === "core")) expect(weekdayOf(d.date)).toBe(2);
  });

  it("fits every Falassarna date to the 6h40 provisional itinerary with 45 min off the ship and a 2h return buffer", () => {
    for (const d of FALASSARNA_DEPARTURES_2027) {
      expect(returnBufferMinutes(d, FALASSARNA_COMMERCIALS.tourDurationMinutes!)).toBeGreaterThanOrEqual(0);
      expect(d.supplier.guide).toBe("not_required");
    }
  });

  it("pools only the supplier-confirmed Aptera vehicles, no guides anywhere, and never treats potential as inventory", () => {
    for (const { tour, d } of real) {
      const pool = resourcePoolFor(d);
      expect(pool.licensedGuides + pool.englishGuides).toBe(0);
      if (tour.product.id === PRODUCT) {
        expect(pool).toMatchObject({ minivan6: 1, sprinter10: 1, maxVehicles: 1, verified: true });
        expect(departureCapacity(d)).toBe(10);
      } else {
        expect(pool).toMatchObject({ minivan6: 0, sprinter10: 0, verified: false });
        expect(departureCapacity(d)).toBe(0);
      }
    }
    expect(SUPPLIER_STATED_POTENTIAL.vehiclesPerDay).toBeLessThanOrEqual(6);
    expect(SUPPLIER_STATED_POTENTIAL.licensedGuidesPerDay).toBeLessThanOrEqual(6);
  });
});

describe("supplier-confirmed flexible vehicle (the 16 Aptera dates)", () => {
  const FLEX = "TEST-APT-2027-06-23-FLEX";
  const AGT_FLEX = "TEST-AGT-2027-06-23-FLEX";
  const allocation = (id: string) => db.query<Json>(`SELECT * FROM departure_allocations WHERE departure_id = ?`, id)[0];

  it.each([4, 6, 7, 10])("sells %i seats at €169 each on the flexible vehicle (minivan to 6, Sprinter from 7)", async (n) => {
    const res = await checkout(body({ departureId: FLEX, guests: { adults: n, children: 0, infants: 0 } }));
    expect(res.status).toBe(200);
    expect(booking(res.json.reference).amount_total_cents).toBe(n * 16900);
    expect(allocation(FLEX)).toMatchObject({ occupied_seats: n, vehicle: n <= 6 ? "minivan6" : "sprinter10" });
    const claim = db.query<Json>(`SELECT * FROM resource_claims WHERE departure_id = ? AND kind = 'vehicle'`, FLEX)[0];
    expect(claim.resource).toBe(n <= 6 ? "minivan6" : "sprinter10");
  });

  it("refuses 11 and counts an infant as a paying seat", async () => {
    const eleven = await checkout(body({ departureId: FLEX, guests: { adults: 10, children: 0, infants: 1 } }));
    expect(eleven.status).toBe(400);
    const res = await checkout(body({ departureId: FLEX, guests: { adults: 3, children: 0, infants: 1 } }));
    expect(res.status).toBe(200);
    expect(hold(res.json.reference).seats).toBe(4);
    expect(booking(res.json.reference).amount_total_cents).toBe(4 * 16900);
  });

  it("counts the flexible vehicle once: a second tour on the date cannot take the other size", async () => {
    const apt = await checkout(body({ departureId: FLEX, guests: { adults: 2, children: 0, infants: 0 } }));
    expect(apt.status).toBe(200);
    const agt = await checkout(tourBody(AGIA_TRIADA_PRODUCT_ID, AGT_FLEX));
    expect(agt.status).toBe(409);
    expect(agt.json.code).toBe("RESOURCES_UNAVAILABLE");
    expect(db.query<Json>(`SELECT COUNT(*) AS n FROM resource_claims WHERE kind = 'vehicle' AND pool_key = ?`, "TEST-POOL-2027-06-23-APT-FLEX")[0].n).toBe(1);
  });

  it("raises an admin notice (only) when cancellations take the flexible Sprinter back to minivan size", async () => {
    const op = { "X-Chania-Operator-Token": "operator-unit-token" };
    const five = await checkout(body({ departureId: FLEX, guests: { adults: 5, children: 0, infants: 0 } }));
    const two = await checkout(body({ departureId: FLEX, guests: { adults: 2, children: 0, infants: 0 } }));
    await payFor(five.json.sessionId);
    await payFor(two.json.sessionId);
    await notifyAllocationChanges(env);
    expect(allocation(FLEX).paid_vehicle).toBe("sprinter10");
    await call("POST", "/api/bookings/operator/decline", { reference: two.json.reference }, op);
    await notifyAllocationChanges(env);
    expect(allocation(FLEX).paid_vehicle).toBe("minivan6");
    const notice = alerts("vehicle_allocation_changed").find((a) => /6-seat minivan/.test(a.message) && /resized/.test(a.message));
    expect(notice).toBeTruthy();
    expect(booking(five.json.reference).status).toBe("requested");
    expect(stripe.refunds).toHaveLength(1);
  });

  it("keeps the 7-day warning and the 72-hour run/cancel decision active on a real confirmed-vehicle date (alert only)", async () => {
    const realId = "APT-2027-05-12";
    const res = await checkout(body({ guests: { adults: 1, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    db.sqlite.prepare(`UPDATE bookings SET departure_id = ? WHERE booking_reference = ?`).run(realId, res.json.reference);
    db.sqlite.prepare(`UPDATE seat_holds SET departure_id = ? WHERE booking_reference = ?`).run(realId, res.json.reference);
    vi.setSystemTime(new Date("2027-05-05T06:00:00Z"));
    const week = await runScheduledJobs(env);
    expect(week.viability.belowMinimum).toContain(realId);
    expect(alerts("below_minimum_warning").some((a) => a.departure_id === realId && /T-168h/.test(a.message))).toBe(true);
    vi.setSystemTime(new Date("2027-05-09T06:00:00Z"));
    const decision = await runScheduledJobs(env);
    expect(decision.departuresBelowMinimum).toContain(realId);
    expect(booking(res.json.reference).status).toBe("action_required");
    expect(stripe.refunds).toHaveLength(0);
  });

  it("states the inclusion to customers and the vehicle/guide status to ops", async () => {
    const res = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }));
    db.sqlite.prepare(`UPDATE bookings SET departure_id = ? WHERE booking_reference = ?`).run("APT-2027-08-30", res.json.reference);
    const row = booking(res.json.reference) as never;
    const customer = Object.fromEntries(departureRows(row, "customer").map((r) => [r.label, r.value]));
    expect(customer.Included).toMatch(/Aptera admission is included/);
    expect(customer["Vehicle status"]).toBeUndefined();
    const ops = Object.fromEntries(departureRows(row, "ops").map((r) => [r.label, r.value]));
    expect(ops["Vehicle status"]).toMatch(/one flexible vehicle, owner-relayed supplier confirmation 2026-10-30; written reference none, Owner confirmed — supplier correspondence retained externally/);
    expect(ops["Guide status"]).toMatch(/^licensed guide per the owner's commercial approval \(owner confirmed — supplier correspondence retained externally\)/);
  });
});

describe("admin operational status for the 16 Aptera dates", () => {
  it("shows the flexible vehicle and the owner approval as the source of guide cover on every date", () => {
    for (const d of APTERA_DEPARTURES_2027) {
      expect(operationalStatus(d)).toBe(
        "vehicle flexible sprinter10/minivan6 · guide per owner approval · supplier booking confirmation and vehicle/guide assignment are recorded per booking",
      );
    }
  });

  it("notes the corrected 9 July schedule row and leaves Agia Triada / Falassarna without a vehicle confirmation", () => {
    const jul9 = APTERA_DEPARTURES_2027.find((d) => d.date === "2027-07-09")!;
    expect(scheduleNote(jul9)).toMatch(/^Site schedule file corrected 2026-10-30 \(was 07:00–18:00\)/);
    for (const d of [...AGIA_TRIADA_DEPARTURES_2027, ...FALASSARNA_DEPARTURES_2027]) {
      expect(operationalStatus(d)).toMatch(/^vehicle NOT confirmed/);
    }
  });
});
