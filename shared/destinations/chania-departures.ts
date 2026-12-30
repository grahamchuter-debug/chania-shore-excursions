import type {
  DepartureConfig,
  GuideStatus,
  ScheduleCrossCheck,
  VehicleAvailability,
  VehicleConfirmationRecord,
} from "../world-booking/departures";
import { OWNER_CONFIRMED_LABEL } from "../world-booking/owner-approval";

/**
 * Chania 2027 departures for the three scheduled tours.
 *
 * Ancient Aptera: the 16 "Tier 1" dates from the 2026 Chania 2027 analysis. The owner relayed the local
 * partner's agreement (2026-10-30/31) to these 16 dates, with a flexible vehicle up to ten passengers
 * (6-seat minivan or 10-seat Sprinter as bookings require) and licensed guides reserved. These dates are
 * owner-controlled (`launchControl: "owner_approval"`): each sells only under the owner's commercial
 * approval recorded in the admin (D1) AND the owner's explicit per-date release for sale. The approval is
 * labelled "Owner confirmed — supplier correspondence retained externally"; it is not independent
 * verification, and filing correspondence is optional.
 * Agia Triada and Falassarna dates come from the 2027 three-tour analysis (one tour per date in the
 * base plan); no vehicle size or guide is confirmed for them and none is approved for sale.
 *
 * Port times are cross-checked against src/data/imported-schedules/chania.json. Five Princess rows in that
 * file were corrected on 2026-10-30 after verification (docs/schedule-corrections.md).
 */

const NO_VEHICLE_CONFIRMED: VehicleAvailability = {
  minivan6: "unconfirmed",
  sprinter10: "unconfirmed",
  sprinter19: "manual_only",
};

const GUIDE_NOTE = `Licensed guides reserved for the 16 agreed 2027 dates (${OWNER_CONFIRMED_LABEL}, 2026-10-31); per-booking guide assignment is confirmed with the supplier as an operational step.`;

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

type SupplierInput = {
  guide: GuideStatus;
  guidesReserved: number | null;
  notes: readonly string[];
  vehicles?: VehicleAvailability;
  vehicleConfirmation?: VehicleConfirmationRecord;
  guideReservationVerified?: boolean;
};

function departure(prefix: string, row: Row, supplier: SupplierInput, timesSource: string): DepartureConfig {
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
      vehicles: supplier.vehicles ?? NO_VEHICLE_CONFIRMED,
      ...(supplier.vehicleConfirmation ? { vehicleConfirmation: supplier.vehicleConfirmation } : {}),
      guide: supplier.guide,
      guidesReserved: supplier.guidesReserved,
      guideReservationVerified: supplier.guideReservationVerified ?? false,
      supplierReference: supplier.vehicleConfirmation?.writtenReference ?? null,
      notes: supplier.vehicleConfirmation
        ? supplier.notes
        : [...supplier.notes, "No vehicle size confirmed for this date. Do not assume the 10-seat Sprinter or a second vehicle."],
    },
    sellable: { approved: false, approvedBy: null, approvedAt: null },
    planStatus: row.planStatus ?? "core",
    ...(row.opening ? { opening: row.opening } : {}),
  };
}

/** Owner-relayed supplier confirmation of the flexible 10-seat vehicle for the 16 Aptera dates. */
export const APTERA_VEHICLE_CONFIRMATION: VehicleConfirmationRecord = {
  status: "supplier_confirmed",
  sizes: ["sprinter10", "minivan6"],
  flexible: true,
  source: "owner-relayed supplier confirmation 2026-10-30",
  confirmedOn: "2026-10-30",
  writtenReference: null,
  writtenCopyFiled: false,
  writtenCopyStatus: OWNER_CONFIRMED_LABEL,
};

const APTERA_CONFIRMED_VEHICLES: VehicleAvailability = { minivan6: "confirmed", sprinter10: "confirmed", sprinter19: "manual_only" };

const VEHICLE_NOTE = `Flexible vehicle up to ten passengers for this date (${OWNER_CONFIRMED_LABEL}): 1–6 seats on the 6-seat minivan, 7–10 on the 10-seat Sprinter. One vehicle only.`;

function tier1(
  date: string,
  shipName: string,
  shipSlug: string,
  cruiseLine: string,
  portArrival: string,
  portDeparture: string,
  scheduleCrossCheck: ScheduleCrossCheck = MATCH,
): DepartureConfig {
  return departure(
    "APT",
    { date, shipName, shipSlug, cruiseLine, portArrival, portDeparture, scheduleCrossCheck, planStatus: "core", opening: APTERA_OPENING },
    {
      guide: "reserved",
      guidesReserved: 2,
      notes: [VEHICLE_NOTE, GUIDE_NOTE],
      vehicles: APTERA_CONFIRMED_VEHICLES,
      vehicleConfirmation: APTERA_VEHICLE_CONFIRMATION,
    },
    "Tier 1 supplier list (Chania 2027 analysis, cruisetimetables.com scrape 2026-08-09); re-checked against the raw source and the owner's confirmed list 2026-10-30",
  );
}

/** A site schedule row corrected on 2026-10-30 after verification (docs/schedule-corrections.md). */
function siteCorrected(previousArrival: string, previousDeparture: string): ScheduleCrossCheck {
  return {
    status: "match",
    note: `Site schedule file corrected 2026-10-30 (was ${previousArrival}–${previousDeparture}); verified against the raw cruisetimetables.com pages and independent itineraries (docs/schedule-corrections.md).`,
  };
}

const EXPLORER_SPELLING: ScheduleCrossCheck = {
  status: "match",
  note: "Times match; the site schedule file and the raw source spell the ship 'Explorer Of The Seas'.",
};

const APTERA_ROWS_2027: readonly DepartureConfig[] = [
  tier1("2027-05-06", "Celebrity Ascent", "celebrity-ascent", "Celebrity Cruises", "09:00", "18:00"),
  tier1("2027-05-12", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-05-19", "Enchanted Princess", "enchanted-princess", "Princess Cruises", "07:00", "17:00"),
  tier1("2027-06-02", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-06-11", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", EXPLORER_SPELLING),
  tier1("2027-06-14", "Resilient Lady", "resilient-lady", "Virgin Voyages", "08:00", "18:00"),
  tier1("2027-07-09", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00", siteCorrected("07:00", "18:00")),
  tier1("2027-07-23", "Scarlet Lady", "scarlet-lady", "Virgin Voyages", "09:00", "18:00"),
  tier1("2027-08-05", "Sun Princess", "sun-princess", "Princess Cruises", "07:00", "17:00"),
  tier1("2027-08-30", "Enchanted Princess", "enchanted-princess", "Princess Cruises", "07:00", "16:00", {
    status: "match",
    note: "Shortest call in the list (9h). Start 07:45, end about 12:45: 120 min to spare on the standard rule (all-aboard 15:30 + 45 min) and 75 min on the conservative rule (back 2h before sailing). No early meet needed.",
  }),
  tier1("2027-09-03", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", EXPLORER_SPELLING),
  tier1("2027-09-15", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-09-23", "Celebrity Xcel", "celebrity-xcel", "Celebrity Cruises", "08:00", "17:00"),
  tier1("2027-10-06", "Sun Princess", "sun-princess", "Princess Cruises", "08:00", "18:00"),
  tier1("2027-10-15", "Sky Princess", "sky-princess", "Princess Cruises", "08:00", "17:00"),
  tier1("2027-10-21", "Explorer of the Seas", "explorer-of-the-seas", "Royal Caribbean Cruises", "08:00", "17:00", EXPLORER_SPELLING),
];

/** Every real Aptera date sells only under an owner approval plus the owner's per-date release (D1). */
export const APTERA_DEPARTURES_2027: readonly DepartureConfig[] = APTERA_ROWS_2027.map((d) => ({ ...d, launchControl: "owner_approval" as const }));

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

/**
 * 2028 Agia Triada inventory is kept apart from the 2027 commercial target.
 * Sun Princess 6 April 2028 is awaiting supplier confirmation: vehicle and guide are unconfirmed,
 * the date is owner-controlled, and it cannot sell until approval, release and the other sale gates.
 */
export const AGIA_TRIADA_2028_SUN_PRINCESS_ID = "AGT-2028-04-06";

export const AGIA_TRIADA_DEPARTURES_2028: readonly DepartureConfig[] = [
  {
    ...agiaTriada({
      date: "2028-04-06",
      shipName: "Sun Princess",
      shipSlug: "sun-princess",
      cruiseLine: "Princess Cruises",
      portArrival: "07:00",
      portDeparture: "17:00",
      scheduleCrossCheck: {
        status: "not_found",
        note: "2028 is not yet in the published site schedule file. Port times 07:00–17:00 verified against the 2028 discovery record and the sailing listing.",
      },
    }),
    id: AGIA_TRIADA_2028_SUN_PRINCESS_ID,
    timesSource: "Verified Sun Princess call, Souda Bay, Thursday 6 April 2028, 07:00–17:00",
    launchControl: "owner_approval",
  },
];

/** Seven long calls (≥9.5h) that fit the 6h40 provisional duration with the conservative return buffer. */
export const FALASSARNA_DEPARTURES_2027: readonly DepartureConfig[] = [
  falassarna({ date: "2027-06-06", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "08:00", portDeparture: "18:00", scheduleCrossCheck: siteCorrected("07:00", "17:00") }),
  falassarna({ date: "2027-06-08", shipName: "Scarlet Lady", shipSlug: "scarlet-lady", cruiseLine: "Virgin Voyages", portArrival: "08:30", portDeparture: "18:00" }),
  falassarna({ date: "2027-07-03", shipName: "Sun Princess", shipSlug: "sun-princess", cruiseLine: "Princess Cruises", portArrival: "08:00", portDeparture: "18:00", scheduleCrossCheck: siteCorrected("07:00", "18:00") }),
  falassarna({ date: "2027-08-25", shipName: "Sun Princess", shipSlug: "sun-princess", cruiseLine: "Princess Cruises", portArrival: "08:00", portDeparture: "18:00", scheduleCrossCheck: siteCorrected("07:00", "17:00") }),
  falassarna({ date: "2027-09-06", shipName: "Enchanted Princess", shipSlug: "enchanted-princess", cruiseLine: "Princess Cruises", portArrival: "07:00", portDeparture: "17:00", scheduleCrossCheck: siteCorrected("07:00", "16:00") }),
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
/** One flexible vehicle (minivan or Sprinter) + one licensed guide: mirrors a confirmed Aptera date. */
export const TEST_POOL_APTERA_FLEX = "TEST-POOL-2027-06-23-APT-FLEX";

function withFlexibleVehicle(d: DepartureConfig): DepartureConfig {
  return {
    ...d,
    supplier: { ...d.supplier, vehicleConfirmation: { ...APTERA_VEHICLE_CONFIRMATION, source: "TEST ONLY (mirrors the 16 confirmed Aptera dates)" } },
  };
}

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
  // Configured like the 16 confirmed Aptera dates (flexible vehicle), with the shortest call's times.
  withFlexibleVehicle(
    testDeparture("TEST-APT-2027-06-23-FLEX", "2027-06-23", "Flexible Vehicle", SPRINTER_CONFIRMED, "07:00", "16:00", {
      resourcePool: TEST_POOL_APTERA_FLEX,
    }),
  ),
  // Owner-controlled like the 16 real dates: sells only under a (TEST) owner approval plus a release in D1.
  withFlexibleVehicle(
    testDeparture("TEST-APT-2027-06-24-OWNER", "2027-06-24", "Owner Approval Gate", SPRINTER_CONFIRMED, "08:00", "18:00", {
      launchControl: "owner_approval",
      sellable: { approved: false, approvedBy: null, approvedAt: null },
    }),
  ),
];

export const AGIA_TRIADA_TEST_DEPARTURES: readonly DepartureConfig[] = [
  testDeparture("TEST-AGT-2027-06-15-TUESDAY", "2027-06-15", "Tuesday Monastery", SPRINTER_CONFIRMED),
  testDeparture("TEST-AGT-2027-06-22-OPENING", "2027-06-22", "Opening To Verify", SPRINTER_CONFIRMED, "07:00", "18:00", {
    opening: { status: "to_verify", note: "TEST: holiday opening to verify." },
  }),
  testDeparture("TEST-AGT-2027-06-16-POOL", "2027-06-16", "Shared Guide Pool", SPRINTER_CONFIRMED, "08:00", "18:00", { resourcePool: TEST_POOL_ONE_GUIDE }),
  withFlexibleVehicle(
    testDeparture("TEST-AGT-2027-06-23-FLEX", "2027-06-23", "Flexible Vehicle", SPRINTER_CONFIRMED, "07:00", "16:00", { resourcePool: TEST_POOL_APTERA_FLEX }),
  ),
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
