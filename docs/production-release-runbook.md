# Ancient Aptera booking: production preparation and release runbook

Prepared 2026-10-30, updated about 23:15 UTC the same day after the final technical blockers. **Release
is not authorised.** Nothing in this document has been run against production; every production step
below is for the owner to run on an approved release day. This repository is public: secrets appear
here by name only, and supplier names, costs and evidence never appear (evidence lives in the
gitignored private folder of the ops repository; only SHA-256 hashes reach this repository).

## 1. Current state

| Area | State |
|---|---|
| Owner-approved (2026-10-30) | €169 per occupied seat incl. standard Ancient Aptera admission; minimum 4 paying, maximum 10 incl. children and infants; 4–6 seats on the 6-seat minivan, 7–10 on the 10-seat Sprinter; 7-day profitability alert; 72-hour run/cancel decision (internally subject to final supplier agreement); full refund if we cancel for too few participants; direct bookings only (Viator and GetYourGuide hard-disabled in `workers/bookings/src/channels.ts`) |
| Still gated | Written guide coverage for all 16 dates with an evidence hash (`APTERA_GUIDE_COVERAGE` → `APTERA_GUIDE_RELEASE_GATE`), the vehicle confirmation copy with its hash (`APTERA_VEHICLE_CONFIRMATION`), 48-hour customer cancellation terms (`APTERA_CANCELLATION_TERMS`), per-date sale approval (`sellable.approved`), live payments (`LIVE_PAYMENTS_CODE_ENABLED = false`) |
| Production site | Pages production deployment unchanged (`cd7e88ee`, commit `ef52840`). The next `off` build differs from it only by the approved Aptera FAQ answer (visible FAQ and FAQPage JSON-LD) and the five corrected 2027 schedule rows (`docs/schedule-corrections.md`), plus new chunk hashes. The `booking-live` build adds only the Aptera booking panel and the two `/book/ancient-aptera-chania-old-town/` routes (section 10) |

Sale order for each real date: guide written coverage with evidence hash → release gate (all 16
covered) → per-date sale approval → price approval (done). Until all of these pass, checkout returns 409.

Evidence gate (`shared/destinations/chania-departures.ts`): a coverage entry counts only when
`confirmed` is true, `writtenReference` is non-empty and `evidenceSha256` is a 64-character lowercase
hex hash. The entries are produced by the ops evidence register, never typed by hand:

```bash
cd ~/Desktop/wowatour-ops-aptera
npm run evidence -- add ~/Downloads/<email>.eml --kind=vehicle,guide
npm run evidence -- confirm --item=guide --dates=<dates|all> --sha=<hash prefix> --quote="<exact line>" --by="<owner>"
npm run evidence -- matrix          # owner reviews the per-date matrix
npm run evidence -- emit-coverage   # paste the printed entries into chania-departures.ts (hashes only)
```

## 2. Production Worker (prepared, not deployed)

Config: `workers/bookings/wrangler.production.jsonc` (separate from the staging `wrangler.jsonc`).

- Worker `chania-bookings`, Custom Domain `bookings.chaniashoreexcursions.com` (the zone is on
  Cloudflare; the Custom Domain creates its DNS record and certificate at first deploy).
- `workers_dev` and preview URLs off; cron `*/5 * * * *` (outbox, holds, lapsed-hold reconciliation,
  alerts, decision points, 48-hour purge of abuse data).
- D1 binding `DB` → `chania-bookings`, id placeholder `00000000-…` (deploy fails until replaced).
- `send_email` binding `EMAIL`, sender `bookings@chaniashoreexcursions.com` only (no destination list:
  customers must be reachable in live mode; outside live mode `src/email.ts` redirects everything except
  `EMAIL_RECIPIENT_ALLOWLIST` to `info@wowatour.com`).
- Rate-limit bindings (namespaces 41201–41203): availability 60/min per IP, checkout 10/min per IP,
  checkout 5/min per email. The webhook, health and admin routes are never rate limited.
- Vars start safe: `PAYMENTS_MODE=off`, `BOOKINGS_ENABLED=false`, TEST departures and unapproved
  prices disabled, `EMAIL_DELIVERY=sink`, `EMAIL_SENDING_ENABLED=false`, `OPS_SYNC_MODE=off`,
  `STRIPE_ADAPTIVE_PRICING=off`, `ABUSE_PROTECTION=enforce`, `HOLD_GRACE_MINUTES=5`, `TURNSTILE_MODE=off`
  (until the widget exists), `OPS_NOTIFY_EMAIL=info@wowatour.com`.
- CORS: `https://chaniashoreexcursions.com,https://www.chaniashoreexcursions.com` only.
- No OPS service binding yet: production `wowatour-ops` does not exist, and binding to a missing
  Worker fails the deploy.
- Access: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` are placeholders, so `/admin` fails closed until set.
- Statement descriptor vars (`STRIPE_STATEMENT_DESCRIPTOR_SUFFIX`, `STATEMENT_DESCRIPTOR_DISPLAY`) stay
  unset until the account prefix exists (section 4.3).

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
| `RATE_LIMIT_SALT` | HMAC key for the hashed IP/email abuse counters: `openssl rand -base64 32` |
| `TURNSTILE_SECRET_KEY` | Secret of the production Turnstile widget (only when `TURNSTILE_MODE=enforce`) |
| `OPERATOR_TOKEN` | Not used in live mode (the operator API refuses live); set a random value anyway. Never set `OPERATOR_TEST_TOKEN` (staging only) on production |
| `PASSENGER_DATA_ENCRYPTION_KEY` | base64 32-byte key: `openssl rand -base64 32` |
| `SUPPLIER_COSTS_JSON` | From `node scripts/chania-economics.mjs --worker-secret` via a 0600 temp file |
| `OPS_SYNC_SECRET` | Only when ops production exists |
| `RESEND_API_KEY` | Not needed: Cloudflare Email Sending is the chosen path (section 5) |

```bash
npx wrangler secret put STRIPE_SECRET_KEY -c wrangler.production.jsonc
```

## 3. D1 plan

```bash
cd workers/bookings
npx wrangler d1 create chania-bookings                      # NOT RUN; copy the id into wrangler.production.jsonc
npx wrangler d1 migrations list chania-bookings --remote -c wrangler.production.jsonc
npx wrangler d1 migrations apply chania-bookings --remote -c wrangler.production.jsonc   # 0001–0012
```

Migrations: 0001_init, 0002_email_outbox, 0003_operator_actions, 0004_encrypted_passengers,
0005_operator_audit_actor, 0006_ops_sync_state, 0007_departure_inventory, 0008_ops_alerts,
0009_departure_allocations, 0010_resource_claims, 0011_pool_max_vehicles, 0012_checkout_abuse_guard
(new tables `checkout_attempts`, `checkout_clients`: hashed IP/email counters, purged after 48 hours).

Verification (expect 12 applied migrations and empty tables):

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
store encrypted, never in a repository). Retention: `docs/data-retention-policy.md`.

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
- The webhook path must never be rate limited, challenged or covered by Bot Fight Mode / Super Bot
  Fight Mode (Stripe cannot solve challenges). The WAF rule in section 9 matches only the checkout path.

### 4.2 Restricted key

Create a restricted live key with only: Checkout Sessions **write**, Refunds **write**. (The Worker
creates, retrieves and expires Checkout Sessions and creates refunds; nothing else.) Rehearse first
with a restricted TEST key (`rk_test_…`) on staging; the Worker accepts `rk_` keys in their own mode.

### 4.3 Statement descriptor (read-only investigation, 2026-10-30)

Stripe rules (docs.stripe.com/get-started/account/statement-descriptors): complete descriptor 5–22
Latin characters, at least one letter, none of `< > \ ' " *`; the shortened descriptor (prefix) is
2–10 characters; card statements show `PREFIX* SUFFIX` (≤ 22 incl. `* `). For card payments only the
suffix can be set per payment (`payment_intent_data.statement_descriptor_suffix`); the Worker sets it
from `STRIPE_STATEMENT_DESCRIPTOR_SUFFIX` and sets nothing when the var is unset.

Findings:
- The TEST exercise rendered `VILLEFRANCHE W* CHANIA` (exactly 22). A 14-character prefix is
  impossible, so the account has **no prefix** and its static descriptor begins `VILLEFRANCHE W…`;
  Stripe truncated it to fit the suffix. Every Wow A Tour site on this account inherits that text.
- Only the Chania Worker sets a suffix; sibling sites set none and show the static descriptor.
- The built-in test mode shares account settings with live mode: changing the descriptor "in test
  mode" changes live. Preview in a separate Stripe sandbox, never in test mode.
- Updating the full static descriptor automatically resets the prefix to a shortened version of it.
- The support phone, URL and email in Public details are sent alongside the descriptor and some
  issuers display them; they are account-wide too.

Recommendation (owner decision, account-wide, affects every site on the account):
1. Static descriptor `WOWATOUR EXCURSIONS` (19) — edit this first.
2. Then the prefix `WOWATOUR` (8) — after step 1, because step 1 resets the prefix.
3. Check Public details (support URL/phone/email) are brand-neutral, not Villefranche-specific.
4. Smoke-test charge shows `calculated_statement_descriptor` = `WOWATOUR* CHANIA` (16); only then set
   `STRIPE_STATEMENT_DESCRIPTOR_SUFFIX=CHANIA` and `STATEMENT_DESCRIPTOR_DISPLAY=WOWATOUR* CHANIA` in
   `wrangler.production.jsonc`. Until the prefix exists, keep the production suffix unset (otherwise the
   statement reads `VILLEFRANCHE W* CHANIA`).

## 5. Email

Chosen: **Cloudflare Email Sending on `chaniashoreexcursions.com`** (`bookings@`), built and tested on
staging. The domain is enabled for Email Sending (DKIM selector `cf-bounce`, return path
`cf-bounce.chaniashoreexcursions.com`), apex DMARC is `p=reject` with SPF and DKIM aligned, and the
`send_email` binding needs no API key. `EMAIL_DELIVERY=cloudflare` in `src/email.ts`; templates in
`shared/world-booking/communications.ts` (acknowledgement, confirmation, decline/refund, ops alert).
Ops alerts carry booking references, not customer contact details. Destination for ops mail is
`OPS_NOTIFY_EMAIL` (config).

Staging result (2026-10-30): every send to `info@wowatour.com` was **accepted by Cloudflare** (binding
returned a message id). **Receipt is not yet confirmed**: the owner must find "[Chania bookings STAGING]
Email delivery test EMAILTEST-16597c57" in `info@wowatour.com` and check "Show original" for SPF, DKIM
and DMARC = PASS. Staging may send only to `info@wowatour.com` (`allowed_destination_addresses`).

Production: set `EMAIL_DELIVERY=cloudflare` and `EMAIL_SENDING_ENABLED=true` at the live switch
(section 8); the smoke booking then confirms acknowledgement, confirmation and refund emails arrive.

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

Record every version id and bookmark in a private release log as you go.

1. Gates cleared and recorded in code: guide coverage and vehicle copy via `emit-coverage` (section 1),
   per-date sale approval, cancellation terms if they will be shown. `npm test` passes.
2. Merge the feature branch to `main` and push (owner approval).
3. Note the current Pages production deployment for rollback (on 2026-10-30: `cd7e88ee`, commit
   `ef52840`; re-check on the day) and export it as the baseline:
   `git worktree add /tmp/chania-baseline <live commit> && (cd /tmp/chania-baseline && npm ci && npm run build && mv out /tmp/chania-baseline-out)`.
4. D1: create, migrate 0001–0012, verify, record the bookmark (section 3).
5. Worker (payments still off): replace the D1 id and Access placeholders, set secrets (section 2),
   `npx wrangler deploy -c wrangler.production.jsonc`, `curl https://bookings.chaniashoreexcursions.com/health`,
   record the version id. First-deploy rollback: `BOOKINGS_ENABLED=false` or remove the Custom Domain.
6. Zone protections: add the checkout rate-limiting rule (section 9, abuse protection). Optional but
   recommended: create the Turnstile widget (hostnames apex + www), set `TURNSTILE_SECRET_KEY`,
   `TURNSTILE_MODE=enforce`, and build the site with `NEXT_PUBLIC_TURNSTILE_SITE_KEY=<site key>`.
7. Stripe: restricted key, webhook endpoint, descriptor (section 4). Send a test event from the
   Dashboard: expect 200; a wrong signing secret must give 400.
8. Live switch (code + env): `LIVE_PAYMENTS_CODE_ENABLED = true` (commit on `main`), then in
   `wrangler.production.jsonc` `PAYMENTS_MODE=live`, `BOOKINGS_ENABLED=true`, `EMAIL_DELIVERY=cloudflare`,
   `EMAIL_SENDING_ENABLED=true`; set `LIVE_PAYMENTS_UNLOCK`; deploy; record the version id.
9. Booking-live approval file, outside the repository or in gitignored `config/private/` (template:
   `config/booking-live-approval.example.json`): the exact phrase "I approve public online booking with
   real payments for Ancient Aptera & Chania Old Town", `approvedBy`, `approvedAt`, `expiresAt` (at most
   14 days later), `products: ["ancient-aptera-chania-old-town"]`,
   `bookingsApiUrl: "https://bookings.chaniashoreexcursions.com"`, `rehearsal: false`.
10. Site build and checks (check only first; the gate refuses a staging URL, any other product, an
    expired/missing approval, test keys or rehearsal mode):

    ```bash
    BOOKING_PROFILE=booking-live \
    NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live \
    NEXT_PUBLIC_BOOKINGS_API_URL=https://bookings.chaniashoreexcursions.com \
    CHANIA_BOOKING_LIVE_PRODUCTS=ancient-aptera-chania-old-town \
    CHANIA_BOOKING_LIVE_APPROVAL_FILE=$HOME/chania-booking-live-approval.json \
    BASELINE_OUT=/tmp/chania-baseline-out \
    bash scripts/safe-deploy.sh
    ```

    Expect: lint, typecheck, tests, seo-qa, predeploy `--profile=booking-live`, ranking check
    `--booking-live`, cost-leak and credentials scans pass; the diff vs baseline shows only the approved
    FAQ, the schedule corrections, the Aptera booking panel and the two added `/book/ancient-aptera-chania-old-town/`
    routes. Then run the same command with `--deploy` and type `deploy booking-live`.
11. Safe first real booking (section 12).
12. Watch for 48 hours: Worker logs (`ops_alert`), `/admin` alerts, Stripe webhook delivery failures,
    email bounces, rate-limit rule hits.

Rollback (fastest first):
- Stop new bookings: set `BOOKINGS_ENABLED=false` and redeploy the Worker (checkout returns 409; paid
  bookings and webhooks keep working). Or `npx wrangler rollback <previous version> -c wrangler.production.jsonc`.
- Site: Dashboard → Workers & Pages → chania-shore-excursions → Deployments → the noted production
  deployment → "Rollback to this deployment" (Wrangler has no Pages rollback command), or redeploy the
  previous commit with `BOOKING_PROFILE=off bash scripts/safe-deploy.sh --deploy`. After a rollback the
  `/book/…` paths may still be served from the edge cache for a while: purge the zone cache for
  `chaniashoreexcursions.com/book/*` and check the paths return 404 on the custom domain.
- Stripe: disable the webhook endpoint only after all open Checkout Sessions have expired (36 minutes),
  so late payments are still recorded. Never refund automatically; refund from `/admin` per booking.
- D1: bookmark restore (section 3), last resort.

## 9. Production readiness (assessed 2026-10-30, 23:15 UTC)

GREEN = ready and verified; AMBER = prepared, owner step or decision outstanding; RED = must be fixed
before taking live payments.

| Item | Status | Evidence and what remains |
|---|---|---|
| Secrets inventory | GREEN | Production names in section 2 (now incl. `RATE_LIMIT_SALT`, `TURNSTILE_SECRET_KEY`). Staging has `OPERATOR_TEST_TOKEN`, `OPS_SYNC_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SUPPLIER_COSTS_JSON`, `RATE_LIMIT_SALT`, `TURNSTILE_SECRET_KEY` (Cloudflare always-pass test secret) |
| Restricted Stripe key | AMBER | Worker accepts `rk_test_`/`rk_live_` in their own mode (unit tested). Key not created; rehearse with `rk_test_` on staging first (section 4.2) |
| Webhook signature verification | GREEN | `constructEventAsync`; event ids deduplicated; live event on a non-live Worker refused. Staging: no signature → 400, bad signature → 400; webhook not rate limited (verified with a burst) |
| CORS apex + www only | GREEN | Staging check: an unknown origin is not reflected |
| Abuse protection | GREEN in code, AMBER zone rule | Rate-limit bindings (burst, approximate: a 10/min binding limited at about the 18th request in a probe) behind hard D1 caps: 20 checkouts per IP per hour, 10 per email per hour, 4 active holds per IP, 2 per email, 10 held seats per IP per departure; retries with the same idempotency key are not counted; 413 on oversized bodies; Turnstile behind `TURNSTILE_MODE` (verified with Cloudflare test keys on staging). Verified live on staging (28/28 checks). Owner adds the zone rule: `chaniashoreexcursions.com` → Security → WAF → Rate limiting rules → expression `(http.host eq "bookings.chaniashoreexcursions.com" and http.request.method eq "POST" and http.request.uri.path eq "/api/bookings/checkout")`, characteristics IP, 10 requests per minute (or the plan's shortest period), action Block, 10 minutes. It must never match `/api/stripe/webhook` |
| Holds and late payments | GREEN | Checkout Session expires after 31 minutes (Stripe minimum 30); seats held 31 + `HOLD_GRACE_MINUTES` (5) = 36 minutes. A payment completing after the hold lapsed re-acquires seats if available; otherwise the booking is flagged `action_required` with an ops alert, never auto-refunded |
| Email delivery | AMBER | Cloudflare Email Sending built; staging sends accepted by Cloudflare; receipt and SPF/DKIM/DMARC in `info@wowatour.com` not yet confirmed by the owner (section 5) |
| Statement descriptor | AMBER | Owner decision, account-wide (section 4.3); production suffix unset meanwhile |
| Booking-live build | GREEN | Approval-gated profile (section 8 step 10); rehearsed on staging against the staging Worker (`booking-live-rehearsal`), Playwright Chromium + WebKit at desktop, 390×844, 412×915 |
| PII encryption and retention | AMBER | Policy: `docs/data-retention-policy.md` (owner to confirm periods and the controller entity). Abuse data purged automatically after 48 hours; business records are never deleted automatically |
| D1 Time Travel / backup | AMBER | Time Travel is automatic once the database exists; bookmark and export commands in section 3. Production database not created |
| Rollback: Pages | GREEN | Live production `cd7e88ee` (commit `ef52840`) recorded; Dashboard rollback or redeploy via `safe-deploy.sh`; purge `/book/*` from the edge cache afterwards |
| Rollback: Worker | GREEN | First deploy: `BOOKINGS_ENABLED=false` or remove the Custom Domain; afterwards `wrangler rollback <version>`. Staging rehearsal: temporary version rolled back to `e3892d8a` |
| Rollback: D1 | AMBER | Bookmark restore rewinds real bookings too; prefer a forward fix after go-live and reconcile with Stripe |
| Rollback: ops | GREEN (n/a) | Chania runs with `OPS_SYNC_MODE=off` and no OPS binding |
| Alert routing | AMBER | Pipeline (cron → `ops_alerts` → `email_outbox` → Cloudflare Email Sending → `info@wowatour.com`) works on staging up to "accepted by Cloudflare"; owner confirms receipt |
| Monitoring | AMBER | Workers observability on in the production config; owner to add a Cloudflare notification for Worker error rate and Stripe webhook failure emails to `info@wowatour.com` |
| PII-free logging | GREEN | Email logs mask addresses; alerts, cron and ops-sync lines carry booking references only; abuse counters store keyed hashes, not IPs or emails |
| Dependencies | AMBER | `npm audit --omit=dev`: in-range fixes applied (lockfile only); 3 remain, all inside `next` 16.2.9 (its bundled postcss and sharp). The critical advisories concern the Next.js server runtime (Server Actions, middleware, image optimisation, caching), which a static export on Pages does not run. Upgrade to `next` ≥ 16.4.3 as a separate change with the full check suite |
| Secret scanning | GREEN | `gitleaks` 8.30.1 over full git history: 2 findings, both a test UUID used as an idempotency key (false positives); `scripts/credentials-scan.mjs` passes on `out/` and tracked files |

## 10. Verification record (2026-10-30, about 23:15 UTC)

- Branch `feature/aptera-old-town-booking`: unit and Worker tests (incl. evidence gate, abuse,
  Turnstile, holds, email, booking-live gate) pass, typecheck clean, lint 0 errors.
- Staging Worker `chania-bookings-staging`: active `e3892d8a` (code `4aee3fd`); before this phase
  `597eea04` (rollback target); temporary E2E version `2b577cbe` was live 22:55–23:01 UTC and rolled
  back. D1 migration 0012 applied after a Time Travel bookmark. Pages previews: `f08f3f71`
  (booking-live rehearsal, commit `4cfba2d`), `8189b1a6` (test profile, commit `9b9efb9`, current alias).
- Staging live checks 28/28: rate limits and D1 caps, idempotent retries, Turnstile enforcement, hold
  length, webhook carve-out, real dates blocked (409), email accepted by Cloudflare.
- Playwright, Chromium and WebKit at desktop, 390×844 and 412×915, on both staging profiles: all pass
  (skips by design for one-per-browser payment scenarios).
- `safe-deploy.sh` check only against an export of `cd7e88ee`: profile `off` → only the approved FAQ and
  schedule corrections differ; profile `booking-live` (dry-run approval) → additionally the Aptera
  booking panel and the two Aptera `/book/` routes; no other page, route, sitemap, robots.txt,
  `_headers` or `_redirects` change.

## 11. Remaining blockers before release

1. Written guide coverage for all 16 dates, filed with evidence hashes (release gate), then per-date
   sale approval.
2. The supplier's written vehicle confirmation filed with its hash (`APTERA_VEHICLE_CONFIRMATION`).
3. Supplier written commitments: 72-hour decision, rates, cancellation terms, insurance, licence.
4. Statement descriptor decision (account-wide; section 4.3).
5. Owner confirmation that staging email arrived with SPF/DKIM/DMARC pass (section 5).
6. Owner creation of production resources (D1, Worker, Access application, Stripe key and webhook,
   WAF rule, optional Turnstile widget) and release authorisation (approval file).
7. Optional for launch: ops production and the ops merge (bookings are handled in `/admin` meanwhile).

## 12. Safe first real booking

1. With the live site up, the owner books **1 seat** on the earliest sale-approved date with their own
   card, using their own email.
2. Expect: Stripe Checkout shows €169 and the descriptor (if set); the received page; an
   acknowledgement email; the booking in `/admin` with status awaiting confirmation; the held seat in
   availability.
3. In `/admin` decline the booking ("test booking") → full refund in Stripe → refund email → seat
   released. Check `calculated_statement_descriptor` on the charge.
4. If any step fails: `BOOKINGS_ENABLED=false`, redeploy the Worker, refund manually from the Stripe
   Dashboard if needed, and roll back the site (section 8, rollback).
