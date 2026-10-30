# Aptera & Old Town booking — operations runbook

Applies to the Chania bookings Worker. Supplier contact details and costs are in `wowatour-ops`,
not here.

## Daily

1. Open the admin / operator review page and the Ops "direct bookings" view.
2. For each `requested` booking (paid, awaiting supplier):
   - forward the request to the supplier manually (no automated supplier email);
   - when the supplier confirms, **Confirm** with the supplier's reference — this emails the
     customer that the tour is confirmed;
   - if the supplier cannot operate, **Decline** — Stripe refunds in full and the seats are
     released.
3. Clear every `action_required` booking (see below) and resolve open alerts.

## 48 hours before the ship arrives (sale cutoff)

The cron raises:

- `minimum_not_met_at_cutoff` (critical): paid seats are below the minimum and nothing is
  confirmed. Bookings move to `action_required`. Decide: operate anyway, offer a move, or
  decline/refund. Nothing is refunded automatically.
- `cutoff_reached_unconfirmed` (warning): enough guests but no supplier confirmation recorded.

After a departure is operating, extra bookings are accepted until 12 hours before arrival.

## `action_required`

Reasons and what to do:

| Reason | Meaning | Action |
| --- | --- | --- |
| `no_seat_at_payment` | Paid after the hold was lost and the van filled | Ask the supplier for space (a second vehicle needs config + approval) or decline/refund |
| `paid_after_cutoff:<code>` | Payment completed after sale closed | Check with supplier; confirm or decline/refund |
| `departure_not_sellable:<code>` / `departure_not_in_catalogue` | Departure withdrawn after checkout started | Decline/refund unless reinstated |
| `minimum_not_met_at_cutoff` | Below minimum at 48h | See above |

Confirming from `action_required` force-allocates the seats, so check real capacity first.

## Opening a departure for sale (owner approval required)

1. Supplier confirms a vehicle in writing for the date → set `supplier.status` to
   `vehicle_confirmed`, `vehiclesConfirmed`, and `supplierReference` in
   `shared/destinations/chania-departures.ts`.
2. Owner approves the date → set `sellable.approved`, `approvedBy`, `approvedAt`.
3. Price approval is global: `APTERA_COMMERCIALS.priceApproval` in `chania-products.ts`.
4. Redeploy the bookings Worker; rebuild the site only if copy changed.

A second vehicle means a separate seat pool decision: do not raise capacity above 6 without
confirming both vehicles and agreeing how parties are split.

## Alerts

`unmatched_payment`, `webhook_error`, `refund_failed`, `email_delivery_failed`,
`no_seat_at_payment` and minimum-number alerts are written to `ops_alerts` and emailed to
`OPS_ALERT_EMAIL`. Treat any `critical` alert as same-day.

## Rollback

| Component | How |
| --- | --- |
| Booking on the site | First set `BOOKINGS_ENABLED=false` on the Worker and wait ~45 minutes for open Stripe Checkouts to finish or expire (their return page is `/book/…/received/`). Then rebuild with `NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=off` (the default): the Aptera page returns to its enquiry-only form and the `/book/` pages are not exported. Faster alternative: redeploy the previous Pages deployment from the dashboard. |
| Bookings Worker | `npx wrangler rollback <version-id>` in `workers/bookings`; or set `BOOKINGS_ENABLED=false` (checkout refuses, webhooks still process). |
| Ops sync | Set `OPS_SYNC_MODE=off` or `dry_run` and redeploy the Worker. |
| Stripe | Disable the webhook endpoint in the Stripe dashboard (payments already taken still need handling). |

## Go-live checklist (owner only)

Live mode needs, at minimum: production D1 database, a production Worker config (none exists in
this repo by design), live Stripe secret + webhook secret set by the owner, `RESEND_API_KEY`,
Cloudflare Access (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) for the admin, `OPERATOR_TOKEN`,
`EMAIL_DELIVERY` switched from `sink`, `LIVE_PAYMENTS_CODE_ENABLED` flipped in a reviewed commit,
and a production site build with `NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live`.
