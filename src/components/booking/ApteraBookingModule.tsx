import { APTERA_BOOKING } from "@/lib/booking-runtime";
import { AttributedLink } from "@/components/booking/AttributedLink";

/**
 * Below-the-fold booking panel for the protected Ancient Aptera page. Rendered only when online
 * booking is switched on for the build; wrapped in data-booking-module so the ranking check can
 * verify that everything else on the page is unchanged.
 */
export function ApteraBookingModule() {
  return (
    <div data-booking-module="panel" className="mt-10 card-feature" id="book-online">
      <h2 className="font-display text-xl font-bold text-gray-900">Book this excursion online</h2>
      <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-gray-700">
        <li>Departs Souda Cruise Port on selected 2027 cruise dates; about 5 hours.</li>
        <li>Guided small group, maximum 10 passengers. Everyone takes a seat, including infants.</li>
        <li>Child seats are free when you give children&apos;s ages when booking.</li>
        <li>Ancient Aptera admission is not included: you pay at the site (currently €10, reduced €5; 2027 prices not yet published). The site is closed on Tuesdays.</li>
        <li>We plan the return around your ship&apos;s published all-aboard time but cannot guarantee it against delays; your cruise line&apos;s all-aboard time always applies.</li>
        <li>Each departure needs at least 4 paying passengers. You pay when you book and your place is provisional until we confirm it; if we cancel for any reason, you get a full refund.</li>
      </ul>
      <AttributedLink
        href={APTERA_BOOKING.bookingPath}
        className="btn-primary mt-5 inline-flex"
        data-analytics="check_availability_clicked"
        data-product-ref={APTERA_BOOKING.productId}
      >
        Check 2027 availability
      </AttributedLink>
    </div>
  );
}

export function ApteraBookNowLink() {
  return (
    <span data-booking-module="cta">
      <AttributedLink
        href={APTERA_BOOKING.bookingPath}
        className="btn-accent"
        data-analytics="book_tour_clicked"
        data-product-ref={APTERA_BOOKING.productId}
      >
        Book now
      </AttributedLink>
    </span>
  );
}
