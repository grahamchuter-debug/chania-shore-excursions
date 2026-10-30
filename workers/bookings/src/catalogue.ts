import { apteraDepartures, findApteraDeparture } from "../../../shared/destinations/chania-departures";
import { APTERA_COMMERCIALS, APTERA_PRODUCT_ID, findChaniaBookingProduct } from "../../../shared/destinations/chania-products";
import type { BookableProductConfig } from "../../../shared/world-booking/types";
import type { DepartureCommercials, DepartureConfig, PaymentsRuntime } from "../../../shared/world-booking/departures";
import { LIVE_PAYMENTS_CODE_ENABLED, bookingsAreEnabled } from "./live-gate";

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
  product: BookableProductConfig;
  commercials: DepartureCommercials;
  departures: readonly DepartureConfig[];
};

export function scheduledProduct(env: CatalogueEnv, productId: string): ScheduledProduct | null {
  const product = findChaniaBookingProduct(productId);
  if (!product || product.id !== APTERA_PRODUCT_ID) return null;
  return {
    product,
    commercials: APTERA_COMMERCIALS,
    departures: apteraDepartures({ includeTestOnly: includeTestDepartures(env) }),
  };
}

export function findDeparture(env: CatalogueEnv, departureId: string): DepartureConfig | undefined {
  return findApteraDeparture(departureId, { includeTestOnly: includeTestDepartures(env) });
}
