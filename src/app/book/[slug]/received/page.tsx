import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHero } from "@/components/PageHero";
import { BookingReceived } from "@/components/booking/BookingReceived";
import { buildMetadata } from "@/lib/seo";
import { BOOKING_SLUGS, bookingProductBySlug } from "@/lib/booking-products";
import { bookingEnabled } from "@/lib/booking-runtime";

export function generateStaticParams() {
  return BOOKING_SLUGS.map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const product = bookingProductBySlug(slug);
  if (!product) return {};
  return {
    ...buildMetadata({
      title: `Booking request received: ${product.title}`,
      description: `Your booking request and payment for the ${product.title.replace(/ Shore Excursion$/, "")} shore excursion have been received.`,
      path: product.receivedPath,
      noindex: true,
    }),
    robots: { index: false, follow: false },
  };
}

export default async function BookingReceivedPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const product = bookingProductBySlug(slug);
  if (!product) notFound();

  return (
    <>
      <PageHero title="Booking request received" subtitle={product.title} compact />
      <section className="section-padding">
        <div className="container-wide max-w-3xl">
          {bookingEnabled ? (
            <BookingReceived product={product} />
          ) : (
            <p className="text-gray-700">
              Online booking isn&apos;t open yet. <Link className="underline" href={product.excursionPath}>Back to the excursion</Link>.
            </p>
          )}
        </div>
      </section>
    </>
  );
}
