import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { createSqliteD1, type SqliteD1 } from "./sqlite-d1";
import { AGIA_TRIADA_2028_SUN_PRINCESS_ID, AGIA_TRIADA_DEPARTURES_2027, AGIA_TRIADA_DEPARTURES_2028 } from "../../../shared/destinations/chania-departures";
import { departureSaleBlock } from "../../../shared/world-booking/departures";
import { AGIA_TRIADA_COMMERCIALS } from "../../../shared/destinations/chania-products";

const TOKEN = "operator-unit-token";

function makeEnv(db: SqliteD1) {
  return {
    DB: db,
    PAYMENTS_MODE: "test",
    BOOKINGS_ENABLED: "true",
    OPERATOR_TEST_TOKEN: TOKEN,
    EMAIL_SENDING_ENABLED: "false",
    CORS_ALLOWED_ORIGINS: "http://localhost:3000",
    SITE_BASE_URL: "http://localhost:3000",
    STRIPE_SECRET_KEY: "sk_test_x",
    STRIPE_WEBHOOK_SECRET: "whsec_x",
  } as unknown as Env;
}

async function call(env: Env, method: string, path: string, body?: string) {
  const res = await worker.fetch(
    new Request(`https://chania-bookings-staging.test${path}`, {
      method,
      headers: body ? { "content-type": "application/x-www-form-urlencoded" } : undefined,
      body,
    }),
    env,
  );
  return { status: res.status, text: await res.text() };
}

describe("2028 Sun Princess departure", () => {
  it("is listed separately from the 2027 Agia Triada dates and stays unsellable", () => {
    expect(AGIA_TRIADA_DEPARTURES_2028).toHaveLength(1);
    expect(AGIA_TRIADA_DEPARTURES_2028[0]).toMatchObject({
      id: AGIA_TRIADA_2028_SUN_PRINCESS_ID,
      date: "2028-04-06",
      shipName: "Sun Princess",
      portArrival: "07:00",
      portDeparture: "17:00",
      launchControl: "owner_approval",
    });
    expect(AGIA_TRIADA_DEPARTURES_2027.every((d) => d.date.startsWith("2027-"))).toBe(true);
    const block = departureSaleBlock({
      departure: AGIA_TRIADA_DEPARTURES_2028[0]!,
      commercials: AGIA_TRIADA_COMMERCIALS,
      runtime: "live",
      now: new Date("2027-01-01T00:00:00Z"),
    });
    expect(block?.code).toBe("VEHICLE_NOT_CONFIRMED");
  });

  it("appears on Agia Triada availability and stays closed for sale", async () => {
    const db = createSqliteD1();
    const env = makeEnv(db);
    const res = await worker.fetch(
      new Request("https://chania-bookings-staging.test/api/bookings/availability?productId=agia-triada-prophet-elias-old-town"),
      env,
    );
    const json = (await res.json()) as { ok: boolean; departures: { id: string; date: string; status: string; blockCode: string | null }[] };
    expect(res.status).toBe(200);
    const listed = json.departures.find((d) => d.id === AGIA_TRIADA_2028_SUN_PRINCESS_ID);
    expect(listed).toMatchObject({ date: "2028-04-06", status: "not_open" });
    expect(json.departures.filter((d) => d.date.startsWith("2027-")).length).toBeGreaterThan(0);
    expect(json.departures.filter((d) => d.date.startsWith("2028-"))).toHaveLength(1);
  });
});

describe("supplier departure acceptance portal", () => {
  let db: SqliteD1;
  let env: Env;

  beforeEach(() => {
    db = createSqliteD1();
    env = makeEnv(db);
  });

  it("rejects a missing token", async () => {
    const res = await call(env, "GET", "/supplier/departures");
    expect(res.status).toBe(403);
  });

  it("lists 2027 and 2028 proposed departures as awaiting confirmation", async () => {
    const res = await call(env, "GET", `/supplier/departures?t=${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain("APT-2027-05-06");
    expect(res.text).toContain("AGT-2027-06-15");
    expect(res.text).toContain(AGIA_TRIADA_2028_SUN_PRINCESS_ID);
    expect(res.text).toContain("Awaiting supplier confirmation");
    expect(res.text).toContain("2028 dates are kept separate from the 2027 commercial target");
    expect(res.text).toContain("vehicle and guide costs");
    expect(res.text).toContain("four paying passengers");
    expect(res.text).not.toMatch(/moysidis/i);
  });

  it("records accept, decline and alternative without opening sale or refunding", async () => {
    const accept = await call(env, "POST", "/supplier/departures/action", `t=${TOKEN}&departureId=${AGIA_TRIADA_2028_SUN_PRINCESS_ID}&action=accept`);
    expect(accept.status).toBe(200);
    expect(db.query<{ status: string }>(`SELECT status FROM supplier_departure_responses WHERE departure_id = ?`, AGIA_TRIADA_2028_SUN_PRINCESS_ID)[0]?.status).toBe("accepted");

    const decline = await call(env, "POST", "/supplier/departures/action", `t=${TOKEN}&departureId=AGT-2027-06-15&action=decline`);
    expect(decline.status).toBe(200);
    const alert = db.query<{ kind: string; message: string }>(`SELECT kind, message FROM ops_alerts WHERE departure_id = ?`, "AGT-2027-06-15")[0];
    expect(alert?.kind).toBe("supplier_departure_declined");
    expect(alert?.message).toMatch(/alternative tour or issue a full refund/i);
    expect(alert?.message).toMatch(/No refund has been issued automatically/);

    const alt = await call(
      env,
      "POST",
      "/supplier/departures/action",
      `t=${TOKEN}&departureId=AGT-2027-06-29&action=alternative&alternativeNote=${encodeURIComponent("Start 30 minutes later")}`,
    );
    expect(alt.status).toBe(200);
    expect(db.query<{ status: string; alternative_note: string }>(`SELECT status, alternative_note FROM supplier_departure_responses WHERE departure_id = ?`, "AGT-2027-06-29")[0]).toMatchObject({
      status: "alternative_proposed",
      alternative_note: "Start 30 minutes later",
    });
  });
});
