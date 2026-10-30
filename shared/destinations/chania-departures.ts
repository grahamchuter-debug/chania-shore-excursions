import type { DepartureConfig, ScheduleCrossCheck } from "../world-booking/departures";

/**
 * Ancient Aptera & Chania Old Town — 2027 departures.
 *
 * Source list: the 16 "Tier 1" dates from the 2026 Chania 2027 analysis, believed to be the list
 * sent to the local ground partner. No written record of the list actually sent, or of a dated supplier
 * reply, was found in the workspace, so every guide reservation below is unverified.
 *
 * Port times come from that list (which used the cruisetimetables.com source) and are cross-checked
 * against src/data/imported-schedules/chania.json without rewriting that file.
 *
 * Nothing here is sellable: no vehicle is confirmed and no departure is approved for sale.
 */

const SEATS_PER_MINIVAN = 6;

const GUIDE_NOTE =
  "Supplier states two licensed guides are reserved for the specified 2027 cruise dates, subject to vehicle availability and final booking confirmations; date list match unverified.";

const MATCH: ScheduleCrossCheck = { status: "match" };

function tier1(
  date: string,
  shipName: string,
  shipSlug: string,
  cruiseLine: string,
  portArrival: string,
  portDeparture: string,
  scheduleCrossCheck: ScheduleCrossCheck = MATCH,
): DepartureConfig {
  return {
    id: `APT-${date}`,
    date,
    shipName,
    shipSlug,
    cruiseLine,
    portArrival,
    portDeparture,
    timesSource: "Tier 1 supplier list (Chania 2027 analysis, cruisetimetables.com scrape 2026-08-09)",
    scheduleCrossCheck,
    supplier: {
      status: "guide_reserved",
      guidesReserved: 2,
      guideReservationVerified: false,
      vehiclesConfirmed: 0,
      seatsPerVehicle: SEATS_PER_MINIVAN,
      supplierReference: null,
      notes: [GUIDE_NOTE, "Vehicle not confirmed. Do not assume a second vehicle or 12 seats."],
    },
    sellable: { approved: false, approvedBy: null, approvedAt: null },
  };
}

export const APTERA_DEPARTURES_2027: readonly DepartureConfig[] = [
  tier1("2027-05-06", "Celebrity Ascent", "celebrity-ascent", "Celebrity Cruises", "09:00", "18:00"),
  tier1("2027-05-12", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-05-19", "Enchanted Princess", "enchanted-princess", "Princess Cruises", "07:00", "17:00"),
  tier1("2027-06-02", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-06-11", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", {
    status: "match",
    note: "Schedule file spells the ship 'Explorer Of The Seas'.",
  }),
  tier1("2027-06-14", "Resilient Lady", "resilient-lady", "Virgin Voyages", "08:00", "18:00"),
  tier1("2027-07-09", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00", {
    status: "mismatch",
    siteArrival: "07:00",
    siteDeparture: "18:00",
    note: "Known schedule defect: the site file carries 07:00–18:00 copied from another date; the source and the Tier 1 list say 08:00–18:00. Re-verify with Princess before launch.",
  }),
  tier1("2027-07-23", "Scarlet Lady", "scarlet-lady", "Virgin Voyages", "09:00", "18:00"),
  tier1("2027-08-05", "Sun Princess", "sun-princess", "Princess Cruises", "07:00", "17:00"),
  tier1("2027-08-30", "Enchanted Princess", "enchanted-princess", "Princess Cruises", "07:00", "16:00", {
    status: "match",
    note: "Shortest call in the list (9h). Confirm the tour start leaves a return buffer.",
  }),
  tier1("2027-09-03", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", {
    status: "match",
    note: "Schedule file spells the ship 'Explorer Of The Seas'.",
  }),
  tier1("2027-09-15", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-09-23", "Celebrity Xcel", "celebrity-xcel", "Celebrity Cruises", "08:00", "17:00"),
  tier1("2027-10-06", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-10-15", "Sky Princess", "sky-princess", "Princess Cruises", "08:00", "17:00"),
  tier1("2027-10-21", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", {
    status: "match",
    note: "Schedule file spells the ship 'Explorer Of The Seas'.",
  }),
];

function testDeparture(
  id: string,
  date: string,
  shipName: string,
  vehicles: number,
  portArrival = "08:00",
  portDeparture = "18:00",
): DepartureConfig {
  return {
    id,
    date,
    shipName: `${shipName} (TEST)`,
    shipSlug: "test-ship",
    cruiseLine: "TEST",
    portArrival,
    portDeparture,
    timesSource: "TEST ONLY — staging checkout exercise, not a real departure",
    scheduleCrossCheck: { status: "not_found", note: "Test-only row." },
    supplier: {
      status: "vehicle_confirmed",
      guidesReserved: vehicles,
      guideReservationVerified: true,
      vehiclesConfirmed: vehicles,
      seatsPerVehicle: SEATS_PER_MINIVAN,
      supplierReference: "TEST",
      notes: ["TEST ONLY"],
    },
    sellable: { approved: true, approvedBy: "staging-test", approvedAt: "2026-10-30T00:00:00Z" },
    testOnly: true,
  };
}

/**
 * Stripe TEST mode only. The Worker ignores these unless PAYMENTS_MODE=test and
 * STAGING_TEST_DEPARTURES=enabled; the site only bundles them in a test-runtime build,
 * and production builds refuse a test runtime.
 */
export const APTERA_TEST_DEPARTURES: readonly DepartureConfig[] = [
  testDeparture("TEST-2027-05-12-A", "2027-05-12", "Sun Princess", 1),
  testDeparture("TEST-2027-06-02-B", "2027-06-02", "Sun Princess", 2),
  testDeparture("TEST-2027-09-15-C", "2027-09-15", "Sun Princess", 1),
  testDeparture("TEST-2027-10-06-D", "2027-10-06", "Sun Princess", 2),
  testDeparture("TEST-2027-05-11-TUESDAY", "2027-05-11", "Tuesday Check", 1),
  testDeparture("TEST-2026-10-31-CUTOFF", "2026-10-31", "Cutoff Check", 1),
];

export function apteraDepartures(options: { includeTestOnly: boolean }): readonly DepartureConfig[] {
  return options.includeTestOnly ? [...APTERA_DEPARTURES_2027, ...APTERA_TEST_DEPARTURES] : APTERA_DEPARTURES_2027;
}

export function findApteraDeparture(id: string, options: { includeTestOnly: boolean }): DepartureConfig | undefined {
  return apteraDepartures(options).find((d) => d.id === id);
}
