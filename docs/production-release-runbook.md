# Ancient Aptera booking: production preparation and release runbook

Prepared 2026-10-30, updated 2026-10-31 (owner commercial approval replaces the evidence-hash gate).
**Release is not authorised.** Nothing in this document has been run against production; every production
step below is for the owner to run on an approved release day. This repository is public: secrets appear
here by name only, and supplier names, rates, net costs, margins and correspondence never appear. They live
in gitignored `config/private/` (this repository), `config/direct-sources/private/` (ops) or the D1 database.

## 1. Current state

| Area | State |
|---|---|
| Owner-approved (2026-10-30/31) | €169 per occupied seat incl. standard Ancient Aptera admission; minimum 4 paying, maximum 10 incl. children and infants; flexible vehicle up to ten passengers (6-seat minivan or 10-seat Sprinter); reserved licensed guide; 7-day profitability alert; 72-hour run/cancel decision; full refund if we cancel for too few participants; direct bookings only (Viator and GetYourGuide hard-disabled in `workers/bookings/src/channels.ts`) |
| Commercial approval | Owner approval `OA-APTERA-2027-V1` (owner Graham Chuter, 2026-10-31) for the 16 supplied 2027 dates, recorded with the label **"Owner confirmed — supplier correspondence retained externally"**. Seeded on **staging** only; prepared for production (section 1.3). It is not independently verified: no supplier document has been inspected by the system |
| Still gated | Per-date **sale release** by the owner (none released, staging or production); live payments (`LIVE_PAYMENTS_CODE_ENABLED = false` + `LIVE_PAYMENTS_UNLOCK`); production resources (D1, Worker, Access, Stripe key and webhook); release authorisation (booking-live approval file) |
| Production site | Pages production deployment unchanged (`cd7e88ee`, commit `ef52840`). The next `off` build differs from it only by the approved Aptera FAQ answer (visible FAQ and FAQPage JSON-LD) and the five corrected 2027 schedule rows (`docs/schedule-corrections.md`), plus new chunk hashes. The `booking-live` build adds only the Aptera booking panel and the two `/book/ancient-aptera-chania-old-town/` routes (section 10) |

### 1.1 How a date becomes bookable

Sale order for each real date, all enforced on the server (checkout, the seat-hold insert and the
vehicle/guide pool), never in the browser:

1. **Owner commercial approval** (D1 `owner_approvals` + `owner_approval_departures`): owner, approval date,
   supplier, commercial terms version (private rates in `supplier_terms`), approved capacity (seats per
   departure, maximum vehicles, vehicle types, licensed guides) and the covered departures. Without an active
   approval covering the date: `409 NOT_OWNER_APPROVED`.
2. **Per-date sale release** (D1 `departure_sale_releases`), a separate, explicit owner step per date. Approved
   but not released: `409 NOT_RELEASED_FOR_SALE`. A release row for a date that no active approval covers is
   refused by the database (trigger), so "released but not approved" cannot exist.
3. Bookings enabled (`BOOKINGS_ENABLED=true`, else `503 BOOKINGS_DISABLED`) and a payments mode that creates
   sessions (`PAYMENTS_MODE=off` → no Stripe session; live is refused until the live gate is unlocked).
4. Capacity: online seats = min(coded capacity, approved seats per departure, seats of the largest approved
   online vehicle type). The 19-seat vehicle is never sold online. The hold insert re-checks the release in the
   same statement, so a withdrawal or revocation wins over a checkout already in flight.

Revoking an approval withdraws every date released under it. Paid bookings are never refunded automatically:
a payment completing after a revocation keeps its seats and is flagged `action_required` for the owner.
Supplier booking confirmations and fulfilment status (vehicle/guide assignment) are recorded per booking in
`/admin`, separately from the commercial approval.

Records are append-only: the audit log (`owner_approval_audit`) cannot be updated or deleted; approvals can
only change once, from active to revoked (who, when, why); terms are versioned, never edited; covered
departures are fixed; releases are withdrawn, not deleted. Optional attachments store only a SHA-256
fingerprint, size and file name; the file stays with the owner. An attachment can be marked "inspected"
once, which is the only state that may be described as checked against a document.

### 1.2 Staging (2026-10-31)

- D1 `chania-bookings-staging`: migration `0013_owner_approvals` applied after Time Travel bookmark
  `000000cf-00000000-00005115-ff1f197122db563012e00585466428db`.
- `OA-APTERA-2027-V1` seeded (Graham Chuter, 2026-10-31, labelled) covering the 16 real dates; **no date
  released**. All 16 return `409 NOT_RELEASED_FOR_SALE`.
- Gating demonstrated on the TEST departure `TEST-APT-2027-06-24-OWNER` with a throwaway TEST approval
  (6 seats, minivan only): unapproved 409; approved-not-released 409; released → 6 seats sell, 7 refused;
  withdrawn 409; revoked 409; un-revoke, deletes and a release under a revoked approval refused by D1.
- Staging has no Access application, so `/admin/approvals` answers 503 there by design; the admin pages are
  covered by Worker tests with a signed Access token, and staging records were written with the SQL generator.

### 1.3 Production: record the approval (owner, on release day, after D1 exists)

Rates are read from the gitignored `config/private/aptera-economics.json`; the approval details from
`config/private/owner-approval-aptera-2027.json`. The generated SQL is written to `config/private/sql/`
(mode 0600) and contains private rates: review it, never commit or paste it anywhere.

```bash
cd ~/Desktop/"Desktop folder"/chania-shore-excursions
npm run approval -- seed --config=config/private/owner-approval-aptera-2027.json --by="Graham Chuter"
cd workers/bookings
npx wrangler d1 time-travel info chania-bookings -c wrangler.production.jsonc        # record the bookmark
npx wrangler d1 execute chania-bookings --remote -c wrangler.production.jsonc \
  --file ../../config/private/sql/seed-OA-APTERA-2027-V1-<timestamp>.sql
npx wrangler d1 execute chania-bookings --remote -c wrangler.production.jsonc --command \
  "SELECT id, owner_name, approval_date, label, status, seats_per_departure, max_vehicles FROM owner_approvals; SELECT COUNT(*) FROM departure_sale_releases"
# expect one active approval and 0 releases
```

The SQL is idempotent (re-running changes nothing) and writes audit rows with source `seed_sql`. The same
can be done by hand in `/admin/approvals` (Access): "Record commercial terms", then "Record owner approval".

Release each date only when it should take real payments, ideally in `/admin/approvals` (records the Access
identity; requires ticking "Open this date for LIVE customer payments"). CLI alternative, one date at a time:

```bash
npm run approval -- release --product=ancient-aptera-chania-old-town --departure=APT-2027-05-06 --by="Graham Chuter"
npm run approval -- withdraw --product=ancient-aptera-chania-old-town --departure=APT-2027-05-06 --by="Graham Chuter" --reason="..."
npm run approval -- revoke --approval=OA-APTERA-2027-V1 --reason="..." --by="Graham Chuter"
# then: npx wrangler d1 execute chania-bookings --remote -c wrangler.production.jsonc --file <printed path>
```

Optional, voluntary evidence: drag supplier emails or PDFs into
`config/private/supplier-correspondence/` in Finder, then
`npm run approval -- attach-folder --approval=OA-APTERA-2027-V1 --by="Graham Chuter"` (default folder
`config/private/supplier-correspondence`; `--inspected-by="Graham Chuter"` on `attach` only if you have read it),
or upload a copy on the approval card in `/admin/approvals` (only its fingerprint is stored). Mark it
"I have read this copy" only after reading it.

### 1.4 Porting the approval system to another tour or supplier

The tables are generic (product id, supplier id, departure id); nothing is Aptera-specific.

1. In the destination's departures file, set `launchControl: "owner_approval"` on each departure that must be
   gated (see `APTERA_DEPARTURES_2027` in `shared/destinations/chania-departures.ts`). Its static
   `sellable` / guide flags are then ignored; only the D1 approval and release count.
2. Make sure the vehicle pool for those departures lists the vehicle types the supplier can provide
   (`shared/destinations/chania-resources.ts`); an approval can only narrow the pool, never widen it.
3. Copy `config/private/owner-approval-aptera-2027.json` to a new private file (new `approvalId`, product,
   supplier, terms version, capacity, departure ids) and a private economics file with the rates.
4. Apply migration `0013_owner_approvals` (already part of the migration set), seed with
   `npm run approval -- seed --config=...`, release per date.
5. Add a test like `workers/bookings/test/owner-approval.test.ts` for the new departures (unapproved,
   approved-not-released, released, over capacity, revoked).

### 1.5 Remaining gates, classified

| Gate | Class | Why |
|---|---|---|
| Per-date owner release | Genuine (commercial/operational) | The only step that opens a date to customers; keeps approval and sale separate |
| Owner approval present and active | Genuine (commercial) | Without it, capacity and the supplier commitment are undefined |
| Approved capacity in pool + hold insert | Genuine (technical) | Prevents overselling vehicles or seats |
| Live payments gate (`LIVE_PAYMENTS_CODE_ENABLED`, unlock secret, restricted live key, webhook secret) | Genuine (payment) | Real money; must be deliberate |
| Booking-live approval file for the site build | Genuine (release control) | Prevents an accidental public booking build |
| Access + operator controls on `/admin` | Genuine (security) | Releases, refunds and personal data |
| Turnstile, rate limits, D1 caps, 36-minute holds | Genuine (abuse/technical) | Bot holds and card testing |
| Greek tourism licensing, licensed guide, insurance, VAT/place of supply, seller entity (data-retention policy section 9) | Genuine (legal/tax), outside the system | Operator obligations; the system cannot check them |
| Supplier cancellation terms, rate confirmation, release deadline in writing | Business risk | Owner has confirmed the terms; written copies reduce dispute risk but are not required by the system |
| Inspected supplier attachment | Documentation preference | Optional; the approval label says the correspondence is retained externally |
| Old evidence-hash register (`npm run evidence`, `APTERA_GUIDE_COVERAGE`) | Removed | Replaced by the owner approval record |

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
npx wrangler d1 migrations apply chania-bookings --remote -c wrangler.production.jsonc   # 0001–0013
```

Migrations: 0001_init, 0002_email_outbox, 0003_operator_actions, 0004_encrypted_passengers,
0005_operator_audit_actor, 0006_ops_sync_state, 0007_departure_inventory, 0008_ops_alerts,
0009_departure_allocations, 0010_resource_claims, 0011_pool_max_vehicles, 0012_checkout_abuse_guard
(new tables `checkout_attempts`, `checkout_clients`: hashed IP/email counters, purged after 48 hours),
0013_owner_approvals (owner approvals, covered departures, sale releases, supplier terms, attachment
fingerprints and the append-only audit log, with immutability triggers; section 1.1).

Verification (expect 13 applied migrations and empty tables):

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

Recommendation (owner decision, account-wide, affects every site on the account). No setting has been
changed; the Stripe MCP connection was not authenticated and was not used.

Owner steps, in this order (live Dashboard; the built-in test mode shares these settings with live):
1. Before changing anything, open one recent live card payment from a site without a suffix and note its
   "Statement descriptor" (`calculated_statement_descriptor`) and the current Settings → Business →
   Public details values. That is the rollback record.
2. Settings → Business → Public details → **Statement descriptor**: `WOWATOUR EXCURSIONS` (19 characters).
3. Then **Shortened descriptor** (prefix): `WOWATOUR` (8). Order matters: step 2 resets the prefix.
4. Public details: support URL, phone and email brand-neutral (for example the group site and
   `info@wowatour.com`), because issuers may show them next to the descriptor.
5. Smoke test on the release day (section 12): the charge shows `WOWATOUR* CHANIA` (16). Only then set
   `STRIPE_STATEMENT_DESCRIPTOR_SUFFIX=CHANIA` and `STATEMENT_DESCRIPTOR_DISPLAY=WOWATOUR* CHANIA` in
   `wrangler.production.jsonc`. Until the prefix exists, keep the production suffix unset (otherwise the
   statement reads `VILLEFRANCHE W* CHANIA`).
6. Rollback: re-enter the values from step 1 (statement descriptor first, then the prefix). Changes apply to
   new charges only; charges already made keep their descriptor.

Card rules that constrain the choice: complete descriptor 5–22 characters with at least one letter (prefix and
suffix each need one); prefix 2–10; Latin characters only, none of `< > \ ' " *`; for cards only the suffix
can be set per payment; networks receive only the first 22 characters including `* `; some issuers display it
differently or append the public details. With prefix `WOWATOUR`, each suffix can be up to 12 characters.

Effect on the other sites (read-only scan of the Desktop repositories on 2026-10-31; code presence only, not
whether each site is live or uses this exact account):

| Site (repository) | Sets a suffix today | After steps 2–3 (no code change) | Optional suffix later (≤ 12) |
|---|---|---|---|
| Chania | Yes (`STRIPE_STATEMENT_DESCRIPTOR_SUFFIX`, unset in production) | `WOWATOUR EXCURSIONS` until the suffix is set, then `WOWATOUR* CHANIA` | `CHANIA` |
| Villefranche (`villefranche-next*`) | No | `WOWATOUR EXCURSIONS` instead of today's Villefranche text: recognition risk for its customers | `VILLEFRANCHE` (12) |
| Cádiz | No | `WOWATOUR EXCURSIONS` | `CADIZ` |
| La Coruña (`Lacoruna-*`, worktrees) | No | same | `LA CORUNA` |
| Corfu, Portofino, Santa Cruz, Savona, Sorrento, Split, Tallinn, Tangier, Tarragona, Thessaloniki, Toulon, Valencia, Venice, Vigo, Volos, Zadar, Zakynthos | No | same | the port name (all ≤ 12, e.g. `THESSALONIKI`, `ZAKYNTHOS`) |
| World-2.0 starter template | No | same for any site built from it | per site |

Stripe's docs are ambiguous on whether a card charge without a suffix shows the full static descriptor or only
the prefix once a prefix exists; read the first post-change charge of a sibling site to confirm. Mention the
descriptor in each site's booking emails or FAQ if customers may not recognise "WOWATOUR".

## 5. Email

Chosen: **Cloudflare Email Sending on `chaniashoreexcursions.com`** (`bookings@`), built and tested on
staging. The domain is enabled for Email Sending (`wrangler email sending list`: enabled), DKIM selector
`cf2024-1._domainkey`, return path `cf-bounce.chaniashoreexcursions.com` (SPF `include:_spf.mx.cloudflare.net`),
apex DMARC `p=reject`; the `send_email` binding needs no API key. `EMAIL_DELIVERY=cloudflare` in
`src/email.ts`; templates in `shared/world-booking/communications.ts` (acknowledgement, confirmation,
decline/refund, ops alert). Ops alerts carry booking references, not customer contact details. Destination for
ops mail is `OPS_NOTIFY_EMAIL` (config).

Staging configuration (read-only check 2026-10-31): binding `EMAIL` limited to destination
`info@wowatour.com` and sender `bookings@chaniashoreexcursions.com`; `EMAIL_SENDING_ENABLED=true`;
`EMAIL_RECIPIENT_ALLOWLIST`, `EMAIL_TEST_REDIRECT`, `OPS_ALERT_EMAIL`, `OPS_NOTIFY_EMAIL` all
`info@wowatour.com`; sender name "Chania Shore Excursions (STAGING)".

**Status: accepted by Cloudflare, receipt NOT confirmed.** The test "[Chania bookings STAGING] Email delivery
test EMAILTEST-16597c57" was accepted on 2026-10-30 at 22:43:54 UTC with Message-ID
`<l7eAJlOoUYUphb7QqExtLqEmQg9iul4C0Bu6@chaniashoreexcursions.com>`. No email has been sent since.

### 5.1 Owner check in `info@wowatour.com` (Google Workspace: MX `aspmx.l.google.com`)

1. Gmail search box: `in:anywhere EMAILTEST-16597c57` (covers Spam, Trash and every tab). Also look at the
   Promotions and Updates tabs if tabs are on.
2. Found: open it → ⋮ → **Show original**. Expect `SPF: PASS` (domain `cf-bounce.chaniashoreexcursions.com`),
   `DKIM: PASS` (`chaniashoreexcursions.com`) and `DMARC: PASS`; "mailed-by" `cf-bounce.chaniashoreexcursions.com`,
   "signed-by" `chaniashoreexcursions.com`. If it was in Spam, mark it "Not spam" and add a filter
   `from:bookings@chaniashoreexcursions.com` → "Never send it to Spam".
3. Not found: Google Admin console (admin.google.com) → Reporting → **Email Log Search**: recipient
   `info@wowatour.com`, sender `bookings@chaniashoreexcursions.com`, 30–31 Oct 2026 (or search the Message-ID
   above). It shows delivered, spam, quarantined, rejected or not received.
4. Quarantined: Admin console → Apps → Google Workspace → Gmail → **Manage quarantines** (or the Email
   Quarantine dashboard) → release it, then adjust the rule or add an approved sender.
5. Not received by Google at all: Cloudflare dashboard → Compute & AI → **Email Service** → domain
   `chaniashoreexcursions.com` → Analytics/activity (delivered, bounced, suppressed), and the suppression list
   (a bounced recipient is suppressed and later sends fail with `E_RECIPIENT_SUPPRESSED`).
6. Tell the developer the outcome (inbox / spam / quarantine / not received, and the three PASS lines).
   Customer emails in production use the same sender, so a spam or quarantine result must be fixed before
   launch.

### 5.2 Replacement test (prepared, NOT sent; run only after the owner approves)

Sends exactly one internal message to `info@wowatour.com` through the staging Worker (Stripe TEST mode only;
refused without the staging operator token):

```bash
curl -s -X POST https://chania-bookings-staging.dark-violet-8d91.workers.dev/api/bookings/operator/test-email \
  -H "X-Chania-Operator-Token: <staging operator test token>" -H "content-type: application/json" -d '{}'
```

Expected reply: `{"ok":true,"reference":"EMAILTEST-xxxxxxxx","provider":"cloudflare","outbox":{"status":"sent",...}}`;
then repeat 5.1 with the new reference.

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

### 6.1 Turnstile for production (owner)

Verified 2026-10-31: Siteverify is called server-side for every request that would create a new hold
(retries reuse their session); the hostname must be one of `TURNSTILE_EXPECTED_HOSTNAMES`
(`chaniashoreexcursions.com,www.chaniashoreexcursions.com`, already in `wrangler.production.jsonc`); a real
secret must return the action `checkout` (Cloudflare's test secrets report none and are refused in live
mode); tokens are single use (Siteverify answers `timeout-or-duplicate`, the form resets the widget after any
failed attempt); Siteverify unreachable or slower than 5 seconds fails closed (503, "No payment was taken").
If the widget script cannot load (content blocker, network), the pay button stays disabled and a notice
explains why. Tested on staging with Cloudflare test keys in enforce mode, Playwright Chromium and WebKit at
desktop, 390×844 and 412×915 (managed widget, `size: flexible`, fits 390 px).

1. Cloudflare dashboard → Turnstile → Add widget: name "Chania bookings", hostnames
   `chaniashoreexcursions.com` and `www.chaniashoreexcursions.com`, mode **Managed**, no pre-clearance.
2. Copy the site key (public) for the build: `NEXT_PUBLIC_TURNSTILE_SITE_KEY=<site key>` in the
   booking-live build command (section 8 step 10).
3. Secret: `npx wrangler secret put TURNSTILE_SECRET_KEY -c wrangler.production.jsonc` (paste at the prompt).
4. Set `TURNSTILE_MODE=enforce` in `wrangler.production.jsonc` and deploy the Worker, then deploy the site.
5. Check: one checkout from a phone completes; `curl` without a token gets 403 `TURNSTILE_FAILED`.
6. Rollback: set `TURNSTILE_MODE=off` and redeploy the Worker (the widget in the page is then ignored).

## 7. Ops production apply order (only after ops production exists)

1. Deploy ops production from an approved branch (see the ops integration branch report).
2. `npm run db:configure-direct-source -- chania` (dry run) then `-- chania --apply` with the
   committed `config/direct-sources/chania.json`.
3. The gitignored private overlay is merged automatically when present on the machine running it.
4. `wrangler secret put DIRECT_BOOKING_SECRET_CHANIA` on ops production, then the same value as
   `OPS_SYNC_SECRET` on the Chania Worker; add the OPS binding and set `OPS_SYNC_MODE=dry_run`, then `live`.

## 8. Release day (owner, in order)

Record every version id and bookmark in a private release log as you go.

1. Decisions recorded: legal/tax items in `docs/data-retention-policy.md` section 9 answered by the
   accountant/adviser; cancellation terms if they will be shown. `npm test` passes.
2. Merge the feature branch to `main` and push (owner approval).
3. Note the current Pages production deployment for rollback (on 2026-10-30: `cd7e88ee`, commit
   `ef52840`; re-check on the day) and export it as the baseline:
   `git worktree add /tmp/chania-baseline <live commit> && (cd /tmp/chania-baseline && npm ci && npm run build && mv out /tmp/chania-baseline-out)`.
4. D1: create, migrate 0001–0013, verify, record the bookmark (section 3). Record the owner approval
   (section 1.3); expect 0 releases.
5. Worker (payments still off): replace the D1 id and Access placeholders, set secrets (section 2),
   `npx wrangler deploy -c wrangler.production.jsonc`, `curl https://bookings.chaniashoreexcursions.com/health`,
   record the version id. First-deploy rollback: `BOOKINGS_ENABLED=false` or remove the Custom Domain.
6. Zone protections: add the checkout rate-limiting rule (section 9, abuse protection). Turnstile at
   launch (recommended; section 6.1): create the widget, set `TURNSTILE_SECRET_KEY`, `TURNSTILE_MODE=enforce`,
   and build the site with `NEXT_PUBLIC_TURNSTILE_SITE_KEY=<site key>`. Both go together: a site key without
   enforce is harmless, enforce without a site key in the build blocks every checkout.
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
11. Release the first date in `/admin/approvals` (section 1.3), then the safe first real booking
    (section 12). Release further dates one by one.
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

## 9. Production readiness (assessed 2026-10-30, updated 2026-10-31)

GREEN = ready and verified; AMBER = prepared, owner step or decision outstanding; RED = must be fixed
before taking live payments.

| Item | Status | Evidence and what remains |
|---|---|---|
| Owner approval + per-date release | GREEN in code and staging, AMBER production | Migration 0013, server-side gate in checkout, pool and hold insert, append-only audit (Worker tests + 33/33 staging API checks). Production: seed after D1 exists (section 1.3); no date released anywhere |
| Secrets inventory | GREEN | Production names in section 2 (now incl. `RATE_LIMIT_SALT`, `TURNSTILE_SECRET_KEY`). Staging has `OPERATOR_TEST_TOKEN`, `OPS_SYNC_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SUPPLIER_COSTS_JSON`, `RATE_LIMIT_SALT`, `TURNSTILE_SECRET_KEY` (Cloudflare always-pass test secret) |
| Restricted Stripe key | AMBER | Worker accepts `rk_test_`/`rk_live_` in their own mode (unit tested). Key not created; rehearse with `rk_test_` on staging first (section 4.2) |
| Webhook signature verification | GREEN | `constructEventAsync`; event ids deduplicated; live event on a non-live Worker refused. Staging: no signature → 400, bad signature → 400; webhook not rate limited (verified with a burst) |
| CORS apex + www only | GREEN | Staging check: an unknown origin is not reflected |
| Abuse protection | GREEN in code, AMBER zone rule | Rate-limit bindings (burst, approximate: a 10/min binding limited at about the 18th request in a probe) behind hard D1 caps: 20 checkouts per IP per hour, 10 per email per hour, 4 active holds per IP, 2 per email, 10 held seats per IP per departure; retries with the same idempotency key are not counted; 413 on oversized bodies; Turnstile behind `TURNSTILE_MODE` (verified with Cloudflare test keys on staging). Verified live on staging (28/28 checks). Owner adds the zone rule: `chaniashoreexcursions.com` → Security → WAF → Rate limiting rules → expression `(http.host eq "bookings.chaniashoreexcursions.com" and http.request.method eq "POST" and http.request.uri.path eq "/api/bookings/checkout")`, characteristics IP, 10 requests per minute (or the plan's shortest period), action Block, 10 minutes. It must never match `/api/stripe/webhook` |
| Holds and late payments | GREEN | Checkout Session expires after 31 minutes (Stripe minimum 30); seats held 31 + `HOLD_GRACE_MINUTES` (5) = 36 minutes. A payment completing after the hold lapsed re-acquires seats if available; otherwise the booking is flagged `action_required` with an ops alert, never auto-refunded |
| Email delivery | AMBER | Cloudflare Email Sending built; staging sends accepted by Cloudflare; receipt and SPF/DKIM/DMARC in `info@wowatour.com` not yet confirmed by the owner (section 5.1); replacement test prepared, not sent (5.2) |
| Turnstile | GREEN in code, AMBER production widget | Siteverify hostname + action, single use, 5-second fail-closed timeout, blocked-widget notice; Playwright Chromium + WebKit, 3 viewports, on staging in enforce mode with test keys. Owner creates the widget (section 6.1) |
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
| Dependencies | AMBER (not a launch blocker) | `npm audit --omit=dev` (2026-10-31): 3 findings, all inside `next` 16.2.9 (its bundled postcss and sharp). Every Next.js advisory concerns the server runtime (Server Actions, middleware/proxy, Image Optimization API, ISR/cache, `next/og`, dev server); this site is `output: "export"` with `images.unoptimized`, no middleware, Server Actions or `next/og`, served as static files by Pages. PostCSS issues need attacker-controlled CSS at build time; sharp is only used by the image optimiser, which is off. No upgrade for launch; upgrade to `next` ≥ 16.4.3 later as its own change with the full check suite |
| Secret scanning | GREEN | `gitleaks` 8.30.1 over full git history: 2 findings, both a test UUID used as an idempotency key (false positives); 2026-10-31 commits scanned separately (section 10); `scripts/credentials-scan.mjs` and the cost-leak scan pass on `out/` and tracked files; private rates and the supplier name absent from every tracked file and from `out/` |

## 10. Verification record (2026-10-31)

- Commits on `feature/aptera-old-town-booking` (local, not pushed): `afa52e9` owner approval + per-date
  release (replaces the evidence-hash gate), `7b74fca` Turnstile action/timeout/notice, `3a50115` E2E updates,
  plus the documentation commit. Unit and Worker tests: 306 pass; typecheck clean; lint 0 errors (6 old warnings).
- Staging Worker `chania-bookings-staging`: `e3892d8a` (code `4aee3fd`) → `db2c6832` (code `afa52e9`) →
  **`71b909a0` (code `7b74fca`, active)**; temporary E2E version `eb40491b` (per-IP caps raised) was live
  07:56–08:05 UTC and rolled back. Rollback: `npx wrangler rollback e3892d8a-1458-4789-971e-52028e3d68dd`
  (the old code ignores the 0013 tables and keeps Aptera closed).
- Staging D1: bookmark `000000cf-00000000-00005115-ff1f197122db563012e00585466428db` before 0013; approval
  seeded; 0 real releases. Pages preview `48fcb777` (commit `7b74fca`, profile test, current alias); before:
  `8189b1a6`.
- Staging API checks 33/33 (29 in the main run; 4 re-run on departures without leftover paid TEST bookings):
  owner gate in all states, real dates `409 NOT_RELEASED_FOR_SALE`, Turnstile enforcement, rate limits and D1
  caps, idempotent retries, 36-minute holds, webhook carve-out.
- Siteverify called directly with Cloudflare's test secrets: always-pass → success (hostname `example.com`,
  no action); always-fail → `invalid-input-response`; spent → `timeout-or-duplicate`.
- Playwright on staging, Chromium and WebKit at desktop, 390×844 and 412×915: 56 passed, 16 skipped by design
  (card scenarios run once per browser). Firefox not run this time.
- `safe-deploy.sh` check only against an export of `cd7e88ee`: profile `off` → only the approved FAQ and
  schedule corrections differ; profile `booking-live` (dry-run approval) → additionally the Aptera booking
  panel and the two Aptera `/book/` routes.

## 11. Remaining blockers before release

1. Legal/tax decisions (data-retention policy section 9): seller entity, VAT scheme and Greek VAT exposure,
   Greek tourism licensing route for a UK company (Greek agent or contracting through a licensed Greek
   agency), licensed guide confirmation, insurance, package-travel position, myDATA.
2. Owner confirmation that staging email arrived with SPF/DKIM/DMARC pass (section 5.1).
3. Statement descriptor decision (account-wide; section 4.3).
4. Owner creation of production resources (D1 + approval seed, Worker and secrets, Access application,
   Stripe restricted key and webhook, WAF rule, Turnstile widget) and release authorisation (approval file).
5. Per-date release of the first date by the owner, then the safe first real booking (section 12).
6. Business risk, not a system gate: supplier's written cancellation terms, rate confirmation and release
   deadline (owner-confirmed; correspondence retained externally).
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

## 13. Release checklist

Owner-run, in order, on an approved release day. Nothing here has been run against production.
Full commands in the sections given in brackets.
Record every version id, bookmark and time in a private release log.

### 13.0 Before the day
- [ ] Legal/tax answers recorded (data-retention policy §9): seller entity, VAT scheme and Greek VAT exposure,
      Greek licensing route (Greek agent or contracting through a licensed Greek agency), licensed guide,
      insurance, package-travel position, myDATA.
- [ ] Staging email found in `info@wowatour.com` with SPF/DKIM/DMARC PASS (§5.1).
- [ ] Statement descriptor changed and checked (§4.3), or the production suffix stays unset.
- [ ] Feature branch reviewed, merged to `main` and pushed by the owner.

### 13.1 Database (§3, §1.3)
- [ ] `wrangler d1 create chania-bookings`; id copied into `wrangler.production.jsonc`.
- [ ] Migrations 0001–0013 applied; 13 rows in `d1_migrations`; tables empty.
- [ ] Time Travel bookmark recorded.
- [ ] Owner approval seeded from private config (`npm run approval -- seed ...`, then `wrangler d1 execute --file`);
      one active approval `OA-APTERA-2027-V1`, **0 releases**.

### 13.2 Worker secrets and flags (§2)
- [ ] Secrets: `STRIPE_SECRET_KEY` (restricted live), `STRIPE_WEBHOOK_SECRET`, `LIVE_PAYMENTS_UNLOCK`,
      `RATE_LIMIT_SALT`, `TURNSTILE_SECRET_KEY`, `OPERATOR_TOKEN` (random, unused in live),
      `PASSENGER_DATA_ENCRYPTION_KEY`, `SUPPLIER_COSTS_JSON`. Never `OPERATOR_TEST_TOKEN`.
- [ ] First deploy with `PAYMENTS_MODE=off`, `BOOKINGS_ENABLED=false`; `/health` answers; version id recorded.
- [ ] Live switch later (§8 step 8): `LIVE_PAYMENTS_CODE_ENABLED = true` on `main`, `PAYMENTS_MODE=live`,
      `BOOKINGS_ENABLED=true`, `EMAIL_DELIVERY=cloudflare`, `EMAIL_SENDING_ENABLED=true`, `TURNSTILE_MODE=enforce`.

### 13.3 Stripe (§4)
- [ ] Restricted live key: Checkout Sessions **write**, Refunds **write**, nothing else (rehearse with `rk_test_`).
- [ ] Webhook `https://bookings.chaniashoreexcursions.com/api/stripe/webhook`, events exactly:
      `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
      `checkout.session.expired`, `payment_intent.payment_failed`, `charge.refunded`, `refund.updated`.
- [ ] Dashboard test event → 200; wrong secret → 400.

### 13.4 Access and operator controls (§6)
- [ ] Access application on `bookings.chaniashoreexcursions.com/admin*`, admin emails only; team domain and AUD in vars;
      `ADMIN_ALLOWED_EMAILS` set.
- [ ] `/admin` without Access → 403/redirect; with Access → loads; `/admin/approvals` shows the approval card with the
      label "Owner confirmed — supplier correspondence retained externally".
- [ ] Operator API refused in live mode (expected).

### 13.5 Abuse protection and Turnstile (§6.1, §9)
- [ ] WAF rate-limiting rule on the checkout path only (never the webhook).
- [ ] Turnstile widget for apex + www (Managed); site key in the build, secret in the Worker, `TURNSTILE_MODE=enforce`.

### 13.6 Email (§5)
- [ ] Production sends through Cloudflare Email Sending from `bookings@chaniashoreexcursions.com`.
- [ ] Smoke booking emails (acknowledgement, confirmation, refund) arrive and pass SPF/DKIM/DMARC.

### 13.7 Site (§8 steps 9–10)
- [ ] Baseline export of the current production deployment (re-check it is still `cd7e88ee`).
- [ ] Booking-live approval file (exact phrase, ≤ 14 days, Aptera only, production API, `rehearsal: false`).
- [ ] `safe-deploy.sh` check only passes: diff = FAQ answer + 5 schedule rows + Aptera booking panel + 2 `/book/` routes.
- [ ] Deploy (`--deploy`, type `deploy booking-live`).

### 13.8 Sale release and first booking (§1.3, §12)
- [ ] Release the first date in `/admin/approvals` (tick "Open this date for LIVE customer payments").
- [ ] Owner books 1 seat with own card → acknowledgement → `/admin` → decline as test → refund → email → seat freed.
- [ ] `calculated_statement_descriptor` on the charge as expected.
- [ ] Release further dates one at a time.

### 13.9 Backups and monitoring
- [ ] D1 Time Travel bookmark after the release; optional encrypted `wrangler d1 export` (contains PII).
- [ ] Cloudflare notification for Worker errors; Stripe webhook failure emails to `info@wowatour.com`.
- [ ] Watch 48 hours: Worker logs (`ops_alert`), `/admin` alerts, webhook deliveries, email bounces, WAF hits.

### 13.10 Other tours and sites unaffected
- [ ] Agia Triada and Falassarna remain unpublished (no booking UI, draft pages absent: safe-deploy checks).
- [ ] Protected ranking pages unchanged (ranking check: 29 pages).
- [ ] "Register interest" unchanged; no other site, Worker, Stripe setting or DNS record touched.

### 13.11 Rollback (fastest first)
- `BOOKINGS_ENABLED=false` + Worker redeploy, or withdraw the date in `/admin/approvals`, or revoke the approval.
- `wrangler rollback <previous version> -c wrangler.production.jsonc`.
- Pages: Dashboard → Deployments → previous production deployment → Rollback; purge `/book/*` from the edge cache.
- Stripe: keep the webhook until open sessions expire (36 minutes); refunds manual, per booking.
- D1 bookmark restore: last resort (rewinds real bookings).
