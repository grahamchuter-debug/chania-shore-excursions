import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runScheduledJobs } from "../src/cron";
import { deliverPendingOutbox, routeRecipient } from "../src/email";
import { setStripeFactoryForTests } from "../src/stripe";
import { sanitizeAttribution } from "../src/checkout-input";
import { APTERA_DEPARTURES_2027 } from "../../../shared/destinations/chania-departures";
import { APTERA_COMMERCIALS } from "../../../shared/destinations/chania-products";
import { departureCapacity, departureSaleBlock, weekdayOf } from "../../../shared/world-booking/departures";
import { paymentRows } from "../src/notify";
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
    expect((call0.line_items as Json[])[0]).toMatchObject({ quantity: 2, price_data: { unit_amount: 15400 } });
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
      [2, 15400],
      [2, 15400],
    ]);
  });

  it("gives infants a seat at the full €154 seat price", async () => {
    const res = await checkout(body({ guests: { adults: 2, children: 0, infants: 1 } }));
    expect(res.status).toBe(200);
    expect(hold(res.json.reference).seats).toBe(3);
    expect(booking(res.json.reference).amount_total_cents).toBe(3 * 15400);
    const items = stripe.createCalls.at(-1)!.params.line_items as Json[];
    expect(items.at(-1)).toMatchObject({ quantity: 1, price_data: { unit_amount: 15400 } });
  });

  it.each([4, 6, 7, 10])("accepts a party of %i on a departure with the 10-seat Sprinter confirmed", async (n) => {
    const res = await checkout(body({ departureId: SPRINTER, guests: { adults: n, children: 0, infants: 0 } }));
    expect(res.status).toBe(200);
    expect(booking(res.json.reference).amount_total_cents).toBe(n * 15400);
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
  it("refuses real 2027 departures until a vehicle is confirmed", async () => {
    const real = APTERA_DEPARTURES_2027[0];
    const res = await checkout(body({ departureId: real.id }));
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("VEHICLE_NOT_CONFIRMED");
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

  it("refuses unapproved prices without the staging override", async () => {
    const res = await checkout(body(), makeEnv({ STAGING_ALLOW_UNAPPROVED_PRICE: "false" }));
    expect(res.json.code).toBe("PRICE_NOT_APPROVED");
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
    const real = res.json.departures.find((d: Json) => d.id === APTERA_DEPARTURES_2027[0].id);
    expect(real).toMatchObject({ status: "not_open", blockCode: "VEHICLE_NOT_CONFIRMED", seatsRemaining: null });
    expect(res.json.pricing).toMatchObject({ adult: 154, child: 154, infant: 154, proposedNotApproved: true });
    expect(res.json.maxSeatsPerBooking).toBe(10);
    expect(one.seatCap).toBe(6);
    expect(res.json.departures.find((d: Json) => d.id === SPRINTER).seatCap).toBe(10);
  });

  it("hides prices and TEST departures when the staging overrides are off", async () => {
    const res = await call("GET", `/api/bookings/availability?productId=${PRODUCT}`, undefined, {}, makeEnv({ STAGING_ALLOW_UNAPPROVED_PRICE: "false", STAGING_TEST_DEPARTURES: "disabled" }));
    expect(res.json.pricing).toBeNull();
    expect(res.json.departures.some((d: Json) => d.testOnly)).toBe(false);
    expect(res.json.departures).toHaveLength(16);
  });
});

describe("email routing guard", () => {
  it("redirects every non-allowlisted recipient to Wow A Tour outside live mode", () => {
    const e = { PAYMENTS_MODE: "test", EMAIL_RECIPIENT_ALLOWLIST: "info@wowatour.com", EMAIL_TEST_REDIRECT: "info@wowatour.com" };
    expect(routeRecipient(e, "customer@example.com")).toEqual({ to: "info@wowatour.com", redirectedFrom: "customer@example.com" });
    expect(routeRecipient(e, "bookings@ground-partner.example")).toEqual({ to: "info@wowatour.com", redirectedFrom: "bookings@ground-partner.example" });
    expect(routeRecipient(e, "INFO@wowatour.com")).toEqual({ to: "info@wowatour.com", redirectedFrom: null });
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
  it("has 16 real departures, none sellable today, none on a Tuesday", () => {
    expect(APTERA_DEPARTURES_2027).toHaveLength(16);
    for (const d of APTERA_DEPARTURES_2027) {
      expect(d.testOnly).toBeFalsy();
      expect(d.sellable.approved).toBe(false);
      expect(weekdayOf(d.date)).not.toBe(2);
      const block = departureSaleBlock({ departure: d, commercials: APTERA_COMMERCIALS, runtime: "live", now: new Date("2027-01-01T00:00:00Z") });
      expect(block?.code).toBe("VEHICLE_NOT_CONFIRMED");
    }
  });

  it("keeps the price unapproved until the owner signs off", () => {
    expect(APTERA_COMMERCIALS.priceApproval.approved).toBe(false);
  });

  it("has no vehicle size confirmed and only unverified guide reservations on any real date", () => {
    for (const d of APTERA_DEPARTURES_2027) {
      expect(d.supplier.vehicles).toEqual({ minivan6: "unconfirmed", sprinter10: "unconfirmed", sprinter19: "manual_only" });
      expect(d.supplier.guide).toBe("reserved");
      expect(d.supplier.guideReservationVerified).toBe(false);
      expect(departureCapacity(d)).toBe(0);
    }
  });
});

const COSTS = JSON.stringify({
  currency: "EUR",
  vehicleCents: { minivan6: 11100, sprinter10: 22200, sprinter19: 33300 },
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
    for (const secret of ["111", "222", "333", "44.00", "11100", "22200", "33300", "4400", "vehicleCents", "guideCents"]) {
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
