import { CHANIA_TOURS, findChaniaDeparture, findChaniaTour, tourDepartures, type ChaniaTour } from "../../../shared/destinations/chania-tours";
import { resourcePoolFor } from "../../../shared/destinations/chania-resources";
import type { BookableProductConfig } from "../../../shared/world-booking/types";
import type { DepartureCommercials, DepartureConfig, PaymentsRuntime } from "../../../shared/world-booking/departures";
import { LIVE_PAYMENTS_CODE_ENABLED, bookingsAreEnabled } from "./live-gate";
import type { ClaimContext } from "./resources";

export type CatalogueEnv = {
  PAYMENTS_MODE?: string;
  BOOKINGS_ENABLED?: string;
  /** "enabled" exposes TEST-only departures. Honoured only in Stripe TEST mode. */
  STAGING_TEST_DEPARTURES?: string;
  /** "true" lets staging take TEST payments before a price is approved. Honoured only in Stripe TEST mode. */
  STAGING_ALLOW_UNAPPROVED_PRICE?: string;
};

export function workerRuntime(env: CatalogueEnv): PaymentsRuntime {
  if (!bookingsAreEnabled(env)) return "off";
  const mode = String(env.PAYMENTS_MODE ?? "");
  if (mode === "test") return "test";
  if (mode === "live" && LIVE_PAYMENTS_CODE_ENABLED) return "live";
  return "off";
}

export function includeTestDepartures(env: CatalogueEnv): boolean {
  return String(env.PAYMENTS_MODE) === "test" && env.STAGING_TEST_DEPARTURES === "enabled";
}

export function allowUnapprovedPriceInTest(env: CatalogueEnv): boolean {
  return String(env.PAYMENTS_MODE) === "test" && env.STAGING_ALLOW_UNAPPROVED_PRICE === "true";
}

export type ScheduledProduct = {
  tour: ChaniaTour;
  product: BookableProductConfig;
  commercials: DepartureCommercials;
  departures: readonly DepartureConfig[];
};

function scheduled(env: CatalogueEnv, tour: ChaniaTour): ScheduledProduct {
  return {
    tour,
    product: tour.product,
    commercials: tour.commercials,
    departures: tourDepartures(tour, { includeTestOnly: includeTestDepartures(env) }),
  };
}

export function scheduledProduct(env: CatalogueEnv, productId: string): ScheduledProduct | null {
  const tour = findChaniaTour(productId);
  return tour ? scheduled(env, tour) : null;
}

export function scheduledProducts(env: CatalogueEnv): ScheduledProduct[] {
  return CHANIA_TOURS.map((t) => scheduled(env, t));
}

export function findDeparture(env: CatalogueEnv, departureId: string): DepartureConfig | undefined {
  return findChaniaDeparture(departureId, { includeTestOnly: includeTestDepartures(env) })?.departure;
}

export function findDepartureWithTour(
  env: CatalogueEnv,
  departureId: string,
): { tour: ChaniaTour; departure: DepartureConfig } | undefined {
  return findChaniaDeparture(departureId, { includeTestOnly: includeTestDepartures(env) });
}

/** The shared supplier pool and guide requirement a departure's seats must be covered by. */
export function claimContext(tour: ChaniaTour, departure: DepartureConfig): ClaimContext {
  return { pool: resourcePoolFor(departure), guide: tour.guide };
}
