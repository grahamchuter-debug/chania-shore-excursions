/**
 * Owner commercial approval: the product launch gate for departures with `launchControl: "owner_approval"`.
 *
 * The owner records, in the admin (D1), that a supplier agreement covers a product and a list of its
 * departures, with the approved capacity and a reference to private commercial terms. That record is
 * owner-confirmed; it is never presented as independently verified. A departure then also needs an
 * explicit owner release before it can take a payment: approval is not the same as being on sale.
 *
 * This module ships in the site bundle: no supplier names, rates or terms here, only capacity facts.
 */
import { VEHICLE_SEATS, departureCapacity, type DepartureConfig } from "./departures";

export const OWNER_CONFIRMED_LABEL = "Owner confirmed — supplier correspondence retained externally" as const;

/**
 * Supplier basis recorded on every owner approval (migration 0015 CHECK). It covers the commercial
 * confirmation only: it is not a document inspection and not legal clearance.
 */
export const SUPPLIER_BASIS_STATEMENT =
  "Owner confirms supplier availability, guide arrangements and commercial terms from correspondence retained externally. Supporting supplier insurance/licensing documents have not been independently inspected unless separately recorded." as const;

export type ApprovedVehicleType = "minivan6" | "sprinter10" | "sprinter19";

export const APPROVED_VEHICLE_TYPES: readonly ApprovedVehicleType[] = ["minivan6", "sprinter10", "sprinter19"];

/** What one active owner approval allows for a departure. */
export type OwnerApprovalGrant = {
  approvalId: string;
  seatsPerDeparture: number;
  maxVehicles: number;
  vehicleTypes: readonly ApprovedVehicleType[];
  licensedGuides: number;
  englishGuides: number;
};

export type OwnerLaunchState = {
  /** The active approval covering the departure (the one it was released under, when released). */
  grant: OwnerApprovalGrant | null;
  /** The owner has released the departure for sale under an active approval that covers it. */
  released: boolean;
};

export const NO_OWNER_LAUNCH: OwnerLaunchState = { grant: null, released: false };

export function isOwnerControlled(departure: Pick<DepartureConfig, "launchControl">): boolean {
  return departure.launchControl === "owner_approval";
}

/** Largest group the approved vehicle types can carry online (the 19-seat Sprinter is never sold online). */
export function approvedVehicleSeats(grant: OwnerApprovalGrant): number {
  if (grant.vehicleTypes.includes("sprinter10")) return VEHICLE_SEATS.sprinter10;
  if (grant.vehicleTypes.includes("minivan6")) return VEHICLE_SEATS.minivan6;
  return 0;
}

/**
 * Seats a departure may sell online. For an owner-controlled departure this is the smaller of the coded
 * vehicle confirmation, the approved seats per departure and what the approved vehicle types carry; with
 * no active approval it is 0. The approval can narrow the coded ceiling, never widen it.
 */
export function onlineSeatCap(departure: DepartureConfig, launch: OwnerLaunchState | null | undefined): number {
  const coded = departureCapacity(departure);
  if (!isOwnerControlled(departure)) return coded;
  const grant = launch?.grant;
  if (!grant) return 0;
  return Math.max(0, Math.min(coded, grant.seatsPerDeparture, approvedVehicleSeats(grant)));
}

export function parseVehicleTypes(json: string): ApprovedVehicleType[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((v): v is ApprovedVehicleType => APPROVED_VEHICLE_TYPES.includes(v as ApprovedVehicleType));
}
