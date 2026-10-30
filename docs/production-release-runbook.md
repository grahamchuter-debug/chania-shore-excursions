# Ancient Aptera booking: production preparation and release runbook

Prepared 2026-10-30. **Release is not authorised.** Nothing in this document has been run against
production; every production step below is for the owner to run on an approved release day. This
repository is public: secrets appear here by name only, and supplier names and costs never appear.

## 1. Current state

| Area | State |
|---|---|
| Owner-approved (2026-10-30) | €169 per occupied seat incl. standard Ancient Aptera admission; minimum 4 paying, maximum 10 incl. children and infants; 4–6 seats on the 6-seat minivan, 7–10 on the 10-seat Sprinter; 7-day profitability alert; 72-hour run/cancel decision (internally subject to final supplier agreement); full refund if we cancel for too few participants; direct bookings only (Viator and GetYourGuide hard-disabled in `workers/bookings/src/channels.ts`) |
| Still gated | 48-hour customer cancellation terms (`APTERA_CANCELLATION_TERMS`), per-date sale approval (`sellable.approved`), written guide coverage for all 16 dates (`APTERA_GUIDE_COVERAGE` → `APTERA_GUIDE_RELEASE_GATE`), live payments (`LIVE_PAYMENTS_CODE_ENABLED = false`) |
| Production site | Pages production deployment unchanged. The next production build differs from it only by the approved Aptera FAQ answer (visible FAQ and FAQPage JSON-LD) and the five corrected 2027 schedule rows (`docs/schedule-corrections.md`), plus one 1.2 KB client chunk on the excursion template (booking-runtime flag and attribution link helper; renders nothing while booking is off). See section 10 |

Sale order for each real date: guide written coverage for that date → release gate (all 16 covered)
→ per-date sale approval → price approval (done). Until all of these pass, checkout returns 409.

## 2. Production Worker (prepared, not deployed)

Config: `workers/bookings/wrangler.production.jsonc` (separate from the staging `wrangler.jsonc`).

- Worker `chania-bookings`, Custom Domain `bookings.chaniashoreexcursions.com` (the zone is on
  Cloudflare; the Custom Domain creates its DNS record and certificate at first deploy).
- `workers_dev` and preview URLs off; cron `*/5 * * * *` (outbox, holds, alerts, decision points).
- D1 binding `DB` → `chania-bookings`, id placeholder `00000000-…` (deploy fails until replaced).
- Vars start safe: `PAYMENTS_MODE=off`, `BOOKINGS_ENABLED=false`, TEST departures and unapproved
  prices disabled, `EMAIL_DELIVERY=sink`, `OPS_SYNC_MODE=off`, `STRIPE_ADAPTIVE_PRICING=off`.
- CORS: `https://chaniashoreexcursions.com,https://www.chaniashoreexcursions.com` only.
- No OPS service binding yet: production `wowatour-ops` does not exist, and binding to a missing
  Worker fails the deploy.
- Access: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` are placeholders, so `/admin` fails closed until set.

Dry run (bundles and lists bindings; uploads nothing):

```bash
cd workers/bookings
npx wrangler deploy --dry-run -c wrangler.production.jsonc --outdir /tmp/chania-prod-dryrun
```

Secrets (owner runs each; values are pasted at the prompt, never on the command line):

| Secret | Purpose |
|---|---|
| `STRIPE_SECRET_KEY` | Restricted live key `rk_live_…` (see 4.2) |
| `STRIPE_WEBHOOK_SECRET` | `whsec_…` of the live endpoint (see 4.1) |
| `LIVE_PAYMENTS_UNLOCK` | Unlock phrase checked by `src/live-gate.ts` |
| `OPERATOR_TOKEN` | Not used in live mode (the operator API refuses live); set a random value anyway. Never set `OPERATOR_TEST_TOKEN` (staging only) on production |
| `PASSENGER_DATA_ENCRYPTION_KEY` | base64 32-byte key: `openssl rand -base64 32` |
| `SUPPLIER_COSTS_JSON` | From `node scripts/chania-economics.mjs --worker-secret` via a 0600 temp file |
| `OPS_SYNC_SECRET` | Only when ops production exists |
| `RESEND_API_KEY` | Only if Resend is chosen (see 5) |

```bash
npx wrangler secret put STRIPE_SECRET_KEY -c wrangler.production.jsonc
```

## 3. D1 plan

```bash
cd workers/bookings
npx wrangler d1 create chania-bookings                      # NOT RUN; copy the id into wrangler.production.jsonc
npx wrangler d1 migrations list chania-bookings --remote -c wrangler.production.jsonc
npx wrangler d1 migrations apply chania-bookings --remote -c wrangler.production.jsonc   # 0001–0011
```

Migrations: 0001_init, 0002_email_outbox, 0003_operator_actions, 0004_encrypted_passengers,
0005_operator_audit_actor, 0006_ops_sync_state, 0007_departure_inventory, 0008_ops_alerts,
0009_departure_allocations, 0010_resource_claims, 0011_pool_max_vehicles.

Verification (expect 11 applied migrations and empty tables):

```bash
npx wrangler d1 execute chania-bookings --remote -c wrangler.production.jsonc --command \
  "SELECT name FROM d1_migrations ORDER BY id"
npx wrangler d1 execute chania-bookings --remote -c wrangler.production.jsonc --command \
  "SELECT (SELECT COUNT(*) FROM bookings) b, (SELECT COUNT(*) FROM seat_holds) h, (SELECT COUNT(*) FROM email_outbox) o, (SELECT COUNT(*) FROM ops_alerts) a"
```

Time Travel: before every migration or release step, record the bookmark:

```bash
npx wrangler d1 time-travel info chania-bookings -c wrangler.production.jsonc
# rollback: npx wrangler d1 time-travel restore chania-bookings --bookmark=<bookmark> -c wrangler.production.jsonc
```

Restoring rewinds all writes after the bookmark (including real bookings), so after go-live prefer a
forward fix; reconcile any rolled-back bookings against Stripe. Export for an off-platform copy:
`npx wrangler d1 export chania-bookings --remote --output chania-bookings-<date>.sql` (contains PII:
store encrypted, never in a repository).

## 4. Stripe (live mode, owner only)

### 4.1 Webhook endpoint

- URL: `https://bookings.chaniashoreexcursions.com/api/stripe/webhook`
- Events (exactly these): `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  `checkout.session.async_payment_failed`, `checkout.session.expired`, `payment_intent.payment_failed`,
  `charge.refunded`, `refund.updated`
- API version: `2026-08-26.dahlia` (pinned by stripe-node 22.6.2 used by the Worker)
- Owner steps: Dashboard (live) → Developers → Webhooks → Add endpoint with the values above →
  reveal the signing secret → `npx wrangler secret put STRIPE_WEBHOOK_SECRET -c wrangler.production.jsonc`.
  The Stripe account is shared by several sites: the Worker ignores sessions without this site's
  metadata, so other sites' events are acknowledged and dropped.
- Idempotency: signatures are verified with `constructEventAsync`; each event id is recorded and
  duplicates return 200 without reprocessing; checkout is idempotent per booking session; a live
  event reaching a non-live Worker is refused (400) and logged.

### 4.2 Restricted key

Create a restricted live key with only: Checkout Sessions **write**, Refunds **write**. (The Worker
creates, retrieves and expires Checkout Sessions and creates refunds; nothing else.) Rehearse first
with a restricted TEST key (`rk_test_…`) on staging; the Worker accepts `rk_` keys in their own mode.

### 4.3 Statement descriptor

Stripe rules (docs.stripe.com/get-started/account/statement-descriptors): complete descriptor 5–22
Latin characters, at least one letter, none of `< > \ ' " *`; the shortened descriptor (prefix) is
2–10 characters; card statements show `PREFIX* SUFFIX` (≤ 22 incl. `* `). Without a prefix, Stripe
uses the static descriptor truncated to 10 characters.

Recommendation: prefix `WOWATOUR` (8) + suffix `CHANIA` (6) → `WOWATOUR* CHANIA` (16). The prefix
and the static descriptor are **account-wide**: changing them changes every Wow A Tour site's card
statements, so it is an owner decision. Rollout: set the prefix in the live Dashboard → confirm the
smoke-test charge shows `WOWATOUR* CHANIA` (`calculated_statement_descriptor`) → only then set
`STRIPE_STATEMENT_DESCRIPTOR_SUFFIX=CHANIA` and `STATEMENT_DESCRIPTOR_DISPLAY=WOWATOUR* CHANIA` in
`wrangler.production.jsonc` so emails may mention it.

## 5. Email

Recommendation: **Cloudflare Email Sending on `chaniashoreexcursions.com`** (`bookings@`), because the
customer booked on that brand, the domain is already enabled for Email Sending (DKIM selector
`cf-bounce`, return path `cf-bounce.chaniashoreexcursions.com`, records published), apex DMARC is
`p=reject` with SPF and DKIM aligned, and the Workers binding needs no API key. Resend on
`notifications.wowatour.com` is verified in DNS too (DKIM, SPF on `send.`), but the parent
`wowatour.com` DMARC is `p=none` and the brand differs from the site.

Before release (code change, staging first): add a `send_email` binding and an
`EMAIL_DELIVERY=cloudflare` path next to Resend in `src/email.ts`; templates stay as they are
(`shared/world-booking/communications.ts`: acknowledgement, confirmation, decline/refund, ops alert).

Test plan: staging sends to `info@wowatour.com` only (allowlist) → check SPF/DKIM/DMARC pass in the
received headers (Gmail "Show original") → one message to Outlook/iCloud test inboxes owned by Wow A
Tour → production smoke booking receives acknowledgement, confirmation and refund emails.

## 6. Admin and operator access

- Cloudflare Access self-hosted application on `bookings.chaniashoreexcursions.com/admin*`; policy:
  Allow, emails in the Wow A Tour admin list, one-time PIN or Google login, session 8h; put its team
  domain and AUD into the vars. `ADMIN_ALLOWED_EMAILS` is a second allowlist inside the Worker.
- Operator API (`X-Chania-Operator-Token`) is refused when `PAYMENTS_MODE=live`; in live, confirm and
  decline through `/admin` (Access) or the signed operator review links. Rotate `OPERATOR_TOKEN` to a
  discarded random value after any staging use.
- Roles: owner (Stripe live Dashboard, secrets, deploys); operators (Access admin only); supplier
  (no system access; manual requests).
- Audit: operator actions are stored with the Access identity (`operator_actions`, migration 0005).

## 7. Ops production apply order (only after ops production exists)

1. Deploy ops production from an approved branch (see the ops integration branch report).
2. `npm run db:configure-direct-source -- chania` (dry run) then `-- chania --apply` with the
   committed `config/direct-sources/chania.json`.
3. The gitignored private overlay is merged automatically when present on the machine running it.
4. `wrangler secret put DIRECT_BOOKING_SECRET_CHANIA` on ops production, then the same value as
   `OPS_SYNC_SECRET` on the Chania Worker; add the OPS binding and set `OPS_SYNC_MODE=dry_run`, then `live`.

## 8. Release day (owner, in order)

1. Confirm the gates in section 1 are cleared and recorded in code (guide coverage, per-date
   approval, cancellation terms if they will be shown).
2. Merge the feature branch to `main` and push (owner approval).
3. Pages: `bash scripts/safe-deploy.sh` (check), note the current production deployment for
   rollback (on 2026-10-30 it was `cd7e88ee`, commit `ef52840`; re-check on the day), then `--deploy`.
4. D1: create, migrate, verify, record the bookmark (section 3).
5. Worker: replace placeholders, set secrets, `npx wrangler deploy -c wrangler.production.jsonc`
   (payments still off), check `/health`, record the version id (first deploy: roll back by setting
   `BOOKINGS_ENABLED=false` or removing the Custom Domain). Add the checkout rate-limiting rule
   (section 9, abuse protection) on the `chaniashoreexcursions.com` zone.
6. Stripe: restricted key, webhook endpoint, descriptor (section 4). Send a test event from the
   Dashboard: expect 200; a wrong signing secret must give 400. Email: deliver one ops alert to
   `info@wowatour.com` through the chosen provider and check SPF/DKIM/DMARC pass (section 5); until
   then alerts reach only Worker logs and `/admin`.
7. Live switch (code + env): `LIVE_PAYMENTS_CODE_ENABLED = true`, `PAYMENTS_MODE=live`,
   `BOOKINGS_ENABLED=true`, `EMAIL_DELIVERY=cloudflare`, `EMAIL_SENDING_ENABLED=true`, unlock secret.
8. Site build with `NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live` and
   `NEXT_PUBLIC_BOOKINGS_API_URL=https://bookings.chaniashoreexcursions.com` (needs the production
   live-booking check mode; not built yet: today `predeploy-checks.mjs` and `ranking-check.mjs` fail any
   production build that carries booking UI, by design; section 11).
9. Smoke test: one 1-seat live booking by the owner on a real date → acknowledgement email → admin
   shows it → decline it in admin → full refund in Stripe → refund email → seats released.
10. Watch for 48 hours: Worker logs (`ops_alert`), `/admin` alerts, Stripe webhook delivery
    failures, email bounces.

Rollback: Pages → Dashboard → Workers & Pages → chania-shore-excursions → Deployments → the noted
production deployment → "Rollback to this deployment" (Wrangler has no Pages rollback command), or
redeploy the previous commit with `safe-deploy.sh --deploy`; Worker → `npx wrangler rollback <version> -c wrangler.production.jsonc`
or set `BOOKINGS_ENABLED=false`; Stripe → disable the endpoint; D1 → bookmark restore (section 3).

## 9. Production readiness (assessed 2026-10-30)

GREEN = ready and verified; AMBER = prepared, owner step or decision outstanding; RED = must be fixed
before taking live payments.

| Item | Status | Evidence and what remains |
|---|---|---|
| Secrets inventory | GREEN | Production names: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `LIVE_PAYMENTS_UNLOCK`, `OPERATOR_TOKEN`, `PASSENGER_DATA_ENCRYPTION_KEY`, `SUPPLIER_COSTS_JSON`; later `OPS_SYNC_SECRET`; `RESEND_API_KEY` only if Resend. Staging has `OPERATOR_TEST_TOKEN`, `OPS_SYNC_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SUPPLIER_COSTS_JSON` (no passenger key: the Aptera flow stores no passenger documents) |
| Restricted Stripe key | AMBER | Worker accepts `rk_test_`/`rk_live_` in their own mode (unit tested). Key not created; rehearse with `rk_test_` on staging first (section 4.2) |
| Webhook signature verification | GREEN | `constructEventAsync`; event ids deduplicated; live event on a non-live Worker refused. Staging: no signature → 400, bad signature → 400 |
| CORS apex + www only | GREEN | `wrangler.production.jsonc` allows exactly the two origins; staging check: an unknown origin is not reflected. Minor: no `Vary: Origin` and an unneeded `access-control-allow-private-network` header (low risk; responses are `no-store`) |
| Abuse protection | AMBER | In code: 413 on oversized bodies, 1–10 seats per booking, idempotent sessions, seat holds expire with the Stripe session + 10 min, real dates refused (409) until every gate passes. No per-IP rate limit, so seat holds could be exhausted by repeated checkouts. Before live: zone `chaniashoreexcursions.com` → Security → WAF → Rate limiting rules → `(http.host eq "bookings.chaniashoreexcursions.com" and http.request.method eq "POST" and http.request.uri.path eq "/api/bookings/checkout")`, about 5 requests per IP per minute (or the plan's shortest period), action Block. Zone-scoped: no other site is affected |
| PII encryption and retention | AMBER | Passenger documents are not collected for Aptera; customer name, email and phone are stored in D1 (encrypted at rest by Cloudflare) and in `email_outbox.payload_json`. `redactBookingPassengers` exists but no scheduled retention job. Owner to set a retention period (for example 90 days after the cruise date) and run it monthly until a cron job is added: `UPDATE bookings SET customer_phone='' WHERE cruise_date < date('now','-90 days')` and `UPDATE email_outbox SET payload_json='{}' WHERE status='sent' AND created_at < datetime('now','-90 days')` (rehearse on staging first) |
| D1 Time Travel / backup | AMBER | Time Travel is automatic once the database exists; bookmark and export commands in section 3. Production database not created |
| Rollback: Pages | GREEN | Live production `cd7e88ee` (commit `ef52840`) recorded; Dashboard rollback or redeploy via `safe-deploy.sh` |
| Rollback: Worker | GREEN | First deploy: `BOOKINGS_ENABLED=false` or remove the Custom Domain; afterwards `wrangler rollback <version>`. Staging rehearsal point: `4f870786` |
| Rollback: D1 | AMBER | Bookmark restore rewinds real bookings too; prefer a forward fix after go-live and reconcile with Stripe |
| Rollback: ops | GREEN (n/a) | Chania runs with `OPS_SYNC_MODE=off` and no OPS binding; nothing to roll back in ops production |
| Alert routing | RED | Pipeline verified on staging (cron → `ops_alerts` → `email_outbox` → delivery; warning alerts delivered to the log sink on 2026-10-30, cron healthy on the current staging version). Production starts with `EMAIL_DELIVERY=sink`, and the Cloudflare Email Sending path is not built, so alerts would reach only Worker logs and `/admin`. Fix: build the `cloudflare` delivery path (staging first) or choose Resend, then deliver one real alert to `info@wowatour.com` |
| Monitoring | AMBER | Workers observability on in the production config; owner to add a Cloudflare notification for Worker error rate and Stripe webhook failure emails to `info@wowatour.com` |
| PII-free logging | GREEN | Email sink log masks addresses (`i***@wowatour.com`); alerts, cron and ops-sync lines carry booking references only (checked on the live staging tail). Stripe error strings are truncated and contain no card data |

## 10. Verification record (2026-10-30, about 22:00 UTC)

- Branch `feature/aptera-old-town-booking`: unit and Worker tests 242/242, typecheck clean, lint 0 errors
  (6 pre-existing warnings).
- Staging: Worker `chania-bookings-staging` version `597eea04` (deployed from `f2f33da`; rollback
  `4f870786`); Pages preview `15e671ff` (from `4dc07fa`; rollback `70f88c05`); later commits are
  Worker-only (already in `597eea04`) or docs, so no redeploy was needed. D1 migrations 0001–0011.
- Staging API: availability shows €169 approved and all 16 real dates blocked (`GUIDE_NOT_CONFIRMED`);
  checkout on 2027-07-09 → 409; webhook without or with a bad signature → 400; operator API without a
  valid token → 403; `/admin` fails closed (503, Access not configured on staging); 200 KB body → 413;
  preview serves `X-Robots-Tag: noindex`.
- Playwright on the staging preview, Chromium and WebKit at desktop, 390×844 and 412×915: 50 passed,
  16 skipped by design (card and cancel scenarios run once per browser), 0 failed.
- Production check (`safe-deploy.sh`, check only, against an export of `ef52840`): seo-qa 21 passed;
  predeploy 52 passed; ranking check 29 protected pages unchanged with the one approved change applied
  exactly; cost-leak check passed (855 files). Differences from the live site:
  - `/shore-excursions/ancient-aptera-excursion/`: the approved FAQ answer (visible and FAQPage JSON-LD).
  - Schedule rows (`docs/schedule-corrections.md`) on `/ship-schedules/chania/`, `/2027/`, `june-2027/`,
    `july-2027/`, `august-2027/`, `september-2027/`.
  - 11 excursion pages: markup only (new chunk hashes plus one 1.2 KB chunk for the booking-runtime flag
    and the attribution link helper; no SEO field, JSON-LD or visible text change).
  - Routes 75 = 75; sitemap, robots.txt, `_headers`, `_redirects` identical.
- Schedule corrections re-checked against every itinerary in the saved raw pages (all copies agree) and
  the live cruisetimetables.com 9 July 2027 page (Sun Princess, Chania 08:00–18:00, also 3 July
  08:00–18:00). The Souda port authority still publishes only its 2026 programme.

## 11. Remaining blockers before release

1. Written guide coverage for all 16 dates (release gate), then per-date sale approval.
2. Filing the supplier's written vehicle confirmation (owner states it was received; the copy is not on
   file yet) and recording its reference in `APTERA_VEHICLE_CONFIRMATION`.
3. Statement descriptor decision (account-wide; section 4.3).
4. Email delivery for production (section 5) and one real alert delivered (section 9, alert routing).
5. Production live-booking check mode for the site build (approved change to `predeploy-checks.mjs`,
   `ranking-check.mjs` and `safe-deploy.sh`, staging first).
6. Owner creation of production resources (D1, Worker, Access application, Stripe key and webhook,
   rate-limiting rule) and release authorisation.
7. Optional for launch: ops production and the ops merge (bookings are handled in `/admin` meanwhile).
