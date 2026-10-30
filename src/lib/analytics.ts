export const AnalyticsEvents = {
  enquiry_cta_click: "enquiry_cta_click",
  enquiry_submitted: "enquiry_submitted",
  /** Placeholder for a future booking button; nothing on the site emits it yet. */
  booking_cta_click: "booking_cta_click",
  /** Direct-booking funnel (only emitted when online booking is switched on for the build). */
  book_tour_clicked: "book_tour_clicked",
  check_availability_clicked: "check_availability_clicked",
  checkout_started: "checkout_started",
  /** Stripe reports the Checkout Session paid (browser return page). */
  payment_succeeded: "payment_succeeded",
  /** The booking was recorded after verified payment (request received; supplier confirmation follows by email). */
  booking_confirmed: "booking_confirmed",
} as const;

export type AnalyticsEvent = (typeof AnalyticsEvents)[keyof typeof AnalyticsEvents];

/** Only non-personal context: the excursion slug, the page path, and booking-funnel facts with no customer data. */
export interface AnalyticsProps {
  productRef?: string;
  path?: string;
  departureId?: string;
  seats?: number;
  status?: string;
}

export const ANALYTICS_DOM_EVENT = "wowatour:analytics";

/** Cloudflare Web Analytics site token; the beacon is only rendered when this is set at build time. */
export const CF_WEB_ANALYTICS_TOKEN = process.env.NEXT_PUBLIC_CF_WEB_ANALYTICS_TOKEN ?? "";

/**
 * Records a custom event. Cloudflare Web Analytics has no custom events, so this only dispatches a
 * `wowatour:analytics` DOM event for a future first-party collector; it sends nothing over the network.
 */
export function trackEvent(event: AnalyticsEvent, props: AnalyticsProps = {}): void {
  if (typeof window === "undefined") return;
  const detail: AnalyticsProps & { event: AnalyticsEvent } = { event };
  if (props.productRef) detail.productRef = props.productRef;
  if (props.path) detail.path = props.path;
  if (props.departureId) detail.departureId = props.departureId;
  if (typeof props.seats === "number") detail.seats = props.seats;
  if (props.status) detail.status = props.status;
  window.dispatchEvent(new CustomEvent(ANALYTICS_DOM_EVENT, { detail }));
}

/** Booking-funnel events attached to links with `data-analytics="<event>"`. */
const LINK_FUNNEL_EVENTS = new Set<AnalyticsEvent>([AnalyticsEvents.book_tour_clicked, AnalyticsEvents.check_availability_clicked]);

export function funnelEventForLink(marker: string | null): AnalyticsEvent | null {
  return marker && LINK_FUNNEL_EVENTS.has(marker as AnalyticsEvent) ? (marker as AnalyticsEvent) : null;
}

/** The event (and excursion) for a click on a link to `href`, or null when the link isn't tracked. */
export function eventForLink(href: string, origin: string, bookingCta = false): { event: AnalyticsEvent; productRef?: string } | null {
  if (bookingCta) return { event: AnalyticsEvents.booking_cta_click };
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || url.pathname.replace(/\/$/, "") !== "/enquire") return null;
  const productRef = url.searchParams.get("tour") ?? undefined;
  return productRef ? { event: AnalyticsEvents.enquiry_cta_click, productRef } : { event: AnalyticsEvents.enquiry_cta_click };
}
