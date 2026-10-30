import { describe, expect, it } from "vitest";
import { departureRow, leakValues, recommendations, workerSecret } from "./chania-economics.mjs";

const tour = (code, guide, perGuest, retail = { adult: 100, child: 100, infant: 100 }, stagingModel = "included") => ({
  code,
  name: code,
  retail,
  guide,
  perGuest: { admissionAdult: 0, admissionChild: 0, admissionInfant: 0, tastingAdult: 0, tastingChild: 0, tastingInfant: 0, ...perGuest },
  stagingModel,
});

const cfg = {
  currency: "EUR",
  ratesSource: "unit test",
  vehicles: {
    minivan6: { seats: 6, vehicle: 101 },
    sprinter10: { seats: 10, vehicle: 121 },
    sprinter19: { seats: 19, vehicle: 201 },
  },
  averagePartySize: 2,
  stripe: { headline: "card", scenarios: [{ name: "card", percent: 0.02, fixedPerBooking: 0.5 }] },
  channels: {
    direct: { status: "verified", commission: 0 },
    viator: { status: "assumed", commission: 0.2 },
    getyourguide: { status: "assumed", commission: 0.22 },
  },
  commissionSensitivity: [0.2],
  tours: {
    "ancient-aptera-chania-old-town": tour("T1", { kind: "licensed", cost: 81, fromSeats: 1 }, { admissionAdult: 7 }, undefined, "customer_payable"),
    "falassarna-honey-olive-oil-wine": tour("T3", { kind: "english", cost: 61, fromSeats: 10 }, { tastingAdult: 13, tastingChild: 6 }, { adult: 100, child: 90, infant: 90 }),
  },
  recommendationTargets: { directMarginAtMinimum: 0.25, otaBreakEvenMaxPax: 5, minimum: 4 },
};
const T1 = cfg.tours["ancient-aptera-chania-old-town"];
const T3 = cfg.tours["falassarna-honey-olive-oil-wine"];

describe("chania economics", () => {
  it("adds admission to cost only in the included model and shows what the customer pays on site", () => {
    const payable = departureRow(cfg, T1, "direct", { adults: 4, children: 0, infants: 0 }, { admissionIncluded: false });
    const included = departureRow(cfg, T1, "direct", { adults: 4, children: 0, infants: 0 }, { admissionIncluded: true });
    expect(payable.cost).toBe(101 + 81);
    expect(payable.customerPaysOnSite).toBe(28);
    expect(included.cost).toBe(101 + 81 + 28);
    expect(included.customerPaysOnSite).toBe(0);
  });

  it("costs tastings by age band and the T3 guide only from 10 seats", () => {
    const nine = departureRow(cfg, T3, "direct", { adults: 9, children: 0, infants: 0 }, { admissionIncluded: true });
    const ten = departureRow(cfg, T3, "direct", { adults: 8, children: 2, infants: 0 }, { admissionIncluded: true });
    expect(nine.guideCost).toBe(0);
    expect(nine.tastingCost).toBe(9 * 13);
    expect(ten.guideCost).toBe(61);
    expect(ten.tastingCost).toBe(8 * 13 + 2 * 6);
    expect(ten.gross).toBe(8 * 100 + 2 * 90);
  });

  it("charges card fees per booking on direct and commission on OTAs, keeping markup and margin separate", () => {
    const direct = departureRow(cfg, T3, "direct", { adults: 4, children: 0, infants: 0 }, { admissionIncluded: true });
    expect(direct.channelFees).toBeCloseTo(400 * 0.02 + 2 * 0.5);
    const ota = departureRow(cfg, T3, "viator", { adults: 4, children: 0, infants: 0 }, { admissionIncluded: true });
    expect(ota.channelFees).toBeCloseTo(80);
    expect(ota.markupOnCost).toBeCloseTo(ota.profit / ota.cost);
    expect(ota.grossMargin).toBeCloseTo(ota.profit / ota.gross);
  });

  it("recommends a price for the configured admission model only and leaves the configured price unchanged", () => {
    const payable = recommendations(cfg, "ancient-aptera-chania-old-town");
    expect(payable.map((r) => r.admissionIncluded)).toEqual([false]);
    const included = recommendations({ ...cfg, tours: { ...cfg.tours, "ancient-aptera-chania-old-town": { ...T1, stagingModel: "included" } } }, "ancient-aptera-chania-old-town");
    expect(included.map((r) => r.admissionIncluded)).toEqual([true]);
    expect(included[0].direct).toBeGreaterThan(payable[0].direct);
    expect(T1.retail.adult).toBe(100);
  });

  it("derives leak values without impossible vehicle + guide combinations", () => {
    const v = leakValues(cfg);
    expect(v.distinctive).toEqual(expect.arrayContaining([101, 121, 201, 81, 61, 182, 202, 282, 182, 262]));
    expect(v.distinctive).not.toContain(101 + 61);
    expect(v.small).toEqual([6, 7, 13]);
    expect(v.percents).toEqual([20, 22]);
  });

  it("builds the Worker secret with per-product costs and private channel economics in cents", () => {
    const s = workerSecret(cfg);
    expect(s.vehicleCents).toEqual({ minivan6: 10100, sprinter10: 12100, sprinter19: 20100 });
    expect(s.products["ancient-aptera-chania-old-town"]).toMatchObject({ guideCents: 8100, guideFromSeats: 1, perAdultCents: 0 });
    expect(s.products["falassarna-honey-olive-oil-wine"]).toMatchObject({ guideCents: 6100, guideFromSeats: 10, perAdultCents: 1300, perChildCents: 600 });
    expect(s.channels.viator).toMatchObject({ status: "assumed", commissionPercent: 20, netCents: { "falassarna-honey-olive-oil-wine": 8000 } });
  });
});
