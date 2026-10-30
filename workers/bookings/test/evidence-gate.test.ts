import { describe, expect, it } from "vitest";
import {
  APTERA_DEPARTURES_2027,
  APTERA_GUIDE_COVERAGE,
  APTERA_VEHICLE_CONFIRMATION,
  guideCoverageVerified,
} from "../../../shared/destinations/chania-departures";

const HASH = "a".repeat(64);
const SHA256_HEX = /^[0-9a-f]{64}$/;

describe("supplier evidence gate", () => {
  it("counts a guide-coverage date only with the flag, a written reference and a SHA-256 evidence hash", () => {
    expect(guideCoverageVerified(undefined)).toBe(false);
    expect(guideCoverageVerified({ confirmed: true, writtenReference: null, evidenceSha256: null })).toBe(false);
    expect(guideCoverageVerified({ confirmed: true, writtenReference: "2026-11-02 email", evidenceSha256: null })).toBe(false);
    expect(guideCoverageVerified({ confirmed: true, writtenReference: "2026-11-02 email", evidenceSha256: "not-a-hash" })).toBe(false);
    expect(guideCoverageVerified({ confirmed: true, writtenReference: "2026-11-02 email", evidenceSha256: HASH.toUpperCase() })).toBe(false);
    expect(guideCoverageVerified({ confirmed: true, writtenReference: "  ", evidenceSha256: HASH })).toBe(false);
    expect(guideCoverageVerified({ confirmed: false, writtenReference: "2026-11-02 email", evidenceSha256: HASH })).toBe(false);
    expect(guideCoverageVerified({ confirmed: true, writtenReference: "2026-11-02 email", evidenceSha256: HASH })).toBe(true);
  });

  it("refuses any committed coverage flag that lacks its evidence hash", () => {
    for (const [date, entry] of Object.entries(APTERA_GUIDE_COVERAGE)) {
      if (entry.confirmed) {
        expect(entry.evidenceSha256, `${date} is flagged confirmed without an evidence hash`).toMatch(SHA256_HEX);
        expect(entry.writtenReference?.trim(), `${date} is flagged confirmed without a written reference`).toBeTruthy();
      }
    }
  });

  it("keeps guideReservationVerified in step with the evidence-backed coverage", () => {
    for (const d of APTERA_DEPARTURES_2027) {
      expect(d.supplier.guideReservationVerified).toBe(guideCoverageVerified(APTERA_GUIDE_COVERAGE[d.date]));
    }
    expect(Object.keys(APTERA_GUIDE_COVERAGE).sort()).toEqual(APTERA_DEPARTURES_2027.map((d) => d.date).sort());
  });

  it("only marks the vehicle written copy as filed with a recorded evidence hash", () => {
    if (APTERA_VEHICLE_CONFIRMATION.writtenCopyFiled) {
      expect(APTERA_VEHICLE_CONFIRMATION.evidenceSha256).toMatch(SHA256_HEX);
      expect(APTERA_VEHICLE_CONFIRMATION.writtenReference?.trim()).toBeTruthy();
    } else {
      expect(APTERA_VEHICLE_CONFIRMATION.evidenceSha256 ?? null).toBeNull();
    }
  });

  it("states today's evidence position honestly: nothing filed, gate closed", () => {
    expect(Object.values(APTERA_GUIDE_COVERAGE).every((e) => !e.confirmed && e.evidenceSha256 === null)).toBe(true);
    expect(APTERA_VEHICLE_CONFIRMATION.writtenCopyFiled).toBe(false);
    for (const d of APTERA_DEPARTURES_2027) expect(d.releaseGate).toMatchObject({ open: false, coveredDates: 0, requiredDates: 16 });
  });
});
