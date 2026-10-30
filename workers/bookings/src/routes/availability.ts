import {
  MAX_AUTO_SELL_SEATS,
  departureCapacity,
  departureSaleBlock,
  minimumPaidSeatsFor,
  saleCutoff,
  type DepartureCommercials,
  type DepartureConfig,
} from "../../../../shared/world-booking/departures";
import { allowUnapprovedPriceInTest, scheduledProduct, workerRuntime } from "../catalogue";
import { jsonResponse } from "../cors";
import { departurePaidSummary, seatsRemaining } from "../inventory";

export type DepartureAvailability = {
  id: string;
  date: string;
  shipName: string;
  cruiseLine: string;
  portArrival: string;
  portDeparture: string;
  timesToVerify: boolean;
  status: "available" | "few_left" | "sold_out" | "not_open" | "closed";
  seatsRemaining: number | null;
  blockCode: string | null;
  message: string | null;
  saleClosesAt: string | null;
  testOnly: boolean;
  /** Seats sold online for this date: 10 with the Sprinter confirmed, 6 with the minivan only. */
  seatCap: number;
};

const FEW_LEFT = 2;

async function describeDeparture(
  env: Env,
  departure: DepartureConfig,
  commercials: DepartureCommercials,
  now: Date,
): Promise<DepartureAvailability> {
  const summary = await departurePaidSummary(env, departure.id);
  const operating = summary.confirmedBookings > 0;
  const block = departureSaleBlock({
    departure,
    commercials,
    runtime: workerRuntime(env),
    now,
    operating,
    allowUnapprovedPriceInTest: allowUnapprovedPriceInTest(env),
  });
  const base = {
    id: departure.id,
    date: departure.date,
    shipName: departure.shipName,
    cruiseLine: departure.cruiseLine,
    portArrival: departure.portArrival,
    portDeparture: departure.portDeparture,
    timesToVerify: true,
    testOnly: Boolean(departure.testOnly),
    saleClosesAt: saleCutoff(departure, commercials, operating).toISOString(),
    seatCap: departureCapacity(departure),
  };
  if (block) {
    const closed = block.code === "PAST_CUTOFF" || block.code === "PAST_DATE" || block.code === "CLOSED_WEEKDAY";
    return { ...base, status: closed ? "closed" : "not_open", seatsRemaining: null, blockCode: block.code, message: block.message };
  }
  const remaining = await seatsRemaining(env, departure.id, departureCapacity(departure), now);
  return {
    ...base,
    status: remaining === 0 ? "sold_out" : remaining <= FEW_LEFT ? "few_left" : "available",
    seatsRemaining: remaining,
    blockCode: remaining === 0 ? "SOLD_OUT" : null,
    message: remaining === 0 ? "This departure is full." : null,
  };
}

/**
 * Public availability for the booking page. Exposes only selling prices and seat counts:
 * no supplier costs, no booking or customer data.
 */
export async function handleAvailability(request: Request, env: Env, now = new Date()): Promise<Response> {
  const url = new URL(request.url);
  const productId = url.searchParams.get("productId")?.trim() ?? "";
  const scheduled = scheduledProduct(env, productId);
  if (!scheduled) {
    return jsonResponse({ ok: false, code: "UNKNOWN_PRODUCT", message: "Unknown excursion." }, 404);
  }
  const runtime = workerRuntime(env);
  const { product, commercials } = scheduled;
  const departures = await Promise.all(scheduled.departures.map((d) => describeDeparture(env, d, commercials, now)));
  const priceApproved = commercials.priceApproval.approved;
  const showPrices = runtime !== "off" && (priceApproved || allowUnapprovedPriceInTest(env));

  const response = jsonResponse({
    ok: true,
    productId: product.id,
    runtime,
    priceApproved,
    pricing: showPrices
      ? {
          currency: product.pricing.currency,
          adult: product.pricing.adultAmount,
          child: product.pricing.childPricingStatus === "priced" ? product.pricing.childAmount : null,
          infant: product.pricing.infantPricingStatus === "priced" ? product.pricing.infantAmount : null,
          proposedNotApproved: !priceApproved,
        }
      : null,
    maxSeatsPerBooking: product.capacity.maxGuestsPerBooking,
    maxGroupSize: MAX_AUTO_SELL_SEATS,
    minimumPaidSeats: commercials.minimumPaidSeats,
    operateDecisionHours: commercials.operateDecisionHours,
    closedWeekdays: commercials.closedWeekdays,
    departures: departures.map((d) => ({
      ...d,
      minimumPaidSeats: minimumPaidSeatsFor(scheduled.departures.find((x) => x.id === d.id)!, commercials),
    })),
  });
  response.headers.set("cache-control", "no-store");
  return response;
}
