# Ancient Aptera & Chania Old Town — direct booking architecture

Status: **staging only**. Nothing in this document is live. Prices are PROPOSED and unapproved,
no 2027 departure is sellable, and production builds ship with booking switched off.

## Decision

Reuse the World 2.0 booking stack already running for Cadiz, adapted for **scheduled departures
with shared seat inventory**:

| Layer | Choice | Why |
| --- | --- | --- |
| Marketing page | Existing static page `/shore-excursions/ancient-aptera-excursion/` | Ranks today. Protected title, H1, meta, intro, FAQ and FAQPage JSON-LD stay byte-identical; the booking module is added below the fold and only in booking-enabled builds. |
| Transactional pages | `/book/ancient-aptera-chania-old-town/` and `/received/` | `noindex,nofollow`, excluded from the sitemap, no Product/Offer schema. |
| Booking API | Cloudflare Worker `workers/bookings` + D1 | Same pattern as Cadiz; per-site Worker so a Chania fault cannot affect other destinations. |
| Payments | Stripe Checkout (hosted) | PCI scope stays with Stripe; 3DS handled by Stripe. Test mode only until approved. |
| Ops | Signed snapshots to `wowatour-ops` through the direct-sources contract `wowatour.direct-booking.v1` | No new integration surface in Ops. |

Rejected: an embedded third-party booking widget (no control over seat holds or the vehicle
rules, adds third-party JS to a ranking page) and per-site payment links (no inventory).

## Product rules (enforced on the server)

- Departs Souda Cruise Port; about 5 hours; guide subject to supplier confirmation.
- Guided small group, **maximum 10 passengers**. Every guest uses a seat, infants included. Max 10
  seats per booking. Proposed price €154 per occupied seat, every age (not approved).
- Vehicles: 1–6 seats → 6-seat minivan; 7–10 → 10-seat Sprinter. The 7th seat is only sold when the
  Sprinter is confirmed or guaranteed for that date (otherwise the cap is 6). Never more than 10
  online; the 19-seat vehicle is a manual admin choice with the customer's consent. No second
  vehicle inventory.
- Minimum 4 paying passengers (infants count). Below that the booking stays provisional; we decide
  72h before arrival (proposed) and refund in full if we cancel.
- Children 2–11 and infants under 2 need ages (child seats are arranged from ages).
- Aptera is closed on Tuesdays (official Ministry of Culture listing); Tuesday departures are refused.
- Sale closes 48h before the ship's arrival; once a departure is operating, extra bookings are
  accepted until 12h before.
- Admission is excluded from the price and the customer must acknowledge it.

## Departure model

`shared/destinations/chania-departures.ts` holds one row per ship call:

Each departure records per-vehicle availability (`minivan6`: unconfirmed/confirmed;
`sprinter10`: unconfirmed/confirmed/guaranteed; `sprinter19`: manual_only), the guide status
(unconfirmed/reserved/confirmed plus a verified flag) and the supplier reference.

Public payment requires **all** of: a confirmed vehicle, a confirmed and verified guide, price
approved (`APTERA_COMMERCIALS`), departure approved for sale, and not past the cutoff. Seat cap
(`departureCapacity`) is 10 with a confirmed/guaranteed Sprinter, 6 with only a minivan, else 0.

All 16 departures for 2027 have **no vehicle confirmed** and an unverified guide reservation, so
availability returns `not_open / VEHICLE_NOT_CONFIRMED` for every date. TEST departures exist
only for staging and are ignored unless `PAYMENTS_MODE=test` and
`STAGING_TEST_DEPARTURES=enabled`.

## Checkout and inventory

1. Browser fetches `GET /api/bookings/availability` (no prices are bundled in the site JS).
2. `POST /api/bookings/checkout` validates product, departure, sale block, guests, children's
   ages, acknowledgements and the displayed total, then:
   - derives an idempotency key from every field; a repeat submission reuses the open session;
   - retires any previous unpaid checkout for the same browser booking session;
   - inserts the booking, then takes seats with one atomic D1 statement
     (`INSERT … SELECT … WHERE capacity - taken >= seats`) batched in the same transaction as the
     `departure_allocations` recompute (occupied/paid seats → vehicle). If it fails, the booking
     is retired and the customer sees "Only N seats left";
   - creates a Stripe Checkout Session (`expires_at` = 31 min). The hold lives for the session
     plus 10 minutes. Any Stripe error releases the hold.
3. Webhook (`/api/stripe/webhook`): signature-verified, livemode events refused on a test
   Worker, events for other Wow A Tour sites ignored by `metadata.destination`, every event id
   processed once.
   - `checkout.session.completed` → hold converted to paid → booking `requested`
     (paid, awaiting supplier). One payment always maps to one booking.
   - Paid but no seat (hold lost, past cutoff, departure withdrawn) → `action_required`,
     critical ops alert, refund path via the operator decline action. Never silently dropped.
   - `checkout.session.expired` / `async_payment_failed` → hold released, booking cancelled.
   - `charge.refunded` → seats released on full refund; refund failure → alert.
4. Cron every 5 min: sweep abandoned holds, check the paid minimum at the 72h decision point and
   the 48h cutoff (below minimum → `action_required` + alert, no automatic refund), raise
   alert-only early warnings at T-7d and T-72h (below minimum, projected loss from the private
   `SUPPLIER_COSTS_JSON` secret, 7+ seats without a confirmed Sprinter), report vehicle
   allocation changes once each (compare-and-set), retry the email outbox, push Ops snapshots.
   Nothing is ever cancelled or sent to the supplier automatically.

The receipt page polls the session endpoint and always says **"Payment received · Not yet
confirmed"** until the operator records a supplier confirmation (supplier reference **and**
vehicle). Our acknowledgement email is the payment record (date, amount, payment reference);
we do not promise a Stripe receipt. It contains no joining instructions before confirmation.

## Lifecycle

| Brief | Stored status |
| --- | --- |
| payment_pending | `payment_pending` |
| requested / supplier confirmation pending | `requested` (paid, awaiting supplier) |
| confirmed | `confirmed` (requires supplier reference and vehicle) |
| supplier declined | `supplier_declined` + `refunded` |
| cancelled | `cancelled` |
| action required | `action_required` (sent to Ops as `requested` with an ACTION REQUIRED note) |

## Email

Outbox table with retries. Outside live mode every recipient not on `EMAIL_RECIPIENT_ALLOWLIST`
is redirected to `EMAIL_TEST_REDIRECT` (Wow A Tour address) and `EMAIL_DELIVERY=sink` records
the message without sending. No supplier email is automated.

## Analytics

`book_tour_clicked`, `check_availability_clicked`, `checkout_started`, `payment_succeeded`,
`booking_confirmed` — no PII. UTM and click ids are sanitised and carried into Stripe metadata
and the return URL.

## Build and deploy guards

- `NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME` defaults to `off`. A `test` build requires
  `ALLOW_NON_PRODUCTION_BOOKING_BUILD=1`; a `live` build refuses staging/test/localhost APIs.
- With the runtime `off`, `npm run build` prunes the exported `/book/` pages
  (`scripts/prune-booking-routes.mjs`), so production output keeps the live route set exactly.
- `scripts/safe-deploy.sh` refuses test runtimes. `predeploy-checks.mjs` fails production output
  that contains the booking module, TEST departures or the staging API.
- `ranking-check.mjs --allow-booking-module` is staging-only; snapshots refuse it.
- `scripts/staging-deploy.sh` deploys only to the `aptera-booking-staging` Pages preview branch
  (served with `X-Robots-Tag: noindex`).
- `workers/bookings/src/live-gate.ts`: `LIVE_PAYMENTS_CODE_ENABLED = false`.
- Enquiry endpoint is fixed at build time: staging builds (`NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=test`)
  default to `disabled` (the form sends nothing); `staging-deploy.sh` refuses the production
  enquiry service; `predeploy-checks.mjs --target=staging` fails if the production endpoint is in
  client JS, and production checks fail if it is missing. `safe-deploy.sh` refuses an overridden
  `NEXT_PUBLIC_ENQUIRY_ENDPOINT`.
- Stripe Checkout: `adaptive_pricing.enabled=false` per session (EUR only) unless
  `STRIPE_ADAPTIVE_PRICING=account_default`; optional `STRIPE_STATEMENT_DESCRIPTOR_SUFFIX`.

## Configuration not in this repository

Supplier identity, supplier costs and the economics model live in `wowatour-ops` (private) and
`config/private/` (gitignored). Secrets are Worker secrets only.

## Going live (requires owner approval)

See `docs/aptera-booking-runbook.md`.
