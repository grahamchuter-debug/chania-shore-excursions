/**
 * Scheduled-departure inventory for request-to-book products that run on fixed
 * dates with a supplier vehicle (e.g. a 6-seat minivan per departure).
 *
 * Supplier progress and our own approval are separate fields on purpose:
 *   proposed -> guide_reserved (guide count) -> vehicle_confirmed (vehicle count, seats)
 *   and, independently, sellable.approved (an explicit Wow A Tour decision).
 * Public payment needs vehicle_confirmed AND price approved AND sellable AND not past cutoff.
 */

export type SupplierDepartureStatus = "proposed" | "guide_reserved" | "vehicle_confirmed";

export type ScheduleCrossCheck =
  | { status: "match"; note?: string }
  | { status: "mismatch"; siteArrival: string; siteDeparture: string; note: string }
  | { status: "not_found"; note: string };

export type DepartureConfig = {
  /** Stable id used in bookings, holds, Stripe metadata and ops. */
  id: string;
  /** Port arrival date at Souda (local, YYYY-MM-DD). */
  date: string;
  shipName: string;
  shipSlug: string;
  cruiseLine: string;
  /** Scheduled port times (local Crete time, HH:MM) that this departure is planned around. */
  portArrival: string;
  portDeparture: string;
  /** Where portArrival/portDeparture came from; never silently copied from the site schedule file. */
  timesSource: string;
  scheduleCrossCheck: ScheduleCrossCheck;
  supplier: {
    status: SupplierDepartureStatus;
    /** Guides the supplier says are reserved for this date; null = not stated. */
    guidesReserved: number | null;
    /** False until the supplier's reservation is matched to this exact date in writing. */
    guideReservationVerified: boolean;
    /** Vehicles the supplier has confirmed for this date (0 until confirmed). */
    vehiclesConfirmed: number;
    seatsPerVehicle: number;
    supplierReference: string | null;
    notes: readonly string[];
  };
  sellable: {
    approved: boolean;
    approvedBy: string | null;
    approvedAt: string | null;
  };
  /** Overrides the product minimum for this departure only. */
  minimumPaidSeats?: number;
  /** Staging-only rows used to exercise checkout. Never available outside Stripe TEST mode. */
  testOnly?: boolean;
};

export type DepartureCommercials = {
  priceApproval: { approved: boolean; approvedBy: string | null; approvedAt: string | null; note: string };
  /** Paid (adult + child) seats needed before a departure is viable. Infants excluded. */
  minimumPaidSeats: number;
  /** Normal close of online sales before the port arrival time. */
  supplierConfirmationCutoffHours: number;
  /** Extra bookings may continue until this cutoff once the departure is already operating. */
  lateBookingCutoffHours: number;
  /** Weekdays (0 = Sunday) on which the product cannot run, e.g. site closed on Tuesdays. */
  closedWeekdays: readonly number[];
  closedWeekdayReason: string;
};

export type SaleBlockCode =
  | "TEST_ONLY"
  | "CLOSED_WEEKDAY"
  | "PAST_DATE"
  | "PAST_CUTOFF"
  | "VEHICLE_NOT_CONFIRMED"
  | "GUIDE_NOT_RESERVED"
  | "NOT_APPROVED_FOR_SALE"
  | "PRICE_NOT_APPROVED"
  | "BOOKINGS_CLOSED";

export type SaleBlock = { code: SaleBlockCode; message: string };

export type PaymentsRuntime = "off" | "test" | "live";

const ATHENS = "Europe/Athens";

function athensOffsetMs(instantMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ATHENS,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/** UTC instant for a Crete wall-clock date/time (handles EET/EEST). */
export function creteLocalToUtc(date: string, time: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let guess = wall - athensOffsetMs(wall);
  guess = wall - athensOffsetMs(guess);
  return new Date(guess);
}

/** Calendar date in Crete for an instant. */
export function creteToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ATHENS }).format(now);
}

export function weekdayOf(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function departureCapacity(departure: DepartureConfig): number {
  if (departure.supplier.status !== "vehicle_confirmed") return 0;
  return Math.max(0, departure.supplier.vehiclesConfirmed) * departure.supplier.seatsPerVehicle;
}

export function minimumPaidSeatsFor(departure: DepartureConfig, commercials: DepartureCommercials): number {
  return departure.minimumPaidSeats ?? commercials.minimumPaidSeats;
}

/** Instant after which new bookings close for this departure. */
export function saleCutoff(
  departure: DepartureConfig,
  commercials: DepartureCommercials,
  operating: boolean,
): Date {
  const start = creteLocalToUtc(departure.date, departure.portArrival);
  const hours = operating ? commercials.lateBookingCutoffHours : commercials.supplierConfirmationCutoffHours;
  return new Date(start.getTime() - hours * 3_600_000);
}

/**
 * Every reason this departure cannot take a payment right now, in priority order.
 * `operating` = at least one booking on the departure is already supplier-confirmed.
 * Seat availability is checked separately (and atomically) by the inventory store.
 */
export function departureSaleBlock(input: {
  departure: DepartureConfig;
  commercials: DepartureCommercials;
  runtime: PaymentsRuntime;
  now?: Date;
  operating?: boolean;
  /** Stripe TEST only: lets staging exercise checkout before a price is approved. */
  allowUnapprovedPriceInTest?: boolean;
}): SaleBlock | null {
  const { departure, commercials, runtime } = input;
  const now = input.now ?? new Date();
  if (runtime === "off") return { code: "BOOKINGS_CLOSED", message: "Online booking is not open for this excursion." };
  if (departure.testOnly && runtime !== "test") {
    return { code: "TEST_ONLY", message: "This departure is not available." };
  }
  if (commercials.closedWeekdays.includes(weekdayOf(departure.date))) {
    return { code: "CLOSED_WEEKDAY", message: commercials.closedWeekdayReason };
  }
  if (departure.date < creteToday(now)) {
    return { code: "PAST_DATE", message: "This departure date has passed." };
  }
  if (now.getTime() >= saleCutoff(departure, commercials, Boolean(input.operating)).getTime()) {
    return { code: "PAST_CUTOFF", message: "Online booking has closed for this departure." };
  }
  if (departure.supplier.status !== "vehicle_confirmed" || departure.supplier.vehiclesConfirmed < 1) {
    return {
      code: "VEHICLE_NOT_CONFIRMED",
      message: "This departure is not open for booking yet — our local partner has not confirmed a vehicle.",
    };
  }
  if ((departure.supplier.guidesReserved ?? 0) < departure.supplier.vehiclesConfirmed) {
    return { code: "GUIDE_NOT_RESERVED", message: "This departure is not open for booking yet." };
  }
  if (!departure.sellable.approved) {
    return { code: "NOT_APPROVED_FOR_SALE", message: "This departure is not open for booking yet." };
  }
  const priceOverride = runtime === "test" && input.allowUnapprovedPriceInTest === true;
  if (!commercials.priceApproval.approved && !priceOverride) {
    return { code: "PRICE_NOT_APPROVED", message: "This departure is not open for booking yet." };
  }
  return null;
}
