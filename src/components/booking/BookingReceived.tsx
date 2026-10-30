"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { AnalyticsEvents, trackEvent } from "@/lib/analytics";
import { BOOKINGS_API_URL, type BookingProductRef } from "@/lib/booking-runtime";
import { formatDepartureDate, formatMoney, resetBookingSession } from "@/lib/booking-client";
import { useLocationSearch } from "@/lib/use-location-search";

type SessionState = {
  ok: boolean;
  stripePaid?: boolean;
  bookingFinalised?: boolean;
  awaitingSupplierConfirmation?: boolean;
  reference?: string | null;
  status?: string | null;
  cruiseDate?: string | null;
  shipName?: string | null;
  seats?: number | null;
  departureId?: string | null;
  amountTotal?: number | null;
  currency?: string | null;
};

type View =
  | { kind: "checking" }
  | { kind: "finalising"; data: SessionState }
  | { kind: "received"; data: SessionState }
  | { kind: "unpaid" }
  | { kind: "error" };

const MAX_POLLS = 15;
const POLL_MS = 2000;

export function BookingReceived({ product }: { product: BookingProductRef }) {
  const [view, setView] = useState<View>({ kind: "checking" });
  const search = useLocationSearch();
  const reference = new URLSearchParams(search).get("ref");
  const missingParams = search !== "" && !new URLSearchParams(search).get("session_id") && !reference;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get("session_id");
    const ref = params.get("ref");
    if (!sessionId && !ref) return;
    let polls = 0;
    let paidTracked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;

    async function poll() {
      polls += 1;
      try {
        const query = new URLSearchParams();
        if (sessionId) query.set("session_id", sessionId);
        if (ref) query.set("ref", ref);
        const res = await fetch(`${BOOKINGS_API_URL}/api/bookings/session?${query}`, { cache: "no-store" });
        const data = (await res.json()) as SessionState;
        if (!alive) return;
        if (!data.ok) throw new Error("verify failed");
        if (data.stripePaid && !paidTracked) {
          paidTracked = true;
          trackEvent(AnalyticsEvents.payment_succeeded, { productRef: product.productId, departureId: data.departureId ?? undefined, seats: data.seats ?? undefined });
        }
        if (data.bookingFinalised) {
          trackEvent(AnalyticsEvents.booking_confirmed, {
            productRef: product.productId,
            departureId: data.departureId ?? undefined,
            seats: data.seats ?? undefined,
            status: data.status ?? undefined,
          });
          resetBookingSession(window.sessionStorage, product.productId);
          setView({ kind: "received", data });
          return;
        }
        if (!data.stripePaid && polls >= 3) {
          setView({ kind: "unpaid" });
          return;
        }
        setView({ kind: "finalising", data });
        if (polls < MAX_POLLS) timer = setTimeout(poll, POLL_MS);
      } catch {
        if (!alive) return;
        if (polls < MAX_POLLS) timer = setTimeout(poll, POLL_MS);
        else setView({ kind: "error" });
      }
    }
    poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [product.productId]);

  if (missingParams) {
    return (
      <p className="text-gray-700" data-testid="received-missing">
        This page is shown after payment. If you&apos;ve just paid, check your email for your booking reference.
      </p>
    );
  }

  if (view.kind === "checking") {
    return <p role="status" className="text-gray-700">Checking your payment with Stripe…</p>;
  }

  if (view.kind === "unpaid") {
    return (
      <div className="rounded-xl border border-gray-200 bg-gray-50 p-6" data-testid="received-unpaid">
        <h2 className="text-xl font-semibold text-gray-900">Payment not completed</h2>
        <p className="mt-2 text-gray-700">We haven&apos;t received a payment for this booking, so no money has been taken.</p>
        <Link className="btn-primary mt-4 inline-flex" href={product.bookingPath}>Back to booking</Link>
      </div>
    );
  }

  if (view.kind === "error") {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-6" data-testid="received-error">
        <h2 className="text-xl font-semibold text-gray-900">We&apos;re still checking your booking</h2>
        <p className="mt-2 text-gray-700">
          If your card was charged, your booking is safe and you&apos;ll receive an email shortly.
          {reference ? ` Your reference is ${reference}.` : ""} Questions? Email info@wowatour.com.
        </p>
      </div>
    );
  }

  const data = view.data;
  const amount = data.amountTotal != null && data.currency ? formatMoney(data.amountTotal, data.currency.toUpperCase()) : null;

  return (
    <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-6" role="status" data-testid={view.kind === "received" ? "received-ok" : "received-finalising"}>
      <p className="text-sm font-semibold uppercase tracking-wide text-emerald-800">Payment received · Provisional, not yet confirmed</p>
      <h2 className="mt-2 text-2xl font-semibold text-gray-900">
        {view.kind === "received" ? "Thank you — we've received your booking request" : "Payment received — finalising your booking…"}
      </h2>
      <dl className="mt-4 grid gap-2 text-sm text-gray-800 sm:grid-cols-2">
        {data.reference && (
          <div>
            <dt className="text-gray-600">Reference</dt>
            <dd className="font-semibold" data-testid="received-reference">{data.reference}</dd>
          </div>
        )}
        {data.cruiseDate && (
          <div>
            <dt className="text-gray-600">Port date</dt>
            <dd>{formatDepartureDate(data.cruiseDate)}</dd>
          </div>
        )}
        {data.shipName && (
          <div>
            <dt className="text-gray-600">Ship</dt>
            <dd>{data.shipName}</dd>
          </div>
        )}
        {data.seats != null && (
          <div>
            <dt className="text-gray-600">Seats</dt>
            <dd>{data.seats}</dd>
          </div>
        )}
        {amount && (
          <div>
            <dt className="text-gray-600">Paid</dt>
            <dd>{amount}</dd>
          </div>
        )}
      </dl>
      <div className="mt-5 space-y-2 text-gray-800">
        <p>We&apos;ve emailed your booking acknowledgement with your payment details. Your booking is provisional: this is not yet a confirmation of your excursion.</p>
        <p>
          The departure runs once it has at least 4 paying passengers and our local partner confirms the vehicle and guide. We&apos;ll confirm whether your departure runs no later than 72 hours before your ship&apos;s arrival, and email you when your places are confirmed, with the meeting point and joining instructions. Please don&apos;t rely on any other arrangements until then.
        </p>
        <p>If we cancel the departure because too few passengers have booked, or for any other reason, the full amount you paid is refunded to your card.</p>
      </div>
    </div>
  );
}
