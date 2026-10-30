import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHero } from "@/components/PageHero";
import { BookingEngine } from "@/components/booking/BookingEngine";
import { ScrollToTopOnEnter } from "@/components/booking/ScrollToTopOnEnter";
import { buildMetadata } from "@/lib/seo";
import { enquiryHref } from "@/lib/enquiry";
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
      title: `Book: ${product.title}`,
      description: product.description,
      path: product.bookingPath,
      noindex: true,
    }),
    robots: { index: false, follow: false },
  };
}

export default async function BookPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const product = bookingProductBySlug(slug);
  if (!product) notFound();

  return (
    <>
      <ScrollToTopOnEnter />
      <PageHero title={`Book ${product.title}`} subtitle={product.subtitle} compact />
      <section className="section-padding">
        <div className="container-wide max-w-3xl">
          <p className="mb-8 text-sm text-gray-600">
            <Link className="underline" href={product.excursionPath}>About this excursion</Link>
          </p>
          {bookingEnabled ? (
            <BookingEngine product={product} />
          ) : (
            <div className="card-feature" data-testid="booking-closed">
              <h2 className="font-display text-xl font-bold text-gray-900">Online booking isn&apos;t open yet</h2>
              <p className="mt-3 text-gray-700">You can still ask about your cruise date and we&apos;ll reply with availability.</p>
              <Link className="btn-primary mt-5 inline-flex" href={product.draft ? "/enquire/" : enquiryHref(product.excursionSlug)}>Register interest</Link>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
