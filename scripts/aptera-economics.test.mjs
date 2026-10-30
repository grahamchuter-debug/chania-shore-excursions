import { describe, expect, it } from "vitest";
import { breakEvenPrice, markupToMargin, netRevenue, report } from "./aptera-economics.mjs";

describe("aptera economics", () => {
  it("distinguishes markup from margin", () => {
    expect(markupToMargin(0.3)).toBeCloseTo(0.2308, 4);
  });

  it("charges the fixed card fee per booking, not per guest", () => {
    const r = netRevenue({ price: 100, pax: 4, percent: 0.02, fixedPerBooking: 0.5, partySize: 2 });
    expect(r.bookings).toBe(2);
    expect(r.fees).toBeCloseTo(9);
    expect(r.net).toBeCloseTo(391);
  });

  it("break-even price recovers cost after fees", () => {
    const price = breakEvenPrice({ cost: 300, pax: 4, percent: 0.25 });
    expect(netRevenue({ price, pax: 4, percent: 0.25 }).net).toBeCloseTo(300);
  });

  it("flags infant pricing below seat cost", () => {
    const text = report({
      supplierNetPerDeparture: 300,
      seatsPerVehicle: 6,
      candidateAdultPrices: [100],
      proposedChildPrice: 80,
      proposedInfantPrice: 20,
      averagePartySize: 2,
      paxScenarios: [3, 6],
      targetMarkupOnCost: 0.3,
      stripe: { scenarios: [{ name: "a", percent: 0.015, fixedPerBooking: 0.2 }, { name: "b", percent: 0.025, fixedPerBooking: 0.2 }] },
      otaCommissions: { rates: [0.25] },
      admission: { adultFull: 10, includedInPrice: false },
    });
    expect(text).toMatch(/infant €20\.00 is \*\*below\*\*/);
    expect(text).toMatch(/23\.1% margin/);
  });
});
