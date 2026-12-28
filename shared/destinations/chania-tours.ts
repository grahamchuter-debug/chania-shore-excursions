import type { BookableProductConfig } from "../world-booking/types";
import type { DepartureCommercials, DepartureConfig } from "../world-booking/departures";
import {
  AGIA_TRIADA_DEPARTURES_2027,
  AGIA_TRIADA_DEPARTURES_2028,
  AGIA_TRIADA_TEST_DEPARTURES,
  APTERA_DEPARTURES_2027,
  APTERA_TEST_DEPARTURES,
  FALASSARNA_DEPARTURES_2027,
  FALASSARNA_TEST_DEPARTURES,
} from "./chania-departures";
import {
  AGIA_TRIADA_COMMERCIALS,
  AGIA_TRIADA_PRODUCT_ID,
  APTERA_COMMERCIALS,
  APTERA_PRODUCT_ID,
  CHANIA_TOUR_INCLUSIONS,
  FALASSARNA_COMMERCIALS,
  FALASSARNA_PRODUCT_ID,
  findChaniaBookingProduct,
  type TourInclusions,
} from "./chania-products";
import type { GuideRequirement } from "./chania-resources";

/** One scheduled Chania tour: product, commercial rules, resource needs and departures. */
export type ChaniaTour = {
  code: "T1" | "T2" | "T3";
  product: BookableProductConfig;
  commercials: DepartureCommercials;
  guide: GuideRequirement;
  inclusions: TourInclusions;
  departures: readonly DepartureConfig[];
  testDepartures: readonly DepartureConfig[];
};

function tour(
  code: ChaniaTour["code"],
  productId: string,
  commercials: DepartureCommercials,
  guide: GuideRequirement,
  departures: readonly DepartureConfig[],
  testDepartures: readonly DepartureConfig[],
): ChaniaTour {
  const product = findChaniaBookingProduct(productId);
  if (!product) throw new Error(`Unknown Chania product ${productId}`);
  return { code, product, commercials, guide, inclusions: CHANIA_TOUR_INCLUSIONS[productId], departures, testDepartures };
}

export const CHANIA_TOURS: readonly ChaniaTour[] = [
  tour("T1", APTERA_PRODUCT_ID, APTERA_COMMERCIALS, { kind: "licensed", fromSeats: 1 }, APTERA_DEPARTURES_2027, APTERA_TEST_DEPARTURES),
  tour("T2", AGIA_TRIADA_PRODUCT_ID, AGIA_TRIADA_COMMERCIALS, { kind: "licensed", fromSeats: 1 }, [...AGIA_TRIADA_DEPARTURES_2027, ...AGIA_TRIADA_DEPARTURES_2028], AGIA_TRIADA_TEST_DEPARTURES),
  // Driver-led below 10; an English-speaking guide must be claimed when the 10th seat is sold.
  tour("T3", FALASSARNA_PRODUCT_ID, FALASSARNA_COMMERCIALS, { kind: "english", fromSeats: 10 }, FALASSARNA_DEPARTURES_2027, FALASSARNA_TEST_DEPARTURES),
];

export function findChaniaTour(productId: string): ChaniaTour | undefined {
  return CHANIA_TOURS.find((t) => t.product.id === productId);
}

export function tourDepartures(t: ChaniaTour, options: { includeTestOnly: boolean }): readonly DepartureConfig[] {
  return options.includeTestOnly ? [...t.departures, ...t.testDepartures] : t.departures;
}

export function findChaniaDeparture(
  departureId: string,
  options: { includeTestOnly: boolean },
): { tour: ChaniaTour; departure: DepartureConfig } | undefined {
  for (const t of CHANIA_TOURS) {
    const departure = tourDepartures(t, options).find((d) => d.id === departureId);
    if (departure) return { tour: t, departure };
  }
  return undefined;
}
