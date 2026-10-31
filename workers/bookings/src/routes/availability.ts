import type { ChaniaTour } from "../../../../shared/destinations/chania-tours";
import {
  MAX_AUTO_SELL_SEATS,
  departureSaleBlock,
  minimumPaidSeatsFor,
  saleCutoff,
  type DepartureConfig,
} from "../../../../shared/world-booking/departures";
import { resourcesUnavailable, sellableSeatCap } from "../capacity";
import { allowUnapprovedPriceInTest, scheduledProduct, workerRuntime } from "../catalogue";
import { jsonResponse } from "../cors";
import { departurePaidSummary, seatsTaken } from "../inventory";
import { abuseResponse, availabilityBurstBlock } from "../abuse";
import { ownerLaunchStates } from "../owner-approvals";
import { NO_OWNER_LAUNCH, isOwnerControlled, type OwnerLaunchState } from "../../../../shared/world-booking/owner-approval";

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
  /** Seats sold online for this date: vehicle confirmation, limited by the shared supplier pool. */
  seatCap: number;
};

const FEW_LEFT = 2;

async function describeDeparture(
  env: Env,
  tour: ChaniaTour,
  departure: DepartureConfig,
  now: Date,
  launch: OwnerLaunchState | null,
): Promise<DepartureAvailability> {
  const commercials = tour.commercials;
  const summary = await departurePaidSummary(env, departure.id);
  const operating = summary.confirmedBookings > 0;
  const seatCap = await sellableSeatCap(env, tour, departure, now, launch);
  const taken = await seatsTaken(env, departure.id, now);
  const block =
    departureSaleBlock({
      departure,
      commercials,
      runtime: workerRuntime(env),
      now,
      operating,
      allowUnapprovedPriceInTest: allowUnapprovedPriceInTest(env),
      ownerLaunch: launch,
    }) ?? (seatCap < 1 && taken === 0 ? resourcesUnavailable() : null);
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
    seatCap,
  };
  if (block) {
    const closed = block.code === "PAST_CUTOFF" || block.code === "PAST_DATE" || block.code === "CLOSED_WEEKDAY";
    return { ...base, status: closed ? "closed" : "not_open", seatsRemaining: null, blockCode: block.code, message: block.message };
  }
  const remaining = Math.max(0, seatCap - taken);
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
 * no supplier costs, channel prices, resource pools, or booking and customer data.
 * Reserve dates are never listed.
 */
export async function handleAvailability(request: Request, env: Env, now = new Date()): Promise<Response> {
  const limited = await availabilityBurstBlock(request, env);
  if (limited) return abuseResponse(limited);
  const url = new URL(request.url);
  const productId = url.searchParams.get("productId")?.trim() ?? "";
  const scheduled = scheduledProduct(env, productId);
  if (!scheduled) {
    return jsonResponse({ ok: false, code: "UNKNOWN_PRODUCT", message: "Unknown excursion." }, 404);
  }
  const runtime = workerRuntime(env);
  const { product, commercials, tour } = scheduled;
  const listed = scheduled.departures.filter((d) => d.planStatus !== "reserve");
  const launches = await ownerLaunchStates(env, product.id);
  const departures = await Promise.all(
    listed.map((d) => describeDeparture(env, tour, d, now, isOwnerControlled(d) ? launches.get(d.id) ?? NO_OWNER_LAUNCH : null)),
  );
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
    ageBands: product.ageBands.map((b) => ({ id: b.id, label: b.label, minAge: b.minAge, maxAge: b.maxAge })),
    inclusions: { summary: tour.inclusions.summary, admissionAcknowledgement: tour.inclusions.checkoutAcknowledgement },
    maxSeatsPerBooking: product.capacity.maxGuestsPerBooking,
    maxGroupSize: MAX_AUTO_SELL_SEATS,
    minimumPaidSeats: commercials.minimumPaidSeats,
    operateDecisionHours: commercials.operateDecisionHours,
    closedWeekdays: commercials.closedWeekdays,
    departures: departures.map((d) => ({
      ...d,
      minimumPaidSeats: minimumPaidSeatsFor(listed.find((x) => x.id === d.id)!, commercials),
    })),
  });
  response.headers.set("cache-control", "no-store");
  return response;
}
