/**
 * Supplier acceptance of proposed departures. Public/admin facts only in this module:
 * no supplier trading name, rates or margins.
 */
import {
  AGIA_TRIADA_DEPARTURES_2027,
  AGIA_TRIADA_DEPARTURES_2028,
  APTERA_DEPARTURES_2027,
} from "../../../shared/destinations/chania-departures";
import { findChaniaDeparture } from "../../../shared/destinations/chania-tours";
import type { DepartureConfig } from "../../../shared/world-booking/departures";
import { raiseOpsAlert } from "./alerts";
import { updateBookingState } from "./db";

export type SupplierDepartureStatus = "awaiting_confirmation" | "accepted" | "declined" | "alternative_proposed";

export type SupplierDepartureResponse = {
  departure_id: string;
  product_id: string;
  status: SupplierDepartureStatus;
  alternative_note: string | null;
  responded_at: string | null;
  updated_at: string;
};

type DbEnv = { DB: D1Database; OPS_ALERT_EMAIL?: string; PAYMENTS_MODE?: string };

export function supplierAcceptanceDepartures(): readonly DepartureConfig[] {
  return [
    ...APTERA_DEPARTURES_2027,
    ...AGIA_TRIADA_DEPARTURES_2027.filter((d) => d.planStatus !== "reserve"),
    ...AGIA_TRIADA_DEPARTURES_2028,
  ];
}

export function supplierProductId(departureId: string): string | null {
  return findChaniaDeparture(departureId, { includeTestOnly: false })?.tour.product.id ?? null;
}

export function commercialSeason(date: string): "2027" | "2028" | "other" {
  if (date.startsWith("2027-")) return "2027";
  if (date.startsWith("2028-")) return "2028";
  return "other";
}

export async function getSupplierDepartureResponse(env: DbEnv, departureId: string): Promise<SupplierDepartureResponse | null> {
  return (
    (await env.DB.prepare(`SELECT * FROM supplier_departure_responses WHERE departure_id = ?`).bind(departureId).first<SupplierDepartureResponse>()) ??
    null
  );
}

export async function listSupplierDepartureResponses(env: DbEnv): Promise<Map<string, SupplierDepartureResponse>> {
  const rows = (await env.DB.prepare(`SELECT * FROM supplier_departure_responses`).all<SupplierDepartureResponse>()).results ?? [];
  return new Map(rows.map((row) => [row.departure_id, row]));
}

export function supplierStatusLabel(response: SupplierDepartureResponse | null | undefined): string {
  if (!response || response.status === "awaiting_confirmation") return "Awaiting supplier confirmation";
  if (response.status === "accepted") return "Supplier accepted — sale still closed";
  if (response.status === "declined") return "Supplier declined — owner action required";
  return "Supplier proposed an alternative — owner action required";
}

async function upsertResponse(
  env: DbEnv,
  departureId: string,
  status: SupplierDepartureStatus,
  alternativeNote: string | null,
): Promise<void> {
  const productId = supplierProductId(departureId);
  if (!productId) throw new Error("UNKNOWN_SUPPLIER_DEPARTURE");
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO supplier_departure_responses (departure_id, product_id, status, alternative_note, responded_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5)
     ON CONFLICT(departure_id) DO UPDATE SET
       status = excluded.status,
       alternative_note = excluded.alternative_note,
       responded_at = excluded.responded_at,
       updated_at = excluded.updated_at`,
  )
    .bind(departureId, productId, status, alternativeNote, now)
    .run();
}

async function flagPaidBookingsForOwner(env: DbEnv, departureId: string, reason: string): Promise<string[]> {
  const rows =
    (
      await env.DB.prepare(
        `SELECT booking_reference FROM bookings
         WHERE departure_id = ? AND payment_status = 'paid' AND status NOT IN ('confirmed', 'supplier_declined', 'cancelled')`,
      )
        .bind(departureId)
        .all<{ booking_reference: string }>()
    ).results ?? [];
  for (const row of rows) {
    await updateBookingState(env, row.booking_reference, {
      status: "action_required",
      action_reason: reason,
    });
  }
  return rows.map((r) => r.booking_reference);
}

export async function recordSupplierDepartureAction(
  env: DbEnv,
  input: { departureId: string; action: "accept" | "decline" | "alternative"; alternativeNote?: string | null },
): Promise<{ ok: true; status: SupplierDepartureStatus } | { ok: false; message: string }> {
  const departure = supplierAcceptanceDepartures().find((d) => d.id === input.departureId);
  if (!departure) return { ok: false, message: "That departure is not on the supplier acceptance list." };

  if (input.action === "accept") {
    await upsertResponse(env, departure.id, "accepted", null);
    return { ok: true, status: "accepted" };
  }

  if (input.action === "alternative") {
    const note = (input.alternativeNote ?? "").trim().slice(0, 1000);
    if (!note) return { ok: false, message: "Describe the alternative arrangement before sending it." };
    await upsertResponse(env, departure.id, "alternative_proposed", note);
    const refs = await flagPaidBookingsForOwner(env, departure.id, "supplier_alternative_proposed");
    await raiseOpsAlert(env, {
      kind: "supplier_alternative_proposed",
      severity: "warning",
      departureId: departure.id,
      dedupeKey: `supplier_alternative_proposed:${departure.id}:${note.slice(0, 40)}`,
      message: `Supplier proposed an alternative for ${departure.id} (${departure.date}, ${departure.shipName}). Review the proposal, then offer the customer an alternative tour or keep the original request. No refund has been issued.`,
      detail: { note, bookingReferences: refs, season: commercialSeason(departure.date) },
    });
    return { ok: true, status: "alternative_proposed" };
  }

  await upsertResponse(env, departure.id, "declined", null);
  const refs = await flagPaidBookingsForOwner(env, departure.id, "supplier_declined_awaiting_owner_decision");
  await raiseOpsAlert(env, {
    kind: "supplier_departure_declined",
    severity: "critical",
    departureId: departure.id,
    dedupeKey: `supplier_departure_declined:${departure.id}`,
    message: `Supplier declined ${departure.id} (${departure.date}, ${departure.shipName}). Offer an alternative tour or issue a full refund. No refund has been issued automatically.`,
    detail: { bookingReferences: refs, season: commercialSeason(departure.date) },
  });
  return { ok: true, status: "declined" };
}
