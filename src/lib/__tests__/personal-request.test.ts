import { describe, expect, it } from "vitest";
import { excursions } from "@/data/excursions";
import { ENQ_CHQ_Z8Q987, PERSONALISED_REQUEST_PATHS } from "@/lib/personal-request";

describe("ENQ-CHQ-Z8Q987 personalised request", () => {
  it("is tied to the published Agia Triada Monastery & Chania excursion", () => {
    expect(excursions.some((e) => e.slug === ENQ_CHQ_Z8Q987.productSlug)).toBe(true);
    expect(ENQ_CHQ_Z8Q987.productTitle).toBe("Agia Triada Monastery & Chania");
  });

  it("records the verified Sun Princess sailing without commercial supplier data", () => {
    expect(ENQ_CHQ_Z8Q987.enquiryRef).toBe("ENQ-CHQ-Z8Q987");
    expect(ENQ_CHQ_Z8Q987.ship).toBe("Sun Princess");
    expect(ENQ_CHQ_Z8Q987.travelDate).toBe("2028-04-06");
    expect(ENQ_CHQ_Z8Q987.guests).toBe("2");
    expect(ENQ_CHQ_Z8Q987.path).toBe("/request/enq-chq-z8q987");
    expect(ENQ_CHQ_Z8Q987.departureId).toBe("AGT-2028-04-06");
    expect(ENQ_CHQ_Z8Q987.bookingPath).toContain("departure=AGT-2028-04-06");
    expect(ENQ_CHQ_Z8Q987.proposedRetailEur).toBe(154);
    expect(ENQ_CHQ_Z8Q987.proposedMinimumPaying).toBe(4);
    const blob = JSON.stringify(ENQ_CHQ_Z8Q987).toLowerCase();
    expect(blob).not.toMatch(/shore excursions group|euchpvtwine|moysidis|1008\.99|898/);
  });

  it("keeps the request path out of the public catalogue list", () => {
    expect(PERSONALISED_REQUEST_PATHS).toEqual(["/request/enq-chq-z8q987"]);
  });
});
