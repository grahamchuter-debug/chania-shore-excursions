/* eslint-disable @next/next/no-img-element -- draft image lives outside the optimised manifest so production bundles stay unchanged */
import Link from "next/link";
import { PageHero } from "@/components/PageHero";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { BookingModule, BookNowLink } from "@/components/booking/BookingModule";
import { buildMetadata } from "@/lib/seo";
import { FALASSARNA_BOOKING, bookingProductOnSale } from "@/lib/booking-products";
import { bookingEnabled as runtimeBookingEnabled } from "@/lib/booking-runtime";

const bookingEnabled = runtimeBookingEnabled && bookingProductOnSale(FALASSARNA_BOOKING);

/**
 * STAGING-ONLY DRAFT. Not linked from any published page, not in the sitemap, noindex/nofollow,
 * and removed from production output by scripts/prune-booking-routes.mjs (predeploy checks verify).
 * Publishing it is an owner decision (cannibalisation with the olive oil, winery and beach pages).
 */
const PATH = FALASSARNA_BOOKING.excursionPath;

export const metadata = {
  ...buildMetadata({
    title: "Falassarna Beach, Honey, Olive Oil & Wine Shore Excursion (draft)",
    description: "Draft: a long-call shore excursion from Souda Cruise Port to Falassarna beach with honey, olive oil and wine tastings.",
    path: PATH,
    noindex: true,
  }),
  robots: { index: false, follow: false },
};

const PLAN: ReadonlyArray<{ phase: string; time: string; detail: string }> = [
  { phase: "Souda port to Falassarna", time: "45–80 min", detail: "Our partner estimates 45 minutes; public route planners suggest 60–80. Being confirmed." },
  { phase: "Falassarna beach", time: "About 2 hours", detail: "Free time on the beach on Crete's west coast." },
  { phase: "Wine tasting", time: "About 40 min", detail: "Adults 18+ only." },
  { phase: "Honey and olive oil tasting", time: "About 1¼ hours", detail: "Included for everyone." },
  { phase: "Return to Souda port", time: "About 25–30 min", detail: "Transfers between the beach and the tasting venues are still to be confirmed." },
];

export default function FalassarnaDraftPage() {
  const breadcrumbs = [
    { name: "Home", path: "/" },
    { name: "Shore Excursions", path: "/shore-excursions" },
    { name: "Falassarna Beach, Honey, Olive Oil & Wine", path: PATH },
  ];
  return (
    <>
      <PageHero title="Falassarna Beach, Honey, Olive Oil & Wine" subtitle="Long port calls only · from Souda Cruise Port" compact />
      <section className="section-padding">
        <div className="container-wide max-w-4xl">
          <Breadcrumbs items={breadcrumbs} />
          <div className="mt-4 rounded-xl border-2 border-dashed border-amber-400 bg-amber-50 p-4 text-sm text-amber-900" data-testid="draft-banner">
            <strong>STAGING DRAFT — not published.</strong> This page is not indexed, not in the sitemap and not part of the live site. Timings, venues and prices are provisional.
          </div>

          <figure className="mt-8">
            <img
              src="/images/drafts/falassarna-beach.jpg"
              alt="Falassarna bay and beach on the west coast of Crete"
              width={1600}
              height={1200}
              className="w-full rounded-2xl object-cover"
              loading="lazy"
            />
            <figcaption className="mt-2 text-xs text-gray-500" data-testid="image-credit">
              Photo: Falassarna (Φαλάσαρνα 4585) by C messier, CC0 1.0 public domain dedication, via{" "}
              <a className="underline" href="https://commons.wikimedia.org/wiki/File:%CE%A6%CE%B1%CE%BB%CE%AC%CF%83%CE%B1%CF%81%CE%BD%CE%B1_4585.JPG">
                Wikimedia Commons
              </a>
              .
            </figcaption>
          </figure>

          <p className="mt-8 text-lg text-gray-800">
            A long-call day from Souda Cruise Port to Falassarna on Crete&apos;s west coast: time on the beach, then tastings of local wine, honey and olive oil on the way back.
            It needs a long port call, so it only runs on dates where the provisional plan leaves a generous margin before all-aboard.
          </p>

          <div className="mt-10">
            <h2 className="section-title text-2xl mb-4">Provisional plan</h2>
            <p className="mb-4 text-sm text-gray-600">
              Our local partner&apos;s outline, still being confirmed. With the transfers between venues we plan the day at 6 to 6⅔ hours. Timings vary with traffic and on the day.
            </p>
            <ol className="space-y-3">
              {PLAN.map((p) => (
                <li key={p.phase} className="rounded-xl border border-gray-200 bg-white p-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-semibold text-gray-900">{p.phase}</span>
                    <span className="text-sm text-gray-600">{p.time}</span>
                  </div>
                  <p className="mt-1 text-sm text-gray-700">{p.detail}</p>
                </li>
              ))}
            </ol>
          </div>

          <div className="mt-10 grid gap-6 md:grid-cols-2">
            <div className="card-feature">
              <h2 className="font-display text-xl font-bold text-gray-900">Included</h2>
              <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-gray-700">
                <li>Transport from and back to Souda Cruise Port in a small-group vehicle (maximum 10 passengers)</li>
                <li>English-speaking driver; groups of 10 also have an English-speaking guide</li>
                <li>Honey and olive oil tasting for everyone</li>
                <li>Wine tasting for adults 18+</li>
              </ul>
            </div>
            <div className="card-feature">
              <h2 className="font-display text-xl font-bold text-gray-900">Good to know</h2>
              <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-gray-700">
                <li>This is a driver-led day, not a licensed-guide tour.</li>
                <li>Greek law does not allow alcohol to be served to under-18s, so children skip the wine tasting and pay a lower child price.</li>
                <li>Everyone takes a seat, including infants.</li>
                <li>Bring swimwear, a towel and sun protection.</li>
              </ul>
            </div>
          </div>

          {bookingEnabled && <BookingModule product={FALASSARNA_BOOKING} />}

          <div className="mt-10 flex flex-wrap gap-3">
            <Link href="/enquire/" className="btn-secondary">Enquire</Link>
            {bookingEnabled && <BookNowLink product={FALASSARNA_BOOKING} />}
          </div>
        </div>
      </section>
    </>
  );
}
