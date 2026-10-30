# Ancient Aptera booking: production preparation and release runbook

Prepared 2026-10-30. **Release is not authorised.** Nothing in this document has been run against
production; every production step below is for the owner to run on an approved release day. This
repository is public: secrets appear here by name only, and supplier names and costs never appear.

## 1. Current state

| Area | State |
|---|---|
| Owner-approved (2026-10-30) | €169 per occupied seat incl. standard Ancient Aptera admission; minimum 4 paying, maximum 10 incl. children and infants; 4–6 seats on the 6-seat minivan, 7–10 on the 10-seat Sprinter; 7-day profitability alert; 72-hour run/cancel decision (internally subject to final supplier agreement); full refund if we cancel for too few participants; direct bookings only (Viator and GetYourGuide hard-disabled in `workers/bookings/src/channels.ts`) |
| Still gated | 48-hour customer cancellation terms (`APTERA_CANCELLATION_TERMS`), per-date sale approval (`sellable.approved`), written guide coverage for all 16 dates (`APTERA_GUIDE_COVERAGE` → `APTERA_GUIDE_RELEASE_GATE`), live payments (`LIVE_PAYMENTS_CODE_ENABLED = false`) |
| Production site | Pages production deployment unchanged. The next production build differs from it only by the approved Aptera FAQ answer (visible FAQ and FAQPage JSON-LD) and the five corrected 2027 schedule rows (`docs/schedule-corrections.md`) |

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
| `OPERATOR_TOKEN` | Not used in live mode (the operator API refuses live); set a random value anyway |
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
   rollback, then `--deploy`.
4. D1: create, migrate, verify, record the bookmark (section 3).
5. Worker: replace placeholders, set secrets, `npx wrangler deploy -c wrangler.production.jsonc`
   (payments still off), check `/health`.
6. Stripe: restricted key, webhook endpoint, descriptor (section 4).
7. Live switch (code + env): `LIVE_PAYMENTS_CODE_ENABLED = true`, `PAYMENTS_MODE=live`,
   `BOOKINGS_ENABLED=true`, `EMAIL_DELIVERY=cloudflare`, `EMAIL_SENDING_ENABLED=true`, unlock secret.
8. Site build with `NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live` and
   `NEXT_PUBLIC_BOOKINGS_API_URL=https://bookings.chaniashoreexcursions.com` (needs the production
   live-booking check mode; not built yet).
9. Smoke test: one 1-seat live booking by the owner on a real date → acknowledgement email → admin
   shows it → decline it in admin → full refund in Stripe → refund email → seats released.
10. Watch for 48 hours: Worker logs (`ops_alert`), `/admin` alerts, Stripe webhook delivery
    failures, email bounces.

Rollback: Pages → Dashboard → Workers & Pages → chania-shore-excursions → Deployments → the noted
production deployment → "Rollback to this deployment" (Wrangler has no Pages rollback command), or
redeploy the previous commit with `safe-deploy.sh --deploy`; Worker → `npx wrangler rollback <version> -c wrangler.production.jsonc`
or set `BOOKINGS_ENABLED=false`; Stripe → disable the endpoint; D1 → bookmark restore (section 3).
