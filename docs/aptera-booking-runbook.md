# Aptera & Old Town booking — operations runbook

Applies to the Chania bookings Worker. Supplier identity, contact details and costs are in
`wowatour-ops` and gitignored private config, never here.

> Written for the staging (Stripe TEST) phase. For production preparation, the owner approval model and
> release, `docs/production-release-runbook.md` is authoritative: the approved price is €169 per occupied
> seat, a production Worker config exists (`wrangler.production.jsonc`, not deployed), and the 2027 dates open
> only through the owner approval and a per-date release. Figures below that differ are historical.

## Scope: Stripe test mode only

- The only deployed Worker is `chania-bookings-staging` (`PAYMENTS_MODE=test`). Its webhook refuses
  livemode events and `LIVE_PAYMENTS_CODE_ENABLED` is `false` in code. There is no production
  Worker config in this repository by design.
- The staging site is the Pages preview `aptera-booking-staging` (served `noindex`). Production
  builds have booking switched off: no booking module and no `/book/` pages.
- Staging email is recorded in a sink and redirected to a Wow A Tour address; nothing reaches
  customers or the supplier. Staging builds never post enquiries to the production enquiry service.
- Prices are **PROPOSED** (€154 per occupied seat, every age) and every 2027 date is blocked until
  a vehicle and guide are confirmed for that date and the owner approves it.

## Rules the system enforces

| Rule | Value |
| --- | --- |
| Group size | Guided small group, max 10 passengers; max 10 seats per booking; every guest (infants too) takes a seat |
| Vehicle | 1–6 → 6-seat minivan; 7–10 → 10-seat Sprinter |
| 7th seat | Only sold if the 10-seat Sprinter is `confirmed` or `guaranteed` for that date; otherwise the cap is 6 |
| 19-seat vehicle | Manual admin choice only, with the customer's consent recorded; never sold online |
| Second vehicle | Not offered (no second-vehicle inventory) |
| Minimum | 4 paying passengers (infants count); below that the booking is provisional |
| Operate decision | 72h before arrival (proposed); full refund if we cancel |
| Sale cutoff | 48h before arrival; operating departures accept late bookings until 12h before |

## Daily

1. Open the admin (`/admin`, Cloudflare Access) — **Departures** shows each date's seat cap,
   seats taken/paid, the vehicle those seats need, vehicle/guide status and open alerts — and the
   Ops "direct bookings" view.
2. For each `requested` booking (paid, awaiting supplier), follow the supplier confirmation
   workflow below.
3. Clear every `action_required` booking and resolve open alerts. Treat `critical` as same-day.

## Supplier confirmation workflow

1. Forward the request to the supplier manually (nothing is sent automatically). Ask for the
   vehicle and guide for the date.
2. When the supplier confirms in writing, **Confirm** in the admin with both:
   - the supplier's **reference**, and
   - the **vehicle** they confirmed (6-seat minivan / 10-seat Sprinter / 19-seat Sprinter).
   Confirm is refused without a reference (`SUPPLIER_REFERENCE_REQUIRED`) or a vehicle
   (`VEHICLE_REQUIRED`), and if the vehicle is smaller than the paid seats on the departure
   (`VEHICLE_TOO_SMALL`). The 19-seat vehicle also needs the customer-consent box ticked.
   Confirming sends the customer the confirmation email; this is the first email with joining
   details.
3. If the supplier cannot operate, **Decline**: Stripe refunds in full, seats are released and the
   vehicle allocation is recomputed.
4. File the supplier's written confirmation (reference + vehicle + date) in Ops.

## Decision timeline (alerts only; nothing is cancelled automatically)

| When | Alert | What to do |
| --- | --- | --- |
| Any time | `sprinter_not_confirmed` (critical) | 7+ seats are taken but the Sprinter is not confirmed. Get the Sprinter confirmed, or agree a move/refund with the affected guests |
| Any time | `vehicle_allocation_changed` | Paid seats crossed 6↔7 (or dropped to 0). Update the supplier booking yourself |
| T-7 days | `below_minimum_warning`, `projected_loss` | Fewer than 4 paying passengers, or projected gross profit below zero on the vehicle the seats need. Plan: promote, or prepare to cancel at T-72h |
| T-72h | Same checks again, then `minimum_not_met_at_cutoff` (bookings move to `action_required`) | Decide: operate anyway, or decline/refund every booking (full refund) |
| T-48h | `cutoff_reached_unconfirmed` | Enough guests but no supplier confirmation recorded |

Projected profit uses the private `SUPPLIER_COSTS_JSON` Worker secret, generated from the
gitignored `config/private/chania-tours-economics.json` with
`node scripts/chania-economics.mjs --worker-secret | npx wrangler secret put SUPPLIER_COSTS_JSON --config workers/bookings/wrangler.jsonc`.
Aptera is modelled at the proposed €169 per seat with adult admission included (children enter free).
Without that secret the loss check is skipped; every other check still runs.

## `action_required`

| Reason | Meaning | Action |
| --- | --- | --- |
| `no_seat_at_payment` | Paid after the hold was lost and the vehicle filled | Ask the supplier for space (needs a larger confirmed vehicle) or decline/refund |
| `paid_after_cutoff:<code>` | Payment completed after sale closed | Check with supplier; confirm or decline/refund |
| `departure_not_sellable:<code>` / `departure_not_in_catalogue` | Departure withdrawn after checkout started | Decline/refund unless reinstated |
| `minimum_not_met_at_cutoff` | Below minimum at the 72h decision point (or the 48h cutoff) | See the decision timeline |

Confirming from `action_required` force-allocates the seats, so check the confirmed vehicle first.

## Idempotency (safe to retry)

- **Checkout**: the idempotency key is derived from every booking field; a repeated submission
  reuses the open Stripe session instead of creating a second one or holding seats twice.
- **Webhooks**: every Stripe event id is processed once; redeliveries are no-ops.
- **Seats**: holds, payments, releases and the vehicle allocation recompute run in one D1 batch,
  so a 6→7 race can never sell a 7th seat without a confirmed Sprinter.
- **Vehicle notices**: each allocation change is claimed with a compare-and-set, so concurrent
  payments raise one notice.
- **Ops sync / email**: snapshots and the email outbox are retried by the cron and are idempotent
  on the receiving side.

## Refunds

- **Decline** in the admin is the normal path: full refund, seats released, customer emailed.
- Stripe keeps its processing fee on refunds (verified in test mode); the private economics report
  shows the cost of cancelling a below-minimum departure.
- A refund issued directly in the Stripe Dashboard is picked up by the `charge.refunded` webhook
  (full refund releases seats). Partial refunds are manual and do not release seats.
- `refund_failed` (critical): retry the decline or refund in the Dashboard, then resolve the alert.

## Three tours on one supplier pool (staging)

- Products: Ancient Aptera & Old Town (T1), Agia Triada, Prophet Elias & Old Town (T2, Tuesdays) and
  Falassarna, honey, olive oil & wine (T3, long calls only, staging-only draft page). One tour per date in
  the 2027 plan; reserve dates are never listed.
- Vehicles and guides are claimed from a shared pool per date inside the same D1 transaction as the seat
  hold (migration 0010). A departure is only sellable while it holds its vehicle (and guide where needed)
  exclusively; the losing checkout of a race gets `RESOURCES_UNAVAILABLE` and no payment is taken. T1/T2
  need a licensed guide from the first seat; T3 is driver-led and claims the English-speaking guide at 10.
- Real pools are empty until the supplier confirms vehicles and guides per date in writing
  (`shared/destinations/chania-resources.ts`). "Up to 6 vehicles and 6 guides a day" is potential, never inventory.
- Extra sale blocks: `OPENING_TO_VERIFY` (holiday opening not confirmed), `RETURN_BUFFER` (45 min off the
  ship + itinerary + 2 h must fit the call), `ITINERARY_NOT_CONFIRMED` (T3 provisional timings).
- Channel exposure (`workers/bookings/src/channels.ts`) is a gate only. Any unverified critical rule blocks a
  channel; GetYourGuide also needs the minimum secured or owner-approved cancellation terms; Viator needs
  owner-approved terms. Earlier warnings come only from verified channel deadlines. Nothing is published.

## Private economics and the cost-leak check

- Supplier rates, per-guest costs and channel commissions live only in the gitignored
  `config/private/chania-tours-economics.json` (public template: `config/chania-tours-economics.example.json`).
- `node scripts/chania-economics.mjs --out /tmp/<dir>` writes the per-departure tables outside the repo;
  `--worker-secret` prints the `SUPPLIER_COSTS_JSON` secret (pipe it straight into `wrangler secret put`).
- `node scripts/cost-leak-check.mjs out` runs in both deploy scripts. It reads the private values (so it
  fails without the private config), scans the export and every tracked file, and prints matches masked.
  False positives are handled by context: rates only as money, config values or cents near cost words;
  small per-guest amounts only as money near admission/tasting/cost words; commissions only near
  "commission" or a channel name. The single allowlisted public fact is Ancient Aptera's official
  admission price, and only within the same sentence. Unit-test fixtures use synthetic values.

## Opening a departure for sale (owner approval required)

The 16 real 2027 dates are owner-controlled (`launchControl: "owner_approval"` in
`shared/destinations/chania-departures.ts`): their static `sellable` and supplier/guide flags are ignored. A
date sells only when all of these hold, enforced on the server:

1. One combined **owner approval** in D1 covers it (commercial terms, capacity and the supplier basis
   statement; `/admin/approvals` or the prepared seed, see `docs/production-release-runbook.md` §1.1, §1.3).
2. The owner has **released that date** (`/admin/approvals`, one date at a time).
3. Bookings are enabled and payments are active (separate owner steps, runbook §8).

Owner commercial approval is not legal clearance: supplier insurance/licensing, VAT/TOMS and operating
licensing/liability are separate launch gates (`/admin/approvals/launch-gates`, runbook §13.0).

TEST departures (staging only) still use the static flags below:

1. Supplier confirms → set `supplier.vehicles.minivan6` and/or `sprinter10` and `supplier.supplierReference`.
2. Guide confirmed and verified → `supplier.guide = "confirmed"`, `guideReservationVerified = true`.
3. `sellable.approved`, `approvedBy`, `approvedAt`; price approval is global (`APTERA_COMMERCIALS.priceApproval`).

## Rollback

| Component | How |
| --- | --- |
| Booking on the site | Set `BOOKINGS_ENABLED=false` on the Worker and wait ~45 minutes for open Checkouts to finish or expire. Then rebuild with `NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=off` (the default). Faster: redeploy the previous Pages deployment from the dashboard. |
| Bookings Worker | `npx wrangler rollback <version-id> --config workers/bookings/wrangler.jsonc`; or `BOOKINGS_ENABLED=false` (checkout refuses, webhooks still process). D1 migrations are additive except 0015, which renames `owner_risk_acceptances`: Worker versions older than code `576a2ed` need the D1 bookmark taken before 0015 restored with them. |
| Ops sync | Set `OPS_SYNC_MODE=off` or `dry_run` and redeploy the Worker. |
| Stripe | Disable the webhook endpoint in the Stripe dashboard (payments already taken still need handling). |

## Real-device checklist (before any launch decision)

- [ ] iPhone (current iOS, Safari) and Android (Chrome), portrait and landscape.
- [ ] From the Aptera page: scroll to the booking panel, tap **Book now**; heading fully visible under the header.
- [ ] Departure list readable; closed dates clearly marked; seat cap shows 6 or 10 correctly.
- [ ] Guest steppers stop at the cap; total shows €154 × seats; acknowledgement boxes tappable.
- [ ] Stripe Checkout in euros only (no converted local-currency price), Apple Pay / Google Pay sheet shows Wow A Tour.
- [ ] 3DS challenge completes on the device; Back from Stripe returns to the form with a notice.
- [ ] Received page polls and shows "Payment received · Not yet confirmed".
- [ ] Acknowledgement email (sink copy) renders in Gmail, Apple Mail and Outlook; says provisional; no joining instructions.
- [ ] VoiceOver/TalkBack can complete the form; text zoom 200% has no clipped controls.
- [ ] Slow 3G: availability loading state and retry behave.

## Supplier reconfirmation list (all to verify in writing)

1. Rates for the 6-seat minivan, 10-seat Sprinter, 19-seat Sprinter and guide (owner-confirmed; written confirmation to file).
2. Per-date vehicle availability for all 16 dates: minivan, and Sprinter confirmed vs on request.
3. Guide confirmed per date (licensed guide for Aptera and the Old Town); the two reservations are unverified.
4. Supplier cancellation terms to us (notice, fees); customer cancellation terms depend on these.
5. Latest operate/cancel decision time they need (we propose 72h).
6. Child and infant seats: availability by age, in which vehicles.
7. Meeting point at Souda port, tour duration, Old Town route, return-to-ship buffer.
8. Aptera admission: guests pay on site (amount and payment method for 2027); guide entry.
9. No tasting stop or tasting cost (the model assumes none).
10. Licences and insurance for vehicles and guiding; invoice/VAT details and payment timing.
11. Late ship / cancelled call / tender port: what they charge and how fast they release the vehicle.
12. Early-departure dates (e.g. a 16:00 departure) and early-arrival dates: timing works.
13. 11–19 passengers: 19-seat vehicle with one guide, how much notice.

## Vehicle catalogue proposal (scalable)

Today the vehicles are a fixed set in `shared/world-booking/departures.ts`. For other products:

- A per-product **vehicle catalogue** (`key`, `seats`, `autoSell`, `requiresCustomerConsent`), with
  departures referencing keys and availability states, and the seat cap computed as the largest
  confirmed auto-sell vehicle, capped by the product's `MAX_AUTO_SELL_SEATS`.
- Rates in Ops as a structured `supplier_vehicle_rates` table (supplier, product, vehicle,
  guide, currency, valid from/to, source document) instead of free-text review notes; the
  Worker secret generated from it.
- Multi-vehicle departures only after an explicit decision on how parties are split and guided.

## Credentials: cleanup and rotation plan (no values here)

| Credential | Where | Plan |
| --- | --- | --- |
| Stripe **test** secret key | `chania-bookings-staging` secret; currently the key also used by another destination's staging | Owner creates a restricted test key for Chania staging (Checkout Sessions, PaymentIntents read, Refunds), sets it with `wrangler secret put STRIPE_SECRET_KEY`, then rolls the shared test key in coordination with the other site |
| Stripe test webhook signing secret | Worker secret; test-mode endpoint on the shared account | Keep while staging runs; roll in the Dashboard (test mode) if exposed; delete the endpoint when staging is retired |
| `OPERATOR_TEST_TOKEN` | Worker secret | Rotate before sharing staging access more widely; production uses `OPERATOR_TOKEN` + Cloudflare Access |
| `OPS_SYNC_SECRET` / `DIRECT_BOOKING_SECRET_CHANIA` | Worker secret / ops staging secret (same value) | Rotate together: set the new value in ops staging, then the Worker; the cron retries any snapshot rejected in between |
| `PASSENGER_DATA_ENCRYPTION_KEY`, `RESEND_API_KEY` | Worker secrets (staging) | Production gets new values; never reuse staging ones |
| `SUPPLIER_COSTS_JSON` | Worker secret | Confidential, not a credential; regenerate from the private config when rates change |
| Local scratch copies | Temporary files on the build machine | Delete after testing; never copy secrets into the repo |

Live Stripe keys and live webhook secrets are owner-only and are not handled by this project.

## Go-live checklist (owner only)

Live mode needs, at minimum: owner approval of price, terms and dates; supplier confirmations;
a production D1 database; a production Worker config (none exists here by design); live Stripe
secret + webhook secret set by the owner; the account's shortened statement descriptor (prefix)
set before any `STRIPE_STATEMENT_DESCRIPTOR_SUFFIX` is used; `RESEND_API_KEY`; Cloudflare Access
(`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) for the admin; `OPERATOR_TOKEN`; `EMAIL_DELIVERY` switched
from `sink`; `LIVE_PAYMENTS_CODE_ENABLED` flipped in a reviewed commit; and a production site
build with `NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live`.
