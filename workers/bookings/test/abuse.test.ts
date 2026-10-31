import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runScheduledJobs } from "../src/cron";
import { purgeAbuseData } from "../src/abuse";
import { CHECKOUT_SESSION_TTL_MS, DEFAULT_HOLD_GRACE_MS, checkoutTimes, holdGraceMs } from "../src/hold-timing";
import { deliverPendingOutbox } from "../src/email";
import { setStripeFactoryForTests } from "../src/stripe";
import { SITEVERIFY_TIMEOUT_MS, verifyTurnstile } from "../src/turnstile";
import { createFakeStripe, type FakeStripe } from "./fake-stripe";
import { createSqliteD1, type SqliteD1 } from "./sqlite-d1";

const PRODUCT = "ancient-aptera-chania-old-town";
/** Minivan only: online cap 6. */
const ONE_VAN = "TEST-2027-05-12-A";
/** 10-seat Sprinter confirmed: online cap 10. */
const SPRINTER = "TEST-2027-06-02-B";
const API = "https://chania-bookings-staging.test";
const PASS_SECRET = "1x0000000000000000000000000000000AA";
const FAIL_SECRET = "2x0000000000000000000000000000000AA";
const DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loosely typed JSON assertions in tests
type Json = Record<string, any>;

let db: SqliteD1;
let stripe: FakeStripe;
let env: Env;
let counter = 0;

type FakeLimiter = RateLimit & { calls: string[] };
function limiter(limit: number): FakeLimiter {
  const counts = new Map<string, number>();
  const calls: string[] = [];
  return {
    calls,
    async limit({ key }: { key: string }) {
      calls.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  };
}

type SentMail = { from: unknown; to: unknown; subject: string; text?: string };
function fakeEmailBinding(fail = false): SendEmail & { sent: SentMail[] } {
  const sent: SentMail[] = [];
  return {
    sent,
    async send(message: unknown) {
      if (fail) throw Object.assign(new Error("destination address customer@example.com is not allowed"), { code: "E_RECIPIENT_NOT_ALLOWED" });
      sent.push(message as SentMail);
      return { messageId: `cf-msg-${sent.length}` };
    },
  } as unknown as SendEmail & { sent: SentMail[] };
}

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
    EMAIL_FROM: "bookings@chaniashoreexcursions.com",
    CORS_ALLOWED_ORIGINS: "http://localhost:3000",
    SITE_BASE_URL: "https://aptera-booking-staging.chania-shore-excursions.pages.dev",
    OPERATOR_PORTAL_BASE_URL: API,
    STRIPE_SECRET_KEY: "sk_test_unit_only",
    STRIPE_WEBHOOK_SECRET: "whsec_unit_test_only",
    OPERATOR_TEST_TOKEN: "operator-unit-token",
    OPS_SYNC_MODE: "off",
    RATE_LIMIT_SALT: "unit-salt",
    ...overrides,
  } as unknown as Env;
}

function body(overrides: Json = {}): Json {
  counter += 1;
  return {
    productId: PRODUCT,
    departureId: SPRINTER,
    bookingSessionId: `wbs-abuse-${counter}`,
    guests: { adults: 1, children: 0, infants: 0 },
    childrenAges: [],
    customer: { name: `Traveller ${counter}`, email: `traveller${counter}@example.com`, phone: "+447700900123" },
    acknowledgements: { request: true, minimumNumbers: true, admissionExcluded: true },
    ...overrides,
  };
}

async function call(method: string, path: string, payload?: unknown, ip = "203.0.113.10", e = env, extra: Record<string, string> = {}) {
  const res = await worker.fetch(
    new Request(`${API}${path}`, {
      method,
      headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...extra },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }),
    e,
  );
  return { status: res.status, json: (await res.json()) as Json, headers: res.headers };
}

const checkout = (payload: Json, ip = "203.0.113.10", e = env) => call("POST", "/api/bookings/checkout", payload, ip, e);

async function webhook(type: string, object: unknown, e = env) {
  const evt = stripe.event(type, object);
  const res = await worker.fetch(
    new Request(`${API}/api/stripe/webhook`, {
      method: "POST",
      headers: { "stripe-signature": evt.signature, "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
      body: evt.payload,
    }),
    e,
  );
  return { status: res.status, json: (await res.json()) as Json };
}

const payFor = (sessionId: string, e = env) => webhook("checkout.session.completed", stripe.complete(sessionId), e);
const booking = (ref: string) => db.query<Json>(`SELECT * FROM bookings WHERE booking_reference = ?`, ref)[0];
const hold = (ref: string) => db.query<Json>(`SELECT * FROM seat_holds WHERE booking_reference = ?`, ref)[0];
const alerts = (kind: string) => db.query<Json>(`SELECT * FROM ops_alerts WHERE kind = ?`, kind);
const activeHolds = () => db.query<Json>(`SELECT * FROM seat_holds WHERE status = 'held'`).length;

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
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("abuse protection: burst limits (Workers Rate Limiting bindings)", () => {
  it("stops a bot burst from one connection before any hold or Stripe session is created", async () => {
    env = makeEnv({ RL_CHECKOUT_IP: limiter(5), RL_CHECKOUT_EMAIL: limiter(50) });
    const results = [];
    for (let i = 0; i < 12; i += 1) results.push(await checkout(body(), "198.51.100.66"));
    const ok = results.filter((r) => r.status === 200).length;
    const limited = results.filter((r) => r.status === 429);
    expect(ok).toBe(4); // the fifth is refused by the per-connection active-hold cap, the rest by the burst limit
    expect(limited.every((r) => ["RATE_LIMITED", "TOO_MANY_HOLDS"].includes(r.json.code))).toBe(true);
    expect(limited.some((r) => r.json.code === "RATE_LIMITED" && r.headers.get("retry-after") === "60")).toBe(true);
    expect(stripe.createCalls).toHaveLength(4);
    expect(activeHolds()).toBe(4);
    // Another connection (another family) is unaffected.
    expect((await checkout(body(), "192.0.2.44")).status).toBe(200);
  });

  it("keys the binding by keyed hashes, never by the raw IP or email", async () => {
    const ipLimiter = limiter(100);
    const emailLimiter = limiter(100);
    env = makeEnv({ RL_CHECKOUT_IP: ipLimiter, RL_CHECKOUT_EMAIL: emailLimiter });
    await checkout(body({ customer: { name: "A B", email: "private@example.com", phone: "+447700900123" } }), "198.51.100.7");
    expect(ipLimiter.calls[0]).toMatch(/^checkout-ip:[0-9a-f]{32}$/);
    expect(emailLimiter.calls[0]).toMatch(/^checkout-email:[0-9a-f]{32}$/);
    expect(JSON.stringify([ipLimiter.calls, emailLimiter.calls])).not.toMatch(/198\.51|private@/);
  });

  it("rate-limits availability polling per connection", async () => {
    env = makeEnv({ RL_AVAILABILITY_IP: limiter(3) });
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await call("GET", `/api/bookings/availability?productId=${PRODUCT}`, undefined, "198.51.100.9")).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect((await call("GET", `/api/bookings/availability?productId=${PRODUCT}`, undefined, "192.0.2.10")).status).toBe(200);
  });

  it("never applies to the Stripe webhook, even when every limiter is exhausted", async () => {
    const res = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }));
    env = makeEnv({ RL_CHECKOUT_IP: limiter(0), RL_CHECKOUT_EMAIL: limiter(0), RL_AVAILABILITY_IP: limiter(0), CHECKOUT_LIMIT_IP_HOURLY: "5" });
    for (let i = 0; i < 3; i += 1) expect((await checkout(body())).status).toBe(429);
    const paid = await payFor(res.json.sessionId);
    expect(paid.status).toBe(200);
    expect(booking(res.json.reference)).toMatchObject({ status: "requested", payment_status: "paid" });
  });

  it("allows the request when a binding errors (the D1 caps still apply)", async () => {
    const broken = { limit: async () => { throw new Error("binding unavailable"); } } as unknown as RateLimit;
    env = makeEnv({ RL_CHECKOUT_IP: broken, RL_CHECKOUT_EMAIL: broken });
    expect((await checkout(body())).status).toBe(200);
  });
});

describe("abuse protection: D1 caps on new holds", () => {
  it("caps concurrent unpaid holds per connection (4) and per email (2)", async () => {
    const ip = "198.51.100.20";
    for (let i = 0; i < 4; i += 1) expect((await checkout(body(), ip)).status).toBe(200);
    const fifth = await checkout(body(), ip);
    expect(fifth.status).toBe(429);
    expect(fifth.json.code).toBe("TOO_MANY_HOLDS");
    expect(fifth.json.message).toMatch(/No payment was taken/);

    const email = { name: "Same Person", email: "same@example.com", phone: "+447700900123" };
    expect((await checkout(body({ customer: email }), "192.0.2.1")).status).toBe(200);
    expect((await checkout(body({ customer: email }), "192.0.2.2")).status).toBe(200);
    const third = await checkout(body({ customer: email }), "192.0.2.3");
    expect(third.json.code).toBe("TOO_MANY_HOLDS");
  });

  it("caps unpaid seats one connection holds on a departure at one full booking (10)", async () => {
    const ip = "198.51.100.30";
    expect((await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }), ip)).status).toBe(200);
    const more = await checkout(body({ guests: { adults: 6, children: 0, infants: 0 } }), ip);
    expect(more.status).toBe(429);
    expect(more.json.code).toBe("TOO_MANY_HOLDS");
    // A family of 10 on its own is never refused.
    db.sqlite.exec("DELETE FROM seat_holds; DELETE FROM checkout_clients;");
    expect((await checkout(body({ guests: { adults: 10, children: 0, infants: 0 } }), ip)).status).toBe(200);
  });

  it("caps new checkout holds per connection per hour (20) without counting refused attempts", async () => {
    const ip = "198.51.100.40";
    const session = "wbs-hourly";
    for (let i = 0; i < 20; i += 1) {
      const r = await checkout(body({ bookingSessionId: session, guests: { adults: 1 + (i % 3), children: 0, infants: 0 } }), ip);
      expect(r.status).toBe(200);
    }
    const blocked = await checkout(body({ bookingSessionId: session }), ip);
    expect(blocked.status).toBe(429);
    expect(blocked.json.code).toBe("RATE_LIMITED");
    expect(activeHolds()).toBe(1); // each new checkout replaced the previous one from the same browser session
    vi.setSystemTime(new Date(Date.now() + 61 * 60_000));
    expect((await checkout(body({ bookingSessionId: session }), ip)).status).toBe(200);
  });

  it("lets several families behind one ship connection book at once", async () => {
    const shipWifi = "100.64.0.1";
    const families = await Promise.all(
      [3, 2, 4].map((adults, i) => checkout(body({ departureId: i === 2 ? ONE_VAN : SPRINTER, guests: { adults, children: 0, infants: 0 } }), shipWifi)),
    );
    expect(families.map((f) => f.status)).toEqual([200, 200, 200]);
  });
});

describe("legitimate retries are idempotent and never blocked", () => {
  it("returns the same hold and Checkout Session for repeated identical submissions (no extra holds, no cap use)", async () => {
    env = makeEnv({ CHECKOUT_LIMIT_IP_HOURLY: "5", CHECKOUT_LIMIT_EMAIL_HOURLY: "3" });
    const payload = body({ guests: { adults: 4, children: 0, infants: 0 } });
    const first = await checkout(payload);
    for (let i = 0; i < 10; i += 1) {
      const again = await checkout(payload);
      expect(again.status).toBe(200);
      expect(again.json).toMatchObject({ reused: true, sessionId: first.json.sessionId, reference: first.json.reference });
    }
    expect(stripe.createCalls).toHaveLength(1);
    expect(activeHolds()).toBe(1);
  });

  it("returns the winner's session to a double-clicked (simultaneous) submission", async () => {
    const payload = body({ guests: { adults: 2, children: 0, infants: 0 } });
    const [a, b] = await Promise.all([checkout(payload), checkout(payload)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json.sessionId).toBe(b.json.sessionId);
    expect(activeHolds()).toBe(1);
  });

  it("keeps the hold through a card decline and reuses the open session on retry", async () => {
    const payload = body({ guests: { adults: 3, children: 0, infants: 0 } });
    const first = await checkout(payload);
    const session = stripe.sessions.get(first.json.sessionId)!;
    await webhook("payment_intent.payment_failed", {
      id: "pi_test_declined",
      object: "payment_intent",
      metadata: { ...session.metadata },
      last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" },
    });
    expect(hold(first.json.reference).status).toBe("held");
    const retry = await checkout(payload);
    expect(retry.json).toMatchObject({ reused: true, sessionId: first.json.sessionId });
    await payFor(first.json.sessionId);
    expect(booking(first.json.reference)).toMatchObject({ status: "requested", payment_status: "paid" });
  });

  it("lets the back button change the party: the old hold is replaced, not counted against the caps", async () => {
    env = makeEnv({ MAX_ACTIVE_HOLDS_PER_EMAIL: "1" });
    const session = "wbs-back-button";
    const customer = { name: "Back Button", email: "back@example.com", phone: "+447700900123" };
    const first = await checkout(body({ bookingSessionId: session, customer, guests: { adults: 2, children: 0, infants: 0 } }));
    const changed = await checkout(body({ bookingSessionId: session, customer, guests: { adults: 5, children: 0, infants: 0 } }));
    expect(changed.status).toBe(200);
    expect(hold(first.json.reference).status).toBe("released");
    expect(stripe.sessions.get(first.json.sessionId)!.status).toBe("expired");
    expect(activeHolds()).toBe(1);
  });
});

describe("seat holds: duration, expiry and late payments", () => {
  it("holds seats for the 31-minute Checkout Session plus a 5-minute grace by default (36 minutes)", async () => {
    const res = await checkout(body());
    const sessionExpiry = (stripe.createCalls[0].params.expires_at as number) * 1000;
    expect(sessionExpiry - Date.now()).toBe(CHECKOUT_SESSION_TTL_MS);
    expect(new Date(hold(res.json.reference).expires_at).getTime() - sessionExpiry).toBe(DEFAULT_HOLD_GRACE_MS);
    expect(res.json.holdExpiresAt).toBe(new Date(Date.now() + 36 * 60_000).toISOString());
  });

  it("bounds HOLD_GRACE_MINUTES to 2–15 and honours the staging short-hold hook only on TEST staging", () => {
    expect(holdGraceMs({ HOLD_GRACE_MINUTES: "0" })).toBe(2 * 60_000);
    expect(holdGraceMs({ HOLD_GRACE_MINUTES: "99" })).toBe(15 * 60_000);
    const now = new Date();
    const staging = checkoutTimes({ PAYMENTS_MODE: "test", STAGING_TEST_DEPARTURES: "enabled", STAGING_HOLD_TTL_SECONDS: "60" }, now);
    expect(staging.holdExpiresAt.getTime() - now.getTime()).toBe(60_000);
    for (const e of [
      { PAYMENTS_MODE: "live", STAGING_TEST_DEPARTURES: "enabled", STAGING_HOLD_TTL_SECONDS: "60" },
      { PAYMENTS_MODE: "test", STAGING_TEST_DEPARTURES: "disabled", STAGING_HOLD_TTL_SECONDS: "60" },
    ]) {
      expect(checkoutTimes(e, now).holdExpiresAt.getTime() - now.getTime()).toBe(36 * 60_000);
    }
  });

  it("confirms a payment completed just before the hold lapses, with no late-payment alert", async () => {
    const res = await checkout(body({ departureId: ONE_VAN, guests: { adults: 4, children: 0, infants: 0 } }));
    vi.setSystemTime(new Date(Date.now() + 35 * 60_000));
    await payFor(res.json.sessionId);
    expect(booking(res.json.reference)).toMatchObject({ status: "requested", payment_status: "paid" });
    expect(hold(res.json.reference).status).toBe("paid");
    expect(alerts("late_payment_reacquired")).toHaveLength(0);
  });

  it("re-secures the seats for a payment that arrives after the hold lapsed when they are still free (info alert, no refund)", async () => {
    const res = await checkout(body({ departureId: ONE_VAN, guests: { adults: 4, children: 0, infants: 0 } }));
    vi.setSystemTime(new Date(Date.now() + 40 * 60_000));
    await payFor(res.json.sessionId);
    expect(booking(res.json.reference)).toMatchObject({ status: "requested", payment_status: "paid" });
    expect(hold(res.json.reference).status).toBe("paid");
    const late = alerts("late_payment_reacquired");
    expect(late).toHaveLength(1);
    expect(late[0].severity).toBe("info");
    expect(stripe.refunds).toHaveLength(0);
  });

  it("flags (never refunds) a late payment whose seats were taken by another customer", async () => {
    env = makeEnv({ STAGING_HOLD_TTL_SECONDS: "60" });
    const first = await checkout(body({ departureId: ONE_VAN, guests: { adults: 4, children: 0, infants: 0 } }), "192.0.2.50");
    vi.setSystemTime(new Date(Date.now() + 2 * 60_000));
    const second = await checkout(body({ departureId: ONE_VAN, guests: { adults: 4, children: 0, infants: 0 } }), "192.0.2.51");
    expect(second.status).toBe(200);
    await payFor(first.json.sessionId);
    expect(booking(first.json.reference)).toMatchObject({ status: "action_required", payment_status: "paid", action_reason: "no_seat_at_payment" });
    expect(alerts("paid_without_inventory")[0].severity).toBe("critical");
    expect(stripe.refunds).toHaveLength(0);
  });

  it("lets exactly one of several simultaneous checkouts take the last seats", async () => {
    await checkout(body({ departureId: ONE_VAN, guests: { adults: 4, children: 0, infants: 0 } }), "192.0.2.60");
    const racers = await Promise.all(
      ["192.0.2.61", "192.0.2.62", "192.0.2.63"].map((ip) => checkout(body({ departureId: ONE_VAN, guests: { adults: 2, children: 0, infants: 0 } }), ip)),
    );
    expect(racers.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(racers.filter((r) => r.status === 409).every((r) => r.json.code === "SOLD_OUT")).toBe(true);
    const taken = db.query<Json>(`SELECT SUM(seats) AS n FROM seat_holds WHERE departure_id = ? AND status = 'held'`, ONE_VAN)[0].n;
    expect(taken).toBe(6);
  });

  it("cron reconciles a paid session whose webhook never arrived and expires a still-open one", async () => {
    const paidLost = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }), "192.0.2.70");
    const abandoned = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }), "192.0.2.71");
    stripe.complete(paidLost.json.sessionId); // paid in Stripe, webhook lost
    vi.setSystemTime(new Date(Date.now() + 37 * 60_000));
    await runScheduledJobs(env);
    expect(booking(paidLost.json.reference)).toMatchObject({ status: "requested", payment_status: "paid" });
    expect(hold(paidLost.json.reference).status).toBe("paid");
    expect(alerts("webhook_missed")).toHaveLength(1);
    expect(stripe.sessions.get(abandoned.json.sessionId)!.status).toBe("expired");
    expect(booking(abandoned.json.reference).status).toBe("cancelled");
  });

  it("staging cleanup hook releases unpaid TEST holds only with the operator token, never paid ones", async () => {
    const unpaid = await checkout(body(), "192.0.2.80");
    const paid = await checkout(body(), "192.0.2.81");
    await payFor(paid.json.sessionId);
    const denied = await call("POST", "/api/bookings/operator/release-test-holds", {}, "192.0.2.82");
    expect(denied.status).toBe(403);
    const ok = await call("POST", "/api/bookings/operator/release-test-holds", {}, "192.0.2.82", env, { "x-chania-operator-token": "operator-unit-token" });
    expect(ok.json).toMatchObject({ ok: true, released: 1, sessionsExpired: 1 });
    expect(hold(unpaid.json.reference).status).toBe("released");
    expect(hold(paid.json.reference).status).toBe("paid");
    const live = await call("POST", "/api/bookings/operator/release-test-holds", {}, "192.0.2.82", makeEnv({ PAYMENTS_MODE: "live" }), {
      "x-chania-operator-token": "operator-unit-token",
    });
    expect(live.status).toBe(404);
  });

  it("purges only technical abuse data older than 48 hours", async () => {
    await checkout(body(), "192.0.2.90");
    vi.setSystemTime(new Date(Date.now() + 49 * 60 * 60_000));
    await checkout(body(), "192.0.2.91");
    const purged = await purgeAbuseData(env);
    expect(purged).toEqual({ attempts: 1, clients: 1 });
    expect(db.query<Json>(`SELECT COUNT(*) AS n FROM bookings`)[0].n).toBe(2);
  });
});

describe("Turnstile (behind TURNSTILE_MODE)", () => {
  function siteverify(success: boolean, extra: Json = {}) {
    const fn = vi.fn(async (_url: string, init: RequestInit) => {
      const form = init.body as FormData;
      const secret = form.get("secret");
      const ok = success && secret === PASS_SECRET && form.get("response") === DUMMY_TOKEN;
      return new Response(JSON.stringify({ success: ok, "error-codes": ok ? [] : ["invalid-input-response"], hostname: "example.com", ...extra }));
    });
    vi.stubGlobal("fetch", fn);
    return fn;
  }

  it("is off by default (no Siteverify call)", async () => {
    const fn = siteverify(true);
    expect((await checkout(body())).status).toBe(200);
    expect(fn).not.toHaveBeenCalled();
  });

  it("enforce + always-pass test secret: a token passes, a missing token is refused before any hold", async () => {
    env = makeEnv({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: PASS_SECRET });
    const fn = siteverify(true);
    const ok = await checkout(body({ turnstileToken: DUMMY_TOKEN }));
    expect(ok.status).toBe(200);
    expect(fn).toHaveBeenCalledTimes(1);
    const missing = await checkout(body());
    expect(missing.status).toBe(403);
    expect(missing.json.code).toBe("TURNSTILE_FAILED");
    expect(stripe.createCalls).toHaveLength(1);
    expect(activeHolds()).toBe(1);
  });

  it("enforce + always-fail test secret refuses, and an unreachable Siteverify fails closed", async () => {
    env = makeEnv({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: FAIL_SECRET });
    siteverify(true);
    expect((await checkout(body({ turnstileToken: DUMMY_TOKEN }))).json.code).toBe("TURNSTILE_FAILED");
    env = makeEnv({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: PASS_SECRET });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const down = await checkout(body({ turnstileToken: DUMMY_TOKEN }));
    expect(down.status).toBe(503);
    expect(down.json.code).toBe("TURNSTILE_UNAVAILABLE");
    expect(stripe.createCalls).toHaveLength(0);
  });

  it("an idempotent retry reuses its session without a fresh token", async () => {
    env = makeEnv({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: PASS_SECRET });
    siteverify(true);
    const payload = body({ turnstileToken: DUMMY_TOKEN });
    const first = await checkout(payload);
    const retry = await checkout({ ...payload, turnstileToken: undefined });
    expect(retry.json).toMatchObject({ reused: true, sessionId: first.json.sessionId });
  });

  it("refuses Cloudflare's dummy secrets in live mode and checks hostnames when configured", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ success: true, hostname: "example.com" })));
    expect(await verifyTurnstile({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: PASS_SECRET, PAYMENTS_MODE: "live" }, DUMMY_TOKEN, null, fetcher)).toMatchObject({
      ok: false,
      reason: "test_secret_in_live",
    });
    expect(
      await verifyTurnstile({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: PASS_SECRET, TURNSTILE_EXPECTED_HOSTNAMES: "chaniashoreexcursions.com" }, DUMMY_TOKEN, null, fetcher),
    ).toMatchObject({ ok: false, reason: "hostname_mismatch" });
    expect(await verifyTurnstile({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: PASS_SECRET }, DUMMY_TOKEN, null, fetcher)).toEqual({ ok: true });
  });

  it("with a real secret, requires the checkout action and the expected hostname", async () => {
    const real = { TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: "0x4AAAAAAAreal-secret-for-tests", TURNSTILE_EXPECTED_HOSTNAMES: "chaniashoreexcursions.com,www.chaniashoreexcursions.com" };
    const reply = (o: Json) => vi.fn(async () => new Response(JSON.stringify({ success: true, ...o })));
    expect(await verifyTurnstile(real, "tok", null, reply({ hostname: "www.chaniashoreexcursions.com", action: "checkout" }))).toEqual({ ok: true });
    expect(await verifyTurnstile(real, "tok", null, reply({ hostname: "chaniashoreexcursions.com", action: "login" }))).toMatchObject({ ok: false, reason: "action_mismatch" });
    expect(await verifyTurnstile(real, "tok", null, reply({ hostname: "chaniashoreexcursions.com" }))).toMatchObject({ ok: false, reason: "action_mismatch" });
    expect(await verifyTurnstile(real, "tok", null, reply({ hostname: "evil.example", action: "checkout" }))).toMatchObject({ ok: false, reason: "hostname_mismatch" });
    const spent = vi.fn(async () => new Response(JSON.stringify({ success: false, "error-codes": ["timeout-or-duplicate"] })));
    expect(await verifyTurnstile(real, "tok", null, spent)).toMatchObject({ ok: false, code: "TURNSTILE_FAILED", reason: "timeout-or-duplicate" });
  });

  it("fails closed when Siteverify does not answer within the timeout", async () => {
    const hang = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
    }));
    const outcome = await verifyTurnstile({ TURNSTILE_MODE: "enforce", TURNSTILE_SECRET_KEY: PASS_SECRET }, DUMMY_TOKEN, null, hang as unknown as typeof fetch, 20);
    expect(outcome).toMatchObject({ ok: false, code: "TURNSTILE_UNAVAILABLE", reason: "unreachable" });
    expect(SITEVERIFY_TIMEOUT_MS).toBe(5000);
  });
});

describe("email: Cloudflare Email Sending path", () => {
  it("delivers alerts and booking emails through the send_email binding, redirecting customers to the internal inbox", async () => {
    const binding = fakeEmailBinding();
    env = makeEnv({ EMAIL_DELIVERY: "cloudflare", EMAIL: binding });
    const res = await checkout(body({ guests: { adults: 2, children: 0, infants: 0 } }));
    await payFor(res.json.sessionId);
    await deliverPendingOutbox(env);
    const rows = db.query<Json>(`SELECT kind, status, provider_message_id FROM email_outbox WHERE booking_reference = ? ORDER BY kind`, res.json.reference);
    expect(rows.map((r) => [r.kind, r.status])).toEqual([
      ["customer_requested", "sent"],
      ["ops_request", "sent"],
    ]);
    expect(rows.every((r) => /^cf-msg-\d+$/.test(r.provider_message_id))).toBe(true);
    expect(binding.sent.map((m) => m.to)).toEqual(binding.sent.map(() => "info@wowatour.com"));
    expect(binding.sent[0].from).toEqual({ email: "bookings@chaniashoreexcursions.com", name: "Chania Shore Excursions" });
    expect(binding.sent.some((m) => m.subject.startsWith("[STAGING → for "))).toBe(true);
  });

  it("records a provider failure without addresses in the error and raises an alert", async () => {
    env = makeEnv({ EMAIL_DELIVERY: "cloudflare", EMAIL: fakeEmailBinding(true) });
    const res = await checkout(body());
    await payFor(res.json.sessionId);
    await deliverPendingOutbox(env);
    const failed = db.query<Json>(`SELECT last_error FROM email_outbox WHERE booking_reference = ? AND status = 'failed'`, res.json.reference);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[0].last_error).toContain("E_RECIPIENT_NOT_ALLOWED");
    expect(failed.every((f) => !String(f.last_error).includes("customer@example.com"))).toBe(true);
    expect(alerts("email_delivery_failed").length).toBeGreaterThan(0);
  });

  it("fails clearly when the binding is missing", async () => {
    env = makeEnv({ EMAIL_DELIVERY: "cloudflare" });
    const res = await checkout(body());
    await payFor(res.json.sessionId);
    await deliverPendingOutbox(env);
    const failed = db.query<Json>(`SELECT last_error FROM email_outbox WHERE booking_reference = ? AND status = 'failed'`, res.json.reference);
    expect(failed[0].last_error).toMatch(/send_email binding is not configured/);
  });

  it("routes new-booking operations email to OPS_NOTIFY_EMAIL when set", async () => {
    const binding = fakeEmailBinding();
    env = makeEnv({ EMAIL_DELIVERY: "cloudflare", EMAIL: binding, OPS_NOTIFY_EMAIL: "ops-desk@wowatour.com", EMAIL_RECIPIENT_ALLOWLIST: "info@wowatour.com,ops-desk@wowatour.com" });
    const res = await checkout(body());
    await payFor(res.json.sessionId);
    const ops = db.query<Json>(`SELECT payload_json FROM email_outbox WHERE booking_reference = ? AND kind = 'ops_request'`, res.json.reference)[0];
    expect(JSON.parse(ops.payload_json).to).toBe("ops-desk@wowatour.com");
  });

  it("staging test-email hook sends one internal message and reports the provider message id", async () => {
    const binding = fakeEmailBinding();
    env = makeEnv({ EMAIL_DELIVERY: "cloudflare", EMAIL: binding });
    const res = await call("POST", "/api/bookings/operator/test-email", {}, "192.0.2.9", env, { "x-chania-operator-token": "operator-unit-token" });
    expect(res.json).toMatchObject({ ok: true, provider: "cloudflare", to: "i***@wowatour.com", outbox: { status: "sent", provider_message_id: "cf-msg-1" } });
    expect(binding.sent[0].to).toBe("info@wowatour.com");
  });
});

describe("session lookup", () => {
  it("never looks up another site's Checkout Session in the shared Stripe account", async () => {
    const res = await checkout(body());
    const retrieve = vi.spyOn(stripe.client.checkout.sessions, "retrieve");
    const foreign = await call("GET", "/api/bookings/session?session_id=cs_test_other_site", undefined);
    expect(foreign.json).toMatchObject({ ok: true, sessionStatus: null, reference: null });
    expect(retrieve).not.toHaveBeenCalled();
    const own = await call("GET", `/api/bookings/session?session_id=${res.json.sessionId}`, undefined);
    expect(own.json.sessionStatus).toBe("open");
    expect(retrieve).toHaveBeenCalledTimes(1);
  });
});
