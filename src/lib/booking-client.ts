/** Pure helpers for the booking page. The bookings API re-validates everything server-side. */

export type Guests = { adults: number; children: number; infants: number };

export type Pricing = {
  currency: string;
  adult: number;
  child: number | null;
  infant: number | null;
  proposedNotApproved: boolean;
};

export type DepartureStatus = "available" | "few_left" | "sold_out" | "not_open" | "closed";

export type Departure = {
  id: string;
  date: string;
  shipName: string;
  cruiseLine: string;
  portArrival: string;
  portDeparture: string;
  timesToVerify: boolean;
  status: DepartureStatus;
  seatsRemaining: number | null;
  blockCode: string | null;
  message: string | null;
  saleClosesAt: string | null;
  testOnly: boolean;
  minimumPaidSeats: number;
  seatCap?: number;
};

export type Availability = {
  ok: true;
  productId: string;
  runtime: "off" | "test" | "live";
  priceApproved: boolean;
  pricing: Pricing | null;
  maxSeatsPerBooking: number;
  maxGroupSize?: number;
  minimumPaidSeats: number;
  operateDecisionHours?: number;
  departures: Departure[];
};

export const seatsFor = (g: Guests) => g.adults + g.children + g.infants;

export function quoteCents(pricing: Pricing, g: Guests): number {
  const major = g.adults * pricing.adult + g.children * (pricing.child ?? 0) + g.infants * (pricing.infant ?? 0);
  return Math.round(major * 100);
}

/** One price for every seat (adult, child and infant alike)? */
export function singleSeatPrice(pricing: Pricing): boolean {
  return pricing.child === pricing.adult && pricing.infant === pricing.adult;
}

export function formatMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(cents / 100);
}

export function formatDepartureDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(
    new Date(Date.UTC(y, m - 1, d)),
  );
}

export function isBookable(d: Departure): boolean {
  return d.status === "available" || d.status === "few_left";
}

/** Highest seat count the party may reach on this departure. */
export function seatLimit(d: Departure | undefined, maxPerBooking: number): number {
  if (!d || d.seatsRemaining == null) return maxPerBooking;
  return Math.min(maxPerBooking, d.seatsRemaining);
}

export function guestProblems(g: Guests, ages: (number | null)[], limit: number): string[] {
  const problems: string[] = [];
  if (g.adults < 1) problems.push("Every booking needs at least one adult (12+).");
  if (seatsFor(g) > limit) problems.push(`This departure can take ${limit} more guest${limit === 1 ? "" : "s"} at most.`);
  if (ages.length !== g.children || ages.some((a) => a == null)) problems.push("Please choose each child's age.");
  return problems;
}

export function statusLabel(d: Departure): string {
  switch (d.status) {
    case "available":
      return d.seatsRemaining != null ? `${d.seatsRemaining} seats left` : "Available";
    case "few_left":
      return `Only ${d.seatsRemaining} left`;
    case "sold_out":
      return "Full";
    case "closed":
      return d.blockCode === "CLOSED_WEEKDAY" ? "Not running (site closed)" : "Booking closed";
    default:
      return "Not open yet";
  }
}

const SESSION_KEY = "chania-aptera-booking-session";

/** One id per browser tab: lets the API replace an abandoned checkout instead of holding seats twice. */
export function bookingSessionId(storage: Pick<Storage, "getItem" | "setItem"> | null): string {
  const existing = storage?.getItem(SESSION_KEY);
  if (existing) return existing;
  const id = `wbs-${crypto.randomUUID()}`;
  storage?.setItem(SESSION_KEY, id);
  return id;
}

export function resetBookingSession(storage: Pick<Storage, "removeItem"> | null): void {
  storage?.removeItem(SESSION_KEY);
}
