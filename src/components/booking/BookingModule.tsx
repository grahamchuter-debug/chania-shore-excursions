import { AGIA_TRIADA_BOOKING, APTERA_BOOKING, FALASSARNA_BOOKING } from "@/lib/booking-products";
import type { BookingProductRef } from "@/lib/booking-runtime";
import { AttributedLink } from "@/components/booking/AttributedLink";

const RETURN_NOTE =
  "We plan the return around your ship's published all-aboard time but cannot guarantee it against delays; your cruise line's all-aboard time always applies.";
const MINIMUM_NOTE =
  "Each departure needs at least 4 paying passengers. You pay when you book and your place is provisional until we confirm it; if we cancel for any reason, you get a full refund.";
const APTERA_MINIMUM_NOTE =
  "Each departure needs at least 4 paying passengers. We'll confirm whether your departure runs no later than 72 hours before your ship's arrival. If we cancel because too few passengers have booked, or for any other reason, you get a full refund. You pay when you book, and your place is provisional until we confirm it.";
const DIRECT_NOTE = "Sold only directly by Wow A Tour, here on this website.";
const SEATS_NOTE = "Small group, maximum 10 passengers. Everyone takes a seat, including infants; child seats are free when you give children's ages when booking.";

/** Key facts per product. Timings are the local partner's typical plan, never a guarantee. */
const MODULE_POINTS: Record<string, readonly string[]> = {
  [APTERA_BOOKING.productId]: [
    "Departs Souda Cruise Port on selected 2027 cruise dates. Our local partner's typical plan, about 5 hours in all: 15–20 minutes' drive to Ancient Aptera, a guided visit of about 90 minutes, 20–25 minutes on to Chania Old Town, a guided walk of about 2 hours, then about 15 minutes back to the port. Timings vary with traffic and on the day.",
    "Licensed English-speaking guide.",
    SEATS_NOTE,
    "€169 per seat, with standard adult admission to Ancient Aptera included. Under-18s, and other visitors eligible under Ministry of Culture rules, enter free. The site is closed on Tuesdays.",
    RETURN_NOTE,
    APTERA_MINIMUM_NOTE,
    DIRECT_NOTE,
  ],
  [AGIA_TRIADA_BOOKING.productId]: [
    "Runs on selected 2027 Tuesdays (when Ancient Aptera is closed) from Souda Cruise Port. This bookable small-group version is guided throughout and adds the Prophet Elias viewpoint.",
    "Our local partner's typical plan, about 5 hours in all: 15–20 minutes' drive to Agia Triada Monastery, a guided visit of 50–60 minutes, about 15 minutes to the Prophet Elias viewpoint for a 20-minute photo stop, then on to Chania Old Town for a 2½-hour guided walk of the Old Town and Venetian Harbour, and about 15 minutes back to the port. Timings vary with traffic and on the day.",
    "Licensed English-speaking guide. Monastery admission is included. Shoulders and knees must be covered inside the monastery.",
    SEATS_NOTE,
    "We check the monastery's opening around religious holidays before a date opens; dates still being checked cannot be booked.",
    RETURN_NOTE,
    MINIMUM_NOTE,
  ],
  [FALASSARNA_BOOKING.productId]: [
    "Long 2027 port calls only, from Souda Cruise Port. The day is provisionally planned at 6 to 6⅔ hours; exact timings are being confirmed with our local partner.",
    "Led by an English-speaking driver; groups of 10 also have an English-speaking guide.",
    "Honey and olive oil tasting included for everyone. Wine tasting is for adults 18+ only; under-18s pay a lower child price.",
    SEATS_NOTE,
    RETURN_NOTE,
    MINIMUM_NOTE,
  ],
};

/**
 * Below-the-fold booking panel. Rendered only when online booking is switched on for the build;
 * wrapped in data-booking-module so the ranking check can verify that everything else on a
 * protected page is unchanged.
 */
export function BookingModule({ product }: { product: BookingProductRef }) {
  const points = MODULE_POINTS[product.productId] ?? [];
  return (
    <div data-booking-module="panel" className="mt-10 card-feature" id="book-online">
      <h2 className="font-display text-xl font-bold text-gray-900">Book this excursion online</h2>
      <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-gray-700">
        {points.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      <AttributedLink
        href={product.bookingPath}
        className="btn-primary mt-5 inline-flex"
        data-analytics="check_availability_clicked"
        data-product-ref={product.productId}
      >
        Check 2027 availability
      </AttributedLink>
    </div>
  );
}

export function BookNowLink({ product }: { product: BookingProductRef }) {
  return (
    <span data-booking-module="cta">
      <AttributedLink href={product.bookingPath} className="btn-accent" data-analytics="book_tour_clicked" data-product-ref={product.productId}>
        Book now
      </AttributedLink>
    </span>
  );
}
