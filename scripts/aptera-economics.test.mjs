import { describe, expect, it } from "vitest";
import { breakEvenPax, channelFees, departureCost, report, row, workerSecret } from "./aptera-economics.mjs";

const cfg = {
  currency: "EUR",
  seatPrice: 100,
  ratesSource: "unit test",
  vehicles: {
    minivan6: { label: "small", seats: 6, vehicle: 100 },
    sprinter10: { label: "medium", seats: 10, vehicle: 120 },
    sprinter19: { label: "large", seats: 19, vehicle: 200 },
  },
  guidePerDeparture: 80,
  tastingPerSeat: 0,
  averagePartySize: 2,
  stripe: { scenarios: [{ name: "EEA card", percent: 0.02, fixedPerBooking: 0.5 }] },
  otaCommissions: { rates: [0.25] },
  admission: { perSeat: 10, reducedPerSeat: 5, includedInPrice: false },
};

describe("aptera economics", () => {
  it("charges the fixed card fee per booking, not per seat", () => {
    expect(channelFees(cfg, { kind: "direct", percent: 0.02, fixedPerBooking: 0.5 }, 4)).toBeCloseTo(9);
  });

  it("adds admission to cost only when it is included in the price", () => {
    expect(departureCost(cfg, "minivan6", 4)).toBe(180);
    expect(departureCost({ ...cfg, admission: { ...cfg.admission, includedInPrice: true } }, "minivan6", 4)).toBe(220);
  });

  it("separates markup on cost from gross margin", () => {
    const r = row(cfg, { kind: "ota", percent: 0.25 }, "minivan6", 4);
    expect(r.profit).toBeCloseTo(120);
    expect(r.markup).toBeCloseTo(120 / 180);
    expect(r.margin).toBeCloseTo(0.3);
  });

  it("finds break-even passengers per vehicle and channel", () => {
    expect(breakEvenPax(cfg, { kind: "direct", percent: 0.02, fixedPerBooking: 0.5 }, "minivan6")).toBe(2);
    expect(breakEvenPax(cfg, { kind: "ota", percent: 0.25 }, "sprinter19")).toBe(4);
  });

  it("marks passenger counts above a vehicle's seats instead of pricing them", () => {
    const text = report(cfg);
    expect(text).toMatch(/\| 7 \| — \| — \| — \| exceeds 6 seats/);
    expect(text).toMatch(/\| 19 \| €1900\.00/);
  });

  it("builds the Worker secret in cents", () => {
    expect(JSON.parse(workerSecret(cfg))).toMatchObject({
      vehicleCents: { minivan6: 10000, sprinter10: 12000, sprinter19: 20000 },
      guideCents: 8000,
      stripeFeePercent: 2,
      stripeFeeFixedCents: 50,
    });
  });
});
