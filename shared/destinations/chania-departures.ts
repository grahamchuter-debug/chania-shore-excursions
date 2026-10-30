import type { DepartureConfig, GuideStatus, ScheduleCrossCheck, VehicleAvailability } from "../world-booking/departures";

/**
 * Chania 2027 departures for the three scheduled tours.
 *
 * Ancient Aptera: the 16 "Tier 1" dates from the 2026 Chania 2027 analysis, believed to be the list
 * sent to the local ground partner. The lean plan keeps 12 as core and 4 as reserves (never shown or
 * sold until promoted). Agia Triada and Falassarna dates come from the 2027 three-tour analysis
 * (one tour per date in the base plan). No written record of a dated supplier reply was found, so every
 * guide reservation is unverified and nothing here is sellable: no vehicle size is confirmed for any
 * date, no guide is confirmed and no departure is approved for sale.
 *
 * Port times are cross-checked against src/data/imported-schedules/chania.json without rewriting it.
 */

const NO_VEHICLE_CONFIRMED: VehicleAvailability = {
  minivan6: "unconfirmed",
  sprinter10: "unconfirmed",
  sprinter19: "manual_only",
};

const GUIDE_NOTE =
  "Supplier states two licensed guides are reserved for the specified 2027 cruise dates, subject to vehicle availability and final booking confirmations; date list match unverified.";

const MATCH: ScheduleCrossCheck = { status: "match" };

const APTERA_OPENING = {
  status: "published_pattern" as const,
  note: "Closed Tuesdays, Easter Sunday and the observed Labour Day. 2027 hours not yet published (2026: 08:00 to 18:00–20:00 by season).",
};

const AGIA_TRIADA_OPENING_PATTERN = {
  status: "published_pattern" as const,
  note: "Open daily 08:00–sunset in summer (chaniatourism.gr, visitgreece.gr). Hours can change on feast days.",
};

type Row = {
  date: string;
  shipName: string;
  shipSlug: string;
  cruiseLine: string;
  portArrival: string;
  portDeparture: string;
  scheduleCrossCheck?: ScheduleCrossCheck;
  planStatus?: "core" | "reserve";
  opening?: DepartureConfig["opening"];
};

function departure(
  prefix: string,
  row: Row,
  supplier: { guide: GuideStatus; guidesReserved: number | null; notes: readonly string[] },
  timesSource: string,
): DepartureConfig {
  return {
    id: `${prefix}-${row.date}`,
    date: row.date,
    shipName: row.shipName,
    shipSlug: row.shipSlug,
    cruiseLine: row.cruiseLine,
    portArrival: row.portArrival,
    portDeparture: row.portDeparture,
    timesSource,
    scheduleCrossCheck: row.scheduleCrossCheck ?? MATCH,
    supplier: {
      vehicles: NO_VEHICLE_CONFIRMED,
      guide: supplier.guide,
      guidesReserved: supplier.guidesReserved,
      guideReservationVerified: false,
      supplierReference: null,
      notes: [...supplier.notes, "No vehicle size confirmed for this date. Do not assume the 10-seat Sprinter or a second vehicle."],
    },
    sellable: { approved: false, approvedBy: null, approvedAt: null },
    planStatus: row.planStatus ?? "core",
    ...(row.opening ? { opening: row.opening } : {}),
  };
}

function tier1(
  date: string,
  shipName: string,
  shipSlug: string,
  cruiseLine: string,
  portArrival: string,
  portDeparture: string,
  scheduleCrossCheck: ScheduleCrossCheck = MATCH,
  planStatus: "core" | "reserve" = "core",
): DepartureConfig {
  return departure(
    "APT",
    { date, shipName, shipSlug, cruiseLine, portArrival, portDeparture, scheduleCrossCheck, planStatus, opening: APTERA_OPENING },
    { guide: "reserved", guidesReserved: 2, notes: [GUIDE_NOTE] },
    "Tier 1 supplier list (Chania 2027 analysis, cruisetimetables.com scrape 2026-08-09)",
  );
}

const EXPLORER_SPELLING: ScheduleCrossCheck = { status: "match", note: "Schedule file spells the ship 'Explorer Of The Seas'." };

export const APTERA_DEPARTURES_2027: readonly DepartureConfig[] = [
  // Reserve: early-season 9h call, single ship; promote only if May demand appears.
  tier1("2027-05-06", "Celebrity Ascent", "celebrity-ascent", "Celebrity Cruises", "09:00", "18:00", MATCH, "reserve"),
  tier1("2027-05-12", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-05-19", "Enchanted Princess", "enchanted-princess", "Princess Cruises", "07:00", "17:00"),
  tier1("2027-06-02", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-06-11", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", EXPLORER_SPELLING),
  tier1("2027-06-14", "Resilient Lady", "resilient-lady", "Virgin Voyages", "08:00", "18:00"),
  tier1("2027-07-09", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00", {
    status: "mismatch",
    siteArrival: "07:00",
    siteDeparture: "18:00",
    note: "Known schedule defect: the site file carries 07:00–18:00; every Sun Princess itinerary in the raw cruisetimetables.com pages (2027-07/08 offsets) and the Tier 1 list say 08:00–18:00. Re-verify with Princess before launch.",
  }),
  tier1("2027-07-23", "Scarlet Lady", "scarlet-lady", "Virgin Voyages", "09:00", "18:00"),
  tier1("2027-08-05", "Sun Princess", "sun-princess", "Princess Cruises", "07:00", "17:00"),
  // Reserve: shortest call in the list (9h, 16:00 sailing) in peak heat.
  tier1("2027-08-30", "Enchanted Princess", "enchanted-princess", "Princess Cruises", "07:00", "16:00", {
    status: "match",
    note: "Shortest call in the list (9h). Confirm the tour start leaves a return buffer.",
  }, "reserve"),
  tier1("2027-09-03", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", EXPLORER_SPELLING),
  tier1("2027-09-15", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  // Reserve: September already has two core dates.
  tier1("2027-09-23", "Celebrity Xcel", "celebrity-xcel", "Celebrity Cruises", "08:00", "17:00", MATCH, "reserve"),
  tier1("2027-10-06", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-10-15", "Sky Princess", "sky-princess", "Princess Cruises", "08:00", "17:00"),
  // Reserve: October already has two core dates; late-season demand unproven.
  tier1("2027-10-21", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", EXPLORER_SPELLING, "reserve"),
];

const THREE_TOUR_SOURCE = "Chania 2027 three-tour analysis (cruisetimetables.com raw pages, 2026-10)";

function agiaTriada(row: Row): DepartureConfig {
  return departure(
    "AGT",
    { opening: AGIA_TRIADA_OPENING_PATTERN, ...row },
    { guide: "unconfirmed", guidesReserved: null, notes: ["Licensed guide required; not yet requested from the supplier for this date."] },
    THREE_TOUR_SOURCE,
  );
}

function falassarna(row: Row): DepartureConfig {
  return departure(
    "FAL",
    {
      opening: { status: "published_pattern", note: "Beach open access. Tasting venues and their hours to be confirmed by the supplier." },
      ...row,
    },
    {
      guide: "not_required",
      guidesReserved: null,
      notes: ["Driver-led below 10 passengers. An English-speaking guide is needed only when 10 seats are sold."],
    },
    THREE_TOUR_SOURCE,
  );
}

function siteMismatch(siteArrival: string, siteDeparture: string): ScheduleCrossCheck {
  return {
    status: "mismatch",
    siteArrival,
    siteDeparture,
    note: `Site schedule file carries ${siteArrival}–${siteDeparture}; the raw cruise-line source used here differs. Re-verify before launch.`,
  };
}

/** Eight Tuesdays (Ancient Aptera is closed on Tuesdays), spread June–October. */
export const AGIA_TRIADA_DEPARTURES_2027: readonly DepartureConfig[] = [
  agiaTriada({ date: "2027-05-18", shipName: "Scarlet Lady", shipSlug: "scarlet-lady", cruiseLine: "Virgin Voyages", portArrival: "09:00", portDeparture: "17:00", planStatus: "reserve" }),
  agiaTriada({ date: "2027-06-15", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "07:00", portDeparture: "16:00" }),
  agiaTriada({
    date: "2027-06-22",
    shipName: "Sun Princess",
    shipSlug: "sun-princess",
    cruiseLine: "Princess Cruises",
    portArrival: "07:00",
    portDeparture: "18:00",
    opening: {
      status: "to_verify",
      note: "Day after the Holy Trinity patronal feast (Pentecost 20 June, Whit Monday 21 June 2027). Confirm the monastery is open to visitors.",
    },
  }),
  agiaTriada({ date: "2027-06-29", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "07:00", portDeparture: "16:00" }),
  agiaTriada({ date: "2027-07-06", shipName: "Scarlet Lady", shipSlug: "scarlet-lady", cruiseLine: "Virgin Voyages", portArrival: "09:00", portDeparture: "17:00" }),
  agiaTriada({ date: "2027-07-13", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "07:00", portDeparture: "16:00" }),
  agiaTriada({ date: "2027-08-03", shipName: "Sun Princess", shipSlug: "sun-princess", cruiseLine: "Princess Cruises", portArrival: "07:00", portDeparture: "17:00" }),
  agiaTriada({ date: "2027-08-10", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "07:00", portDeparture: "16:00" }),
  agiaTriada({ date: "2027-10-26", shipName: "Celebrity Ascent", shipSlug: "celebrity-ascent", cruiseLine: "Celebrity Cruises", portArrival: "08:00", portDeparture: "17:00" }),
];

/** Seven long calls (≥9.5h) that fit the 6h40 provisional duration with the conservative return buffer. */
export const FALASSARNA_DEPARTURES_2027: readonly DepartureConfig[] = [
  falassarna({ date: "2027-06-06", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "08:00", portDeparture: "18:00", scheduleCrossCheck: siteMismatch("07:00", "17:00") }),
  falassarna({ date: "2027-06-08", shipName: "Scarlet Lady", shipSlug: "scarlet-lady", cruiseLine: "Virgin Voyages", portArrival: "08:30", portDeparture: "18:00" }),
  falassarna({ date: "2027-07-03", shipName: "Sun Princess", shipSlug: "sun-princess", cruiseLine: "Princess Cruises", portArrival: "08:00", portDeparture: "18:00", scheduleCrossCheck: siteMismatch("07:00", "18:00") }),
  falassarna({ date: "2027-08-25", shipName: "Sun Princess", shipSlug: "sun-princess", cruiseLine: "Princess Cruises", portArrival: "08:00", portDeparture: "18:00", scheduleCrossCheck: siteMismatch("07:00", "17:00") }),
  falassarna({ date: "2027-09-06", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "07:00", portDeparture: "17:00", scheduleCrossCheck: siteMismatch("07:00", "16:00") }),
  falassarna({ date: "2027-09-14", shipName: "Scarlet Lady", shipSlug: "scarlet-lady", cruiseLine: "Virgin Voyages", portArrival: "08:00", portDeparture: "18:00" }),
  falassarna({ date: "2027-09-21", shipName: "Scarlet Lady", shipSlug: "scarlet-lady", cruiseLine: "Virgin Voyages", portArrival: "08:00", portDeparture: "18:00" }),
];

function testDeparture(
  id: string,
  date: string,
  shipName: string,
  vehicles: Partial<VehicleAvailability>,
  portArrival = "08:00",
  portDeparture = "18:00",
  extra: Partial<DepartureConfig> & { guide?: GuideStatus } = {},
): DepartureConfig {
  const { guide = "confirmed", ...rest } = extra;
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
      vehicles: { ...NO_VEHICLE_CONFIRMED, ...vehicles },
      guide,
      guidesReserved: guide === "not_required" ? null : 1,
      guideReservationVerified: guide !== "not_required",
      supplierReference: "TEST",
      notes: ["TEST ONLY"],
    },
    sellable: { approved: true, approvedBy: "staging-test", approvedAt: "2026-10-30T00:00:00Z" },
    testOnly: true,
    ...rest,
  };
}

const MINIVAN_ONLY: Partial<VehicleAvailability> = { minivan6: "confirmed" };
const SPRINTER_CONFIRMED: Partial<VehicleAvailability> = { minivan6: "confirmed", sprinter10: "confirmed" };
const SPRINTER_GUARANTEED: Partial<VehicleAvailability> = { minivan6: "confirmed", sprinter10: "guaranteed" };

/** Shared supplier pools used by the cross-tour contention TEST rows (see chania-resources.ts). */
export const TEST_POOL_ONE_GUIDE = "TEST-POOL-2027-06-16-ONE-GUIDE";
export const TEST_POOL_ONE_VEHICLE = "TEST-POOL-2027-06-17-ONE-VEHICLE";

/**
 * Stripe TEST mode only. The Worker ignores these unless PAYMENTS_MODE=test and
 * STAGING_TEST_DEPARTURES=enabled; the site only bundles them in a test-runtime build,
 * and production builds refuse a test runtime.
 * A and C cap at 6 (minivan only); B (Sprinter confirmed) and D (Sprinter guaranteed) cap at 10.
 */
export const APTERA_TEST_DEPARTURES: readonly DepartureConfig[] = [
  testDeparture("TEST-2027-05-12-A", "2027-05-12", "Sun Princess", MINIVAN_ONLY),
  testDeparture("TEST-2027-06-02-B", "2027-06-02", "Sun Princess", SPRINTER_CONFIRMED),
  testDeparture("TEST-2027-09-15-C", "2027-09-15", "Sun Princess", MINIVAN_ONLY),
  testDeparture("TEST-2027-10-06-D", "2027-10-06", "Sun Princess", SPRINTER_GUARANTEED),
  testDeparture("TEST-2027-05-11-TUESDAY", "2027-05-11", "Tuesday Check", MINIVAN_ONLY),
  testDeparture("TEST-2026-10-31-CUTOFF", "2026-10-31", "Cutoff Check", MINIVAN_ONLY),
  testDeparture("TEST-APT-2027-06-16-POOL", "2027-06-16", "Shared Guide Pool", SPRINTER_CONFIRMED, "08:00", "18:00", { resourcePool: TEST_POOL_ONE_GUIDE }),
  testDeparture("TEST-APT-2027-06-17-POOL", "2027-06-17", "Shared Vehicle Pool", MINIVAN_ONLY, "08:00", "18:00", { resourcePool: TEST_POOL_ONE_VEHICLE }),
];

export const AGIA_TRIADA_TEST_DEPARTURES: readonly DepartureConfig[] = [
  testDeparture("TEST-AGT-2027-06-15-TUESDAY", "2027-06-15", "Tuesday Monastery", SPRINTER_CONFIRMED),
  testDeparture("TEST-AGT-2027-06-22-OPENING", "2027-06-22", "Opening To Verify", SPRINTER_CONFIRMED, "07:00", "18:00", {
    opening: { status: "to_verify", note: "TEST: holiday opening to verify." },
  }),
  testDeparture("TEST-AGT-2027-06-16-POOL", "2027-06-16", "Shared Guide Pool", SPRINTER_CONFIRMED, "08:00", "18:00", { resourcePool: TEST_POOL_ONE_GUIDE }),
  testDeparture("TEST-AGT-2027-06-17-POOL", "2027-06-17", "Shared Vehicle Pool", MINIVAN_ONLY, "08:00", "18:00", { resourcePool: TEST_POOL_ONE_VEHICLE }),
];

export const FALASSARNA_TEST_DEPARTURES: readonly DepartureConfig[] = [
  testDeparture("TEST-FAL-2027-06-06-GUIDE", "2027-06-06", "Falassarna With Guide", SPRINTER_CONFIRMED, "08:00", "18:00", {
    guide: "not_required",
    resourcePool: "TEST-POOL-FAL-GUIDE",
  }),
  testDeparture("TEST-FAL-2027-06-07-NOGUIDE", "2027-06-07", "Falassarna No Guide", SPRINTER_CONFIRMED, "08:00", "18:00", {
    guide: "not_required",
    resourcePool: "TEST-POOL-FAL-NOGUIDE",
  }),
  testDeparture("TEST-FAL-2027-06-09-SHORT", "2027-06-09", "Short Call", SPRINTER_CONFIRMED, "08:00", "16:00", { guide: "not_required" }),
];

export function apteraDepartures(options: { includeTestOnly: boolean }): readonly DepartureConfig[] {
  return options.includeTestOnly ? [...APTERA_DEPARTURES_2027, ...APTERA_TEST_DEPARTURES] : APTERA_DEPARTURES_2027;
}

export function findApteraDeparture(id: string, options: { includeTestOnly: boolean }): DepartureConfig | undefined {
  return apteraDepartures(options).find((d) => d.id === id);
}
