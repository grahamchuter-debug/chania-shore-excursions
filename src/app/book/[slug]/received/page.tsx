import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHero } from "@/components/PageHero";
import { BookingReceived } from "@/components/booking/BookingReceived";
import { buildMetadata } from "@/lib/seo";
import { APTERA_BOOKING, BOOKING_SLUGS, bookingEnabled } from "@/lib/booking-runtime";

export function generateStaticParams() {
  return BOOKING_SLUGS.map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!(BOOKING_SLUGS as readonly string[]).includes(slug)) return {};
  return {
    ...buildMetadata({
      title: `Booking request received: ${APTERA_BOOKING.title}`,
      description: "Your booking request and payment for the Ancient Aptera & Chania Old Town shore excursion have been received.",
      path: APTERA_BOOKING.receivedPath,
      noindex: true,
    }),
    robots: { index: false, follow: false },
  };
}

export default async function BookingReceivedPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!(BOOKING_SLUGS as readonly string[]).includes(slug)) notFound();

  return (
    <>
      <PageHero title="Booking request received" subtitle={APTERA_BOOKING.title} compact />
      <section className="section-padding">
        <div className="container-wide max-w-3xl">
          {bookingEnabled ? (
            <BookingReceived />
          ) : (
            <p className="text-gray-700">
              Online booking isn&apos;t open yet. <Link className="underline" href={`/shore-excursions/${APTERA_BOOKING.excursionSlug}/`}>Back to the excursion</Link>.
            </p>
          )}
        </div>
      </section>
    </>
  );
}
