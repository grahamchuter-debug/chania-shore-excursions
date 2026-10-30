import type { ChaniaTour } from "../../../shared/destinations/chania-tours";
import { departureCapacity, type DepartureConfig, type SaleBlock } from "../../../shared/world-booking/departures";
import { claimContext } from "./catalogue";
import { effectiveSeatCap, listClaims } from "./resources";

type DbEnv = { DB: D1Database };

/**
 * Seats a departure can sell right now: its own vehicle confirmation cap, further limited by what its
 * shared supplier pool can still give it after other tours' claims. Display and pre-checks only; the
 * atomic claim batch in inventory.ts is the authority.
 */
export async function sellableSeatCap(env: DbEnv, tour: ChaniaTour, departure: DepartureConfig, now = new Date()): Promise<number> {
  const ctx = claimContext(tour, departure);
  const claims = await listClaims(env, ctx.pool.key, now);
  return Math.min(departureCapacity(departure), effectiveSeatCap(ctx, departure.id, claims));
}

export function resourcesUnavailable(): SaleBlock {
  return {
    code: "RESOURCES_UNAVAILABLE",
    message: "This departure is not open for booking yet — our local partner has no vehicle or guide free for it.",
  };
}
