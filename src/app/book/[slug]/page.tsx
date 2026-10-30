import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHero } from "@/components/PageHero";
import { ApteraBookingEngine } from "@/components/booking/ApteraBookingEngine";
import { ScrollToTopOnEnter } from "@/components/booking/ScrollToTopOnEnter";
import { buildMetadata } from "@/lib/seo";
import { enquiryHref } from "@/lib/enquiry";
import { APTERA_BOOKING, BOOKING_SLUGS, bookingEnabled } from "@/lib/booking-runtime";

export function generateStaticParams() {
  return BOOKING_SLUGS.map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!(BOOKING_SLUGS as readonly string[]).includes(slug)) return {};
  return {
    ...buildMetadata({
      title: `Book: ${APTERA_BOOKING.title}`,
      description: "Secure booking page for the Ancient Aptera & Chania Old Town small-group shore excursion from Souda Cruise Port.",
      path: APTERA_BOOKING.bookingPath,
      noindex: true,
    }),
    robots: { index: false, follow: false },
  };
}

export default async function BookPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!(BOOKING_SLUGS as readonly string[]).includes(slug)) notFound();

  return (
    <>
      <ScrollToTopOnEnter />
      <PageHero title={`Book ${APTERA_BOOKING.title}`} subtitle="Guided small group · maximum 10 passengers · from Souda Cruise Port" compact />
      <section className="section-padding">
        <div className="container-wide max-w-3xl">
          <p className="mb-8 text-sm text-gray-600">
            <Link className="underline" href={`/shore-excursions/${APTERA_BOOKING.excursionSlug}/`}>About this excursion</Link>
          </p>
          {bookingEnabled ? (
            <ApteraBookingEngine />
          ) : (
            <div className="card-feature" data-testid="booking-closed">
              <h2 className="font-display text-xl font-bold text-gray-900">Online booking isn&apos;t open yet</h2>
              <p className="mt-3 text-gray-700">You can still ask about your cruise date and we&apos;ll reply with availability.</p>
              <Link className="btn-primary mt-5 inline-flex" href={enquiryHref(APTERA_BOOKING.excursionSlug)}>Register interest</Link>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
