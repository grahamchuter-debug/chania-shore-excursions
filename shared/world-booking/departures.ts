import type { OwnerLaunchState } from "./owner-approval";

/**
 * Scheduled-departure inventory for request-to-book products that run on fixed
 * dates with one supplier vehicle sized to the group.
 *
 * Supplier progress and our own approval are separate fields on purpose:
 *   per-date vehicle availability by size + guide status (supplier facts), and,
 *   independently, an explicit Wow A Tour decision to sell.
 * Public payment needs a confirmed vehicle AND guide coverage AND price approved AND the sale decision
 * AND not past cutoff. The sale decision is either coded (`sellable.approved` + written guide coverage)
 * or, for `launchControl: "owner_approval"` departures, an active owner commercial approval covering the
 * departure (D1) AND the owner's per-departure release for sale (D1); see owner-approval.ts.
 *
 * Seat cap per departure (one vehicle only, never auto-split across two):
 *   sprinter10 confirmed or guaranteed -> 10 seats
 *   else minivan6 confirmed            -> 6 seats
 *   else                               -> 0 (not sellable)
 * sprinter19 is never sold automatically; it is a manual admin path with customer consent.
 * Supplier costs never live here (this module is bundled into the public site).
 */

export type VehicleKey = "minivan6" | "sprinter10" | "sprinter19";

export const VEHICLE_SEATS: Readonly<Record<VehicleKey, number>> = {
  minivan6: 6,
  sprinter10: 10,
  sprinter19: 19,
};

export const VEHICLE_LABELS: Readonly<Record<VehicleKey, string>> = {
  minivan6: "6-seat minivan",
  sprinter10: "10-seat Sprinter",
  sprinter19: "19-seat Sprinter",
};

/** Largest group ever sold online for one departure. */
export const MAX_AUTO_SELL_SEATS = VEHICLE_SEATS.sprinter10;

export type VehicleAvailability = {
  minivan6: "unconfirmed" | "confirmed";
  sprinter10: "unconfirmed" | "confirmed" | "guaranteed";
  sprinter19: "manual_only";
};

/**
 * Who confirmed the vehicle availability for a date, and how. `flexible` = the supplier confirmed one
 * vehicle that can be changed up or down in size (6-seat minivan / 10-seat Sprinter) to fit bookings.
 */
export type VehicleConfirmationRecord = {
  status: "supplier_confirmed";
  sizes: readonly ("minivan6" | "sprinter10")[];
  flexible: boolean;
  source: string;
  confirmedOn: string;
  /** The supplier's written reference for the confirmation; null until a written copy is filed. */
  writtenReference: string | null;
  writtenCopyFiled: boolean;
  /** What the owner has said about the written copy while it is not yet filed. */
  writtenCopyStatus?: string;
};

/** "not_required" = driver-led product (no licensed guiding is promised). */
export type GuideStatus = "unconfirmed" | "reserved" | "confirmed" | "not_required";

/** Minutes from ship arrival until a tour can start (disembarkation). */
export const DISEMBARK_MINUTES = 45;
/** Conservative return: back at the pier 60 minutes before all-aboard, which is 60 minutes before sailing. */
export const CONSERVATIVE_RETURN_MINUTES = 120;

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
    /** Per-date vehicle availability by size, as stated by the supplier. */
    vehicles: VehicleAvailability;
    /** Provenance of a supplier vehicle confirmation (absent while nothing is confirmed). */
    vehicleConfirmation?: VehicleConfirmationRecord;
    /** Guide for this date: reserved (supplier says so) -> confirmed (matched to this date in writing). */
    guide: GuideStatus;
    /** Guides the supplier says are reserved for this date; null = not stated. */
    guidesReserved: number | null;
    /**
     * Written guide coverage confirmed for this exact date (the supplier's written confirmation that a
     * licensed guide covers it; a named guide is not required). False keeps the departure unsellable.
     */
    guideReservationVerified: boolean;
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
  /** "reserve" dates stay in the supplier list but are never shown or sold until promoted to "core". */
  planStatus?: "core" | "reserve";
  /** Site or venue opening on this date. "to_verify" keeps the departure unsellable. */
  opening?: { status: "published_pattern" | "to_verify"; note: string };
  /** Supplier resource pool (vehicles and guides) this departure draws from; defaults to its date. */
  resourcePool?: string;
  /**
   * "owner_approval": the coded guide-coverage flag and `sellable` are not used; the departure sells only
   * under an active owner commercial approval that covers it AND an explicit owner release (both in D1).
   */
  launchControl?: "owner_approval";
};

export type DepartureCommercials = {
  priceApproval: { approved: boolean; approvedBy: string | null; approvedAt: string | null; note: string };
  /** Paying passengers needed before a departure runs. Every occupied seat pays, infants included. */
  minimumPaidSeats: number;
  /** Hours before port arrival at which we decide to run or cancel a below-minimum departure. */
  operateDecisionHours: number;
  /** Hours before port arrival at which ops gets the early (alert-only) viability check. */
  earlyWarningHours: readonly number[];
  /** Normal close of online sales before the port arrival time. */
  supplierConfirmationCutoffHours: number;
  /** Extra bookings may continue until this cutoff once the departure is already operating. */
  lateBookingCutoffHours: number;
  /** Weekdays (0 = Sunday) on which the product cannot run, e.g. site closed on Tuesdays. */
  closedWeekdays: readonly number[];
  closedWeekdayReason: string;
  /** Conservative tour length in minutes, checked against each call's return buffer. */
  tourDurationMinutes?: number;
  /** "provisional" keeps real departures unsellable until the supplier confirms the timed itinerary. */
  itineraryStatus?: "supplier_stated" | "provisional";
};

export type SaleBlockCode =
  | "TEST_ONLY"
  | "CLOSED_WEEKDAY"
  | "RESERVE_DATE"
  | "OPENING_TO_VERIFY"
  | "RETURN_BUFFER"
  | "PAST_DATE"
  | "PAST_CUTOFF"
  | "ITINERARY_NOT_CONFIRMED"
  | "VEHICLE_NOT_CONFIRMED"
  | "GUIDE_NOT_CONFIRMED"
  | "NOT_OWNER_APPROVED"
  | "NOT_RELEASED_FOR_SALE"
  | "RESOURCES_UNAVAILABLE"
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

export function sprinterConfirmed(departure: DepartureConfig): boolean {
  const s = departure.supplier.vehicles.sprinter10;
  return s === "confirmed" || s === "guaranteed";
}

/** Seats that may be sold online for this departure (see the cap rules at the top of this file). */
export function departureCapacity(departure: DepartureConfig): number {
  if (sprinterConfirmed(departure)) return VEHICLE_SEATS.sprinter10;
  if (departure.supplier.vehicles.minivan6 === "confirmed") return VEHICLE_SEATS.minivan6;
  return 0;
}

/**
 * Vehicle a departure needs for `seats` occupied seats (paid + live holds).
 * 1–6 -> minivan6 (1–3 is below the minimum, so the allocation is provisional);
 * 7–10 -> sprinter10; above 10 only through the manual sprinter19 path.
 */
export function vehicleForSeats(seats: number): VehicleKey | null {
  if (seats <= 0) return null;
  if (seats <= VEHICLE_SEATS.minivan6) return "minivan6";
  if (seats <= VEHICLE_SEATS.sprinter10) return "sprinter10";
  return "sprinter19";
}

export type VehicleConfirmation = "unconfirmed" | "confirmed" | "guaranteed" | "manual_only";

export function vehicleConfirmation(departure: DepartureConfig, vehicle: VehicleKey): VehicleConfirmation {
  return departure.supplier.vehicles[vehicle];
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

function minutesOf(time: string): number {
  const [hh, mm] = time.split(":").map(Number);
  return hh * 60 + mm;
}

/**
 * Minutes to spare when the tour starts DISEMBARK_MINUTES after arrival, lasts `durationMinutes`
 * and must end CONSERVATIVE_RETURN_MINUTES before the ship sails. Negative = does not fit.
 */
export function returnBufferMinutes(departure: DepartureConfig, durationMinutes: number): number {
  const end = minutesOf(departure.portArrival) + DISEMBARK_MINUTES + durationMinutes;
  return minutesOf(departure.portDeparture) - CONSERVATIVE_RETURN_MINUTES - end;
}

/** Instant at which a below-minimum departure must be run or cancelled (full refund). */
export function operateDecisionTime(departure: DepartureConfig, commercials: DepartureCommercials): Date {
  const start = creteLocalToUtc(departure.date, departure.portArrival);
  return new Date(start.getTime() - commercials.operateDecisionHours * 3_600_000);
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
  /** Owner approval and release state from D1; required for `launchControl: "owner_approval"` departures. */
  ownerLaunch?: OwnerLaunchState | null;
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
  if (departure.planStatus === "reserve") {
    return { code: "RESERVE_DATE", message: "This date is not open for booking." };
  }
  if (departure.opening?.status === "to_verify") {
    return { code: "OPENING_TO_VERIFY", message: "This departure is not open for booking yet." };
  }
  if (commercials.tourDurationMinutes != null && returnBufferMinutes(departure, commercials.tourDurationMinutes) < 0) {
    return { code: "RETURN_BUFFER", message: "This ship's time in port is too short for this excursion." };
  }
  if (departure.date < creteToday(now)) {
    return { code: "PAST_DATE", message: "This departure date has passed." };
  }
  if (now.getTime() >= saleCutoff(departure, commercials, Boolean(input.operating)).getTime()) {
    return { code: "PAST_CUTOFF", message: "Online booking has closed for this departure." };
  }
  if (commercials.itineraryStatus === "provisional" && !departure.testOnly) {
    return { code: "ITINERARY_NOT_CONFIRMED", message: "This departure is not open for booking yet." };
  }
  if (departureCapacity(departure) < 1) {
    return {
      code: "VEHICLE_NOT_CONFIRMED",
      message: "This departure is not open for booking yet — our local partner has not confirmed a vehicle.",
    };
  }
  const guide = departure.supplier.guide;
  if (departure.launchControl === "owner_approval") {
    const grant = input.ownerLaunch?.grant;
    if (!grant) return { code: "NOT_OWNER_APPROVED", message: "This departure is not open for booking yet." };
    const carriesSeats = grant.vehicleTypes.includes("minivan6") || grant.vehicleTypes.includes("sprinter10");
    if (!carriesSeats || grant.seatsPerDeparture < 1 || grant.maxVehicles < 1) {
      return { code: "VEHICLE_NOT_CONFIRMED", message: "This departure is not open for booking yet." };
    }
    if (guide !== "not_required" && grant.licensedGuides + grant.englishGuides < 1) {
      return { code: "GUIDE_NOT_CONFIRMED", message: "This departure is not open for booking yet." };
    }
    if (!input.ownerLaunch?.released) {
      return { code: "NOT_RELEASED_FOR_SALE", message: "This departure is not open for booking yet." };
    }
  } else {
    if (guide !== "not_required" && (guide === "unconfirmed" || !departure.supplier.guideReservationVerified)) {
      return { code: "GUIDE_NOT_CONFIRMED", message: "This departure is not open for booking yet." };
    }
    if (!departure.sellable.approved) {
      return { code: "NOT_APPROVED_FOR_SALE", message: "This departure is not open for booking yet." };
    }
  }
  const priceOverride = runtime === "test" && input.allowUnapprovedPriceInTest === true;
  if (!commercials.priceApproval.approved && !priceOverride) {
    return { code: "PRICE_NOT_APPROVED", message: "This departure is not open for booking yet." };
  }
  return null;
}
