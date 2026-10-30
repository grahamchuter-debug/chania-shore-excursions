import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APPROVAL_PHRASE, PRODUCTION_BOOKINGS_API, STAGING_BOOKINGS_API, checkLiveBuild } from "./lib/booking-live.mjs";

const ROOT = "/repo";
const NOW = new Date("2027-04-01T10:00:00Z");
const approval = (over = {}) => ({
  approval: "chania-booking-live",
  phrase: APPROVAL_PHRASE,
  approvedBy: "Owner",
  approvedAt: "2027-04-01T09:00:00Z",
  expiresAt: "2027-04-05T09:00:00Z",
  products: ["ancient-aptera-chania-old-town"],
  bookingsApiUrl: PRODUCTION_BOOKINGS_API,
  ...over,
});
const env = (over = {}) => ({
  NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME: "live",
  NEXT_PUBLIC_BOOKINGS_API_URL: PRODUCTION_BOOKINGS_API,
  CHANIA_BOOKING_LIVE_PRODUCTS: "ancient-aptera-chania-old-town",
  CHANIA_BOOKING_LIVE_APPROVAL_FILE: "/secure/approval.json",
  ...over,
});
const run = (e, a = approval()) => checkLiveBuild(e, { root: ROOT, now: NOW, readFile: () => JSON.stringify(a) });

describe("booking-live build gate", () => {
  it("accepts the owner-approved Aptera-only production build", () => {
    expect(run(env())).toMatchObject({ ok: true, errors: [], rehearsal: false, products: ["ancient-aptera-chania-old-town"] });
  });

  it("refuses without an approval file, or with an unreadable one", () => {
    expect(run(env({ CHANIA_BOOKING_LIVE_APPROVAL_FILE: "" })).errors.join()).toMatch(/APPROVAL_FILE is not set/);
    const r = checkLiveBuild(env(), { root: ROOT, now: NOW, readFile: () => { throw new Error("ENOENT"); } });
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/unreadable/);
  });

  it("refuses products other than Ancient Aptera (Agia Triada, Falassarna draft) and an empty list", () => {
    for (const p of ["agia-triada-prophet-elias-old-town", "falassarna-honey-olive-oil-wine", "ancient-aptera-chania-old-town,agia-triada-prophet-elias-old-town"]) {
      const r = run(env({ CHANIA_BOOKING_LIVE_PRODUCTS: p }), approval({ products: p.split(",") }));
      expect(r.ok).toBe(false);
      expect(r.errors.join()).toMatch(/not eligible/);
    }
    expect(run(env({ CHANIA_BOOKING_LIVE_PRODUCTS: "" })).errors.join()).toMatch(/is empty/);
  });

  it("requires the production Worker URL and a matching approval", () => {
    expect(run(env({ NEXT_PUBLIC_BOOKINGS_API_URL: STAGING_BOOKINGS_API })).errors.join()).toMatch(/must be the production bookings Worker/);
    expect(run(env({ NEXT_PUBLIC_BOOKINGS_API_URL: "https://evil.example" })).ok).toBe(false);
    expect(run(env({ NEXT_PUBLIC_BOOKINGS_API_URL: `${PRODUCTION_BOOKINGS_API}/` })).ok).toBe(true);
    expect(run(env(), approval({ bookingsApiUrl: "https://other.example" })).errors.join()).toMatch(/bookingsApiUrl does not match/);
  });

  it("rejects a wrong phrase, missing approver, future, expired or over-long approvals and product mismatch", () => {
    expect(run(env(), approval({ phrase: "yes" })).errors.join()).toMatch(/phrase/);
    expect(run(env(), approval({ approval: "other" })).ok).toBe(false);
    expect(run(env(), approval({ approvedBy: " " })).errors.join()).toMatch(/approvedBy/);
    expect(run(env(), approval({ approvedAt: "2027-04-02T09:00:00Z" })).errors.join()).toMatch(/future/);
    expect(run(env(), approval({ expiresAt: "2027-04-01T09:30:00Z" })).errors.join()).toMatch(/expired/);
    expect(run(env(), approval({ expiresAt: "2027-04-30T09:00:00Z" })).errors.join()).toMatch(/more than 14 days/);
    expect(run(env(), approval({ approvedAt: "not a date" })).ok).toBe(false);
    expect(run(env(), approval({ products: [] })).errors.join()).toMatch(/products do not match/);
  });

  it("keeps the approval out of the public repository", () => {
    expect(run(env({ CHANIA_BOOKING_LIVE_APPROVAL_FILE: "config/booking-live-approval.json" })).errors.join()).toMatch(/config\/private/);
    expect(run(env({ CHANIA_BOOKING_LIVE_APPROVAL_FILE: "config/private/booking-live-approval.json" })).ok).toBe(true);
    expect(run(env({ CHANIA_BOOKING_LIVE_APPROVAL_FILE: "/Users/owner/approvals/aptera.json" })).ok).toBe(true);
  });

  it("refuses the Turnstile TEST site key and test-build switches in a production live build", () => {
    expect(run(env({ NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA" })).errors.join()).toMatch(/TEST key/);
    expect(run(env({ NEXT_PUBLIC_TURNSTILE_SITE_KEY: "0x4AAAAAAAexampleSiteKey" })).ok).toBe(true);
    expect(run(env({ ALLOW_NON_PRODUCTION_BOOKING_BUILD: "1" })).ok).toBe(false);
    expect(run(env({ NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME: "test" })).ok).toBe(false);
  });

  it("allows a staging rehearsal only with both rehearsal switches, and never against production", () => {
    const rehearsalEnv = env({ CHANIA_BOOKING_LIVE_REHEARSAL: "1", NEXT_PUBLIC_BOOKINGS_API_URL: STAGING_BOOKINGS_API, NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA" });
    expect(run(rehearsalEnv, approval({ bookingsApiUrl: STAGING_BOOKINGS_API, rehearsal: true }))).toMatchObject({ ok: true, rehearsal: true });
    expect(run(rehearsalEnv, approval({ bookingsApiUrl: STAGING_BOOKINGS_API })).errors.join()).toMatch(/needs "rehearsal": true/);
    expect(run(env({ CHANIA_BOOKING_LIVE_REHEARSAL: "1" }), approval({ rehearsal: true })).errors.join()).toMatch(/must use the staging Worker/);
    expect(run(env(), approval({ rehearsal: true })).errors.join()).toMatch(/rehearsal approval file cannot authorise/);
  });

  it("ships an example approval that can never pass (expired, example approver)", () => {
    const example = JSON.parse(readFileSync(join(import.meta.dirname, "../config/booking-live-approval.example.json"), "utf8"));
    expect(example.phrase).toBe(APPROVAL_PHRASE);
    const r = run(env(), example);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toMatch(/expired/);
  });
});
