"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { AnalyticsEvents, trackEvent } from "@/lib/analytics";
import { BOOKINGS_API_URL, TURNSTILE_SITE_KEY, attributionFrom, type BookingProductRef } from "@/lib/booking-runtime";
import { TurnstileWidget } from "@/components/booking/TurnstileWidget";
import {
  bandRange,
  bookingSessionId,
  formatDepartureDate,
  formatMoney,
  guestProblems,
  isBookable,
  quoteCents,
  seatLimit,
  seatsFor,
  singleSeatPrice,
  statusLabel,
  type Availability,
  type Departure,
  type Guests,
} from "@/lib/booking-client";
import { enquiryHref } from "@/lib/enquiry";
import { useLocationSearch } from "@/lib/use-location-search";

type LoadState = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; data: Availability };

function agesBetween(min: number, max: number): number[] {
  return Array.from({ length: Math.max(0, max - min + 1) }, (_, i) => min + i);
}

const inputClass =
  "mt-1 block w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-base text-gray-900 shadow-sm focus:border-coastal-600 focus:outline-none focus:ring-2 focus:ring-coastal-500";

function Stepper({
  label,
  hint,
  value,
  min,
  max,
  onChange,
  testId,
}: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
  testId: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div>
        <div className="font-medium text-gray-900">{label}</div>
        <div className="text-sm text-gray-600">{hint}</div>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="h-11 w-11 rounded-full border border-coastal-200 text-lg font-semibold text-coastal-800 disabled:opacity-40"
          onClick={() => onChange(value - 1)}
          disabled={value <= min}
          aria-label={`Fewer ${label.toLowerCase()}`}
          data-testid={`${testId}-minus`}
        >
          −
        </button>
        <output className="w-6 text-center text-lg font-semibold" aria-live="polite" data-testid={`${testId}-count`}>
          {value}
        </output>
        <button
          type="button"
          className="h-11 w-11 rounded-full border border-coastal-200 text-lg font-semibold text-coastal-800 disabled:opacity-40"
          onClick={() => onChange(value + 1)}
          disabled={value >= max}
          aria-label={`More ${label.toLowerCase()}`}
          data-testid={`${testId}-plus`}
        >
          +
        </button>
      </div>
    </div>
  );
}

export function BookingEngine({ product }: { product: BookingProductRef }) {
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [departureId, setDepartureId] = useState<string>("");
  const [guests, setGuests] = useState<Guests>({ adults: 2, children: 0, infants: 0 });
  const [ages, setAges] = useState<(number | null)[]>([]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [ackRequest, setAckRequest] = useState(false);
  const [ackMinimum, setAckMinimum] = useState(false);
  const [ackAdmission, setAckAdmission] = useState(false);
  const productId = product.productId;
  const enquiryLink = product.draft ? "/enquire/" : enquiryHref(product.excursionSlug);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileReset, setTurnstileReset] = useState(0);
  const needsTurnstile = TURNSTILE_SITE_KEY !== "";
  const search = useLocationSearch();
  const cancelled = new URLSearchParams(search).get("checkout") === "cancelled";

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const preselect = params.get("departure");
    const adultsParam = Number(params.get("adults"));
    let alive = true;
    fetch(`${BOOKINGS_API_URL}/api/bookings/availability?productId=${encodeURIComponent(productId)}`, { cache: "no-store" })
      .then(async (res) => {
        const data = (await res.json()) as Availability | { ok: false; message?: string };
        if (!alive) return;
        if (!res.ok || !data.ok) throw new Error(("message" in data && data.message) || "Availability could not be loaded.");
        setLoad({ kind: "ready", data });
        const pick = data.departures.find((d) => d.id === preselect);
        if (pick) setDepartureId(pick.id);
        if (Number.isInteger(adultsParam) && adultsParam >= 1 && adultsParam <= 10) {
          setGuests((current) => ({ ...current, adults: adultsParam }));
        }
      })
      .catch((err: unknown) => {
        if (alive) setLoad({ kind: "error", message: err instanceof Error ? err.message : "Availability could not be loaded." });
      });
    return () => {
      alive = false;
    };
  }, [productId]);

  const data = load.kind === "ready" ? load.data : null;
  const departure: Departure | undefined = data?.departures.find((d) => d.id === departureId);
  const limit = seatLimit(departure, data?.maxSeatsPerBooking ?? 10);
  const minimum = departure?.minimumPaidSeats ?? data?.minimumPaidSeats ?? 4;
  const decisionHours = data?.operateDecisionHours ?? 72;
  const seats = seatsFor(guests);
  const totalCents = data?.pricing ? quoteCents(data.pricing, guests) : null;
  const adultBand = bandRange(data?.ageBands, "adult");
  const childBand = bandRange(data?.ageBands, "child");
  const infantBand = bandRange(data?.ageBands, "infant");
  const childAges = agesBetween(childBand.min, childBand.max ?? childBand.min);
  const admissionAck = data?.inclusions?.admissionAcknowledgement ?? null;
  const needsAdmissionAck = admissionAck != null;
  const problems = guestProblems(guests, ages, limit, adultBand.min);

  function updateGuests(next: Guests) {
    setGuests(next);
    setAges((current) => {
      const copy = current.slice(0, next.children);
      while (copy.length < next.children) copy.push(null);
      return copy;
    });
  }

  function chooseDeparture(d: Departure) {
    if (!isBookable(d)) return;
    setDepartureId(d.id);
    setError(null);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting || !data || !departure || totalCents == null) return;
    if (problems.length) {
      setError(problems[0]);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`${BOOKINGS_API_URL}/api/bookings/checkout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          productId,
          departureId: departure.id,
          bookingSessionId: bookingSessionId(window.sessionStorage, productId),
          guests,
          childrenAges: ages,
          customer: { name, email, phone, operationalNotes: notes || undefined },
          acknowledgements: { request: ackRequest, minimumNumbers: ackMinimum, admissionExcluded: needsAdmissionAck ? ackAdmission : false },
          clientDisplayedTotalCents: totalCents,
          attribution: attributionFrom(window.location.search),
          ...(needsTurnstile && turnstileToken ? { turnstileToken } : {}),
        }),
      });
      const json = (await res.json()) as { ok: boolean; url?: string; message?: string };
      if (!res.ok || !json.ok || !json.url) {
        setError(json.message ?? "We couldn't start the secure payment. No payment was taken.");
        setSubmitting(false);
        if (needsTurnstile) setTurnstileReset((n) => n + 1);
        return;
      }
      trackEvent(AnalyticsEvents.checkout_started, { productRef: productId, departureId: departure.id, seats });
      window.location.assign(json.url);
    } catch {
      setError("We couldn't reach the booking service. No payment was taken — please try again.");
      setSubmitting(false);
      if (needsTurnstile) setTurnstileReset((n) => n + 1);
    }
  }

  if (load.kind === "loading") {
    return <p className="text-gray-700" role="status">Loading departures…</p>;
  }
  if (load.kind === "error") {
    return (
      <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-5 text-red-900">
        <p>{load.message}</p>
        <p className="mt-2">
          You can still <Link className="underline" href={enquiryLink}>send us an enquiry</Link>.
        </p>
      </div>
    );
  }

  const bookable = load.data.departures.filter(isBookable);

  return (
    <form onSubmit={submit} className="space-y-10" data-testid="booking-form" noValidate>
      {process.env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME === "test" && (
        <div className="rounded-xl border-2 border-dashed border-amber-400 bg-amber-50 p-4 text-sm text-amber-900" data-testid="test-banner">
          <strong>STAGING — Stripe test mode.</strong> No real money is taken. Use Stripe test cards only. Prices shown are{" "}
          {load.data.priceApproved ? "approved" : "PROPOSED and not approved for sale"}.
        </div>
      )}
      {cancelled && (
        <div role="status" className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-gray-800" data-testid="cancelled-banner">
          Payment was not completed, so no money has been taken. You can choose a departure and try again.
        </div>
      )}

      <fieldset>
        <legend className="font-display text-2xl font-semibold text-gray-900">1. Choose your ship&apos;s date</legend>
        <p className="mt-2 text-sm text-gray-600">
          Departs Souda Cruise Port. Ship times are from published cruise schedules and must be checked against your own cruise documents.
        </p>
        <div className="mt-5 space-y-6" data-testid="departure-list">
          {[...new Set(load.data.departures.map((d) => d.date.slice(0, 4)))].sort().map((season) => (
            <div key={season} data-testid={`departure-season-${season}`}>
              <h3 className="font-display text-lg font-semibold text-gray-900">{season} departures</h3>
              {season === "2028" && (
                <p className="mt-1 text-sm text-gray-600">These 2028 dates are kept separate from the 2027 programme.</p>
              )}
              <ul className="mt-3 grid gap-3 sm:grid-cols-2">
                {load.data.departures
                  .filter((d) => d.date.startsWith(season))
                  .map((d) => {
                    const selected = d.id === departureId;
                    const open = isBookable(d);
                    return (
                      <li key={d.id}>
                        <button
                          type="button"
                          onClick={() => chooseDeparture(d)}
                          disabled={!open}
                          aria-pressed={selected}
                          data-testid={`departure-${d.id}`}
                          className={`w-full rounded-xl border p-4 text-left transition ${
                            selected ? "border-coastal-700 bg-coastal-50 ring-2 ring-coastal-600" : "border-gray-200 bg-white"
                          } ${open ? "hover:border-coastal-400" : "cursor-not-allowed opacity-60"}`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <span className="font-semibold text-gray-900">{formatDepartureDate(d.date)}</span>
                            <span className={`pill ${open ? "" : "bg-gray-100 text-gray-600"}`}>{statusLabel(d)}</span>
                          </div>
                          <div className="mt-1 text-sm text-gray-700">{d.shipName}</div>
                          <div className="mt-1 text-xs text-gray-500">
                            In port {d.portArrival}–{d.portDeparture}
                            {d.timesToVerify ? " (to verify)" : ""}
                          </div>
                        </button>
                      </li>
                    );
                  })}
              </ul>
            </div>
          ))}
        </div>
        {bookable.length === 0 && (
          <p className="mt-4 rounded-lg bg-gray-50 p-4 text-gray-700" data-testid="no-departures">
            No departures are open for online booking yet. <Link className="underline" href={enquiryLink}>Register interest</Link> and we&apos;ll tell you when your date opens.
          </p>
        )}
        {departure && !isBookable(departure) && (
          <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950" data-testid="conditional-reservation">
            This reservation is conditional. {formatDepartureDate(departure.date)} · {departure.shipName} is awaiting supplier confirmation.
            Payment is not open for this date. A payment, when booking opens, does not confirm the excursion until our local partner accepts the departure.
            If they decline, we will offer an alternative tour or a full refund.
          </p>
        )}
      </fieldset>

      <fieldset disabled={!departure || !isBookable(departure)}>
        <legend className="font-display text-2xl font-semibold text-gray-900">2. Who&apos;s coming?</legend>
        <p className="mt-2 text-sm text-gray-600">
          Small group, maximum {load.data.maxGroupSize ?? 10} passengers. Everyone takes a seat and pays for it, including infants. Child seats are free when you tell us children&apos;s ages.
        </p>
        {load.data.inclusions?.summary && (
          <p className="mt-2 text-sm text-gray-600" data-testid="inclusions-summary">
            {load.data.inclusions.summary}
          </p>
        )}
        {departure && isBookable(departure) && departure.seatCap != null && departure.seatCap > 0 && departure.seatCap < (load.data.maxGroupSize ?? 10) && (
          <p className="mt-2 text-sm text-gray-600" data-testid="seat-cap-note">
            This date currently takes up to {departure.seatCap} guests. For a larger party, <Link className="underline" href={enquiryLink}>ask us</Link>.
          </p>
        )}
        <div className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200 bg-white px-4">
          <Stepper label="Adults" hint={`Age ${adultBand.min}+`} value={guests.adults} min={1} max={guests.adults + (limit - seats)} onChange={(n) => updateGuests({ ...guests, adults: n })} testId="adults" />
          <Stepper label="Children" hint={`Age ${childBand.min}–${childBand.max ?? childBand.min}`} value={guests.children} min={0} max={guests.children + (limit - seats)} onChange={(n) => updateGuests({ ...guests, children: n })} testId="children" />
          <Stepper label="Infants" hint={`Under ${(infantBand.max ?? 1) + 1} (needs a seat)`} value={guests.infants} min={0} max={guests.infants + (limit - seats)} onChange={(n) => updateGuests({ ...guests, infants: n })} testId="infants" />
        </div>
        {guests.children > 0 && (
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            {ages.map((age, i) => (
              <label key={i} className="block text-sm font-medium text-gray-800">
                Child {i + 1} age
                <select
                  className={inputClass}
                  value={age ?? ""}
                  onChange={(e) => setAges((a) => a.map((v, j) => (j === i ? (e.target.value ? Number(e.target.value) : null) : v)))}
                  data-testid={`child-age-${i}`}
                  required
                >
                  <option value="">Select age</option>
                  {childAges.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        )}
      </fieldset>

      <fieldset disabled={!departure || !isBookable(departure)}>
        <legend className="font-display text-2xl font-semibold text-gray-900">3. Lead guest</legend>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <label className="block text-sm font-medium text-gray-800">
            Full name
            <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required data-testid="lead-name" />
          </label>
          <label className="block text-sm font-medium text-gray-800">
            Email
            <input className={inputClass} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required data-testid="lead-email" />
          </label>
          <label className="block text-sm font-medium text-gray-800">
            Mobile / WhatsApp (with country code)
            <input className={inputClass} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" required data-testid="lead-phone" />
          </label>
          <label className="block text-sm font-medium text-gray-800 sm:col-span-2">
            Special requirements (optional)
            <textarea className={inputClass} rows={3} value={notes} maxLength={1500} onChange={(e) => setNotes(e.target.value)} data-testid="lead-notes" placeholder="Mobility, dietary, child seat details…" />
          </label>
        </div>
      </fieldset>

      <fieldset disabled={!departure || !isBookable(departure)} className="space-y-3">
        <legend className="font-display text-2xl font-semibold text-gray-900">4. Please confirm</legend>
        <label className="flex gap-3 text-sm text-gray-800">
          <input type="checkbox" className="mt-1 h-5 w-5" checked={ackRequest} onChange={(e) => setAckRequest(e.target.checked)} data-testid="ack-request" />
          <span>I understand this is a conditional reservation. Payment does not confirm the excursion. My places are confirmed only when I receive a separate confirmation email after our local partner accepts the departure. If they decline, you will offer an alternative tour or a full refund.</span>
        </label>
        <label className="flex gap-3 text-sm text-gray-800">
          <input type="checkbox" className="mt-1 h-5 w-5" checked={ackMinimum} onChange={(e) => setAckMinimum(e.target.checked)} data-testid="ack-minimum" />
          <span>
            {`I understand my booking is provisional: the departure needs at least ${minimum} paying passengers (infants included) and our local partner's confirmation of vehicle and guide. You'll tell me whether it runs no later than ${decisionHours} hours before my ship's arrival. If you cancel because too few passengers have booked, or for any other reason, I get a full refund.`}
          </span>
        </label>
        {needsAdmissionAck && (
          <label className="flex gap-3 text-sm text-gray-800">
            <input type="checkbox" className="mt-1 h-5 w-5" checked={ackAdmission} onChange={(e) => setAckAdmission(e.target.checked)} data-testid="ack-admission" />
            <span>{admissionAck}</span>
          </label>
        )}
      </fieldset>

      <div className="rounded-2xl border border-coastal-100 bg-coastal-50/60 p-5" data-testid="summary">
        {departure && load.data.pricing && totalCents != null ? (
          <>
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-gray-700">
                {formatDepartureDate(departure.date)} · {seats} seat{seats === 1 ? "" : "s"}
              </span>
              <span className="text-2xl font-semibold text-gray-900" data-testid="total">
                {formatMoney(totalCents, load.data.pricing.currency)}
              </span>
            </div>
            <p className="mt-1 text-xs text-gray-600" data-testid="price-breakdown">
              {singleSeatPrice(load.data.pricing) ? (
                `${formatMoney(load.data.pricing.adult * 100, load.data.pricing.currency)} per seat, every age`
              ) : (
                <>
                  Adult {formatMoney(load.data.pricing.adult * 100, load.data.pricing.currency)}
                  {load.data.pricing.child != null && ` · Child ${formatMoney(load.data.pricing.child * 100, load.data.pricing.currency)}`}
                  {load.data.pricing.infant != null && ` · Infant seat ${formatMoney(load.data.pricing.infant * 100, load.data.pricing.currency)}`}
                </>
              )}
              {load.data.pricing.proposedNotApproved && " · PROPOSED price (staging only)"}
            </p>
          </>
        ) : (
          <p className="text-gray-700">Choose a departure to see your total.</p>
        )}
        {error && (
          <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" data-testid="booking-error">
            {error}
          </p>
        )}
        {needsTurnstile && <TurnstileWidget siteKey={TURNSTILE_SITE_KEY} onToken={setTurnstileToken} resetSignal={turnstileReset} />}
        <button
          type="submit"
          className="btn-primary mt-4 w-full disabled:cursor-not-allowed disabled:opacity-60"
          disabled={
            !departure ||
            !isBookable(departure) ||
            submitting ||
            !ackRequest ||
            !ackMinimum ||
            (needsAdmissionAck && !ackAdmission) ||
            !name ||
            !email ||
            !phone ||
            (needsTurnstile && !turnstileToken)
          }
          data-testid="pay-button"
        >
          {submitting ? "Opening secure payment…" : "Continue to secure payment"}
        </button>
        <p className="mt-3 text-xs text-gray-600">
          You&apos;re booking directly with Wow A Tour. Payment is taken securely by Stripe in euros. We&apos;ll email your booking acknowledgement with your payment details straight away. Your booking stays provisional until we email your confirmation. If the local partner declines, we will offer an alternative tour or a full refund.
        </p>
      </div>
    </form>
  );
}
