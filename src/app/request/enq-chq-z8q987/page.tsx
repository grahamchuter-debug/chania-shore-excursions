import { PageHero } from "@/components/PageHero";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { JsonLd } from "@/components/JsonLd";
import { EnquiryFormShell } from "@/components/EnquiryFormShell";
import { breadcrumbSchema, webPageSchema } from "@/lib/schema";
import { buildMetadata } from "@/lib/seo";
import { SITE } from "@/lib/site";
import { ENQUIRY_SITE_ID } from "@/lib/enquiry";
import { ENQ_CHQ_Z8Q987 } from "@/lib/personal-request";
import { bookingEnabled } from "@/lib/booking-runtime";
import Link from "next/link";

const path = ENQ_CHQ_Z8Q987.path;
const title = "Request your Chania port day";
const description =
  "Personalised request for Agia Triada Monastery & Chania on Sun Princess, Thursday 6 April 2028. No payment is taken on this page.";

export const metadata = {
  ...buildMetadata({
    title,
    description,
    path,
    noindex: true,
  }),
  robots: { index: false, follow: false },
};

const breadcrumbs = [
  { name: "Home", path: "/" },
  { name: "Your request", path },
];

export default function PersonalisedRequestPage() {
  return (
    <>
      <JsonLd data={[breadcrumbSchema(breadcrumbs), webPageSchema({ title, description, path })]} />
      <PageHero
        title="Request your Chania port day"
        subtitle="Sun Princess · Thursday 6 April 2028 · Souda Bay 07:00–17:00 · 2 passengers"
        compact
      />
      <section className="section-padding">
        <div className="container-wide max-w-xl">
          <Breadcrumbs items={breadcrumbs} />
          <div className="card-feature" data-testid="personalised-request">
            <p className="text-sm font-medium text-coastal-800">Enquiry {ENQ_CHQ_Z8Q987.enquiryRef}</p>
            <h2 className="mt-2 font-display text-xl font-bold text-gray-900">{ENQ_CHQ_Z8Q987.productTitle}</h2>
            <dl className="mt-4 grid gap-2 text-sm text-gray-700">
              <div>
                <dt className="font-medium text-gray-900">Ship</dt>
                <dd>{ENQ_CHQ_Z8Q987.ship}</dd>
              </div>
              <div>
                <dt className="font-medium text-gray-900">Port call</dt>
                <dd>
                  {ENQ_CHQ_Z8Q987.travelDateLabel}, {ENQ_CHQ_Z8Q987.portCallLabel}
                </dd>
              </div>
              <div>
                <dt className="font-medium text-gray-900">Party</dt>
                <dd>{ENQ_CHQ_Z8Q987.guestsLabel}</dd>
              </div>
            </dl>
            <p className="mt-4 text-sm text-gray-700">
              This reservation is conditional. A payment, when booking opens, does not confirm the excursion. We confirm
              only after our local partner accepts the departure. If they decline, we will offer an alternative tour or a
              full refund.
            </p>
            <p className="mt-3 text-sm text-gray-700">
              The proposed shared price is €{ENQ_CHQ_Z8Q987.proposedRetailEur} per person, with{" "}
              {ENQ_CHQ_Z8Q987.proposedMinimumPaying} paying passengers as the proposed commercial minimum. Both are
              subject to final commercial approval and supplier confirmation. This departure is awaiting supplier
              confirmation and is kept separate from the 2027 programme. Nothing is charged on this form while online
              booking is closed.
            </p>
            <p className="mt-3 text-sm text-gray-700">
              Free cancellation until 14 days before departure is the condition requested for this sailing. We will
              confirm that in writing with the booking details.
            </p>
            {bookingEnabled ? (
              <p className="mt-4">
                <Link className="btn-primary inline-flex" href={ENQ_CHQ_Z8Q987.bookingPath}>
                  Continue to your booking request
                </Link>
              </p>
            ) : null}
            <EnquiryFormShell
              siteId={ENQUIRY_SITE_ID}
              fallbackEmail={SITE.email}
              className="mt-6 space-y-4"
              submitClassName="btn-primary"
              submitLabel="Send request"
              successTitle="Thank you — we've received your request"
              successBody="We'll reply by email with the confirmed excursion details. No payment has been taken."
            >
              <input type="hidden" name="productRef" value={ENQ_CHQ_Z8Q987.productSlug} />
              <input type="hidden" name="travelDate" value={ENQ_CHQ_Z8Q987.travelDate} />
              <input type="hidden" name="ship" value={ENQ_CHQ_Z8Q987.ship} />
              <input type="hidden" name="guests" value={ENQ_CHQ_Z8Q987.guests} />
              <input type="hidden" name="enquiry_ref" value={ENQ_CHQ_Z8Q987.enquiryRef} />
              <input type="hidden" name="cruise_date_and_ship" value={ENQ_CHQ_Z8Q987.cruiseDateAndShip} />
              <input type="hidden" name="party_size" value={ENQ_CHQ_Z8Q987.guestsLabel} />
              <div>
                <label htmlFor="name" className="block text-sm font-medium text-gray-700 mb-1">
                  Name
                </label>
                <input
                  id="name"
                  name="name"
                  type="text"
                  required
                  maxLength={100}
                  autoComplete="name"
                  className="w-full rounded-lg border border-gray-300 px-4 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="email" className="block text-sm font-medium text-gray-700 mb-1">
                  Email
                </label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  required
                  maxLength={254}
                  autoComplete="email"
                  className="w-full rounded-lg border border-gray-300 px-4 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="message" className="block text-sm font-medium text-gray-700 mb-1">
                  Message
                </label>
                <textarea
                  id="message"
                  name="message"
                  rows={5}
                  required
                  maxLength={5000}
                  defaultValue={ENQ_CHQ_Z8Q987.defaultMessage}
                  className="w-full rounded-lg border border-gray-300 px-4 py-2 text-sm"
                />
              </div>
            </EnquiryFormShell>
            <p className="mt-4 text-xs text-gray-500">Or email us directly at {SITE.email}</p>
          </div>
        </div>
      </section>
    </>
  );
}
