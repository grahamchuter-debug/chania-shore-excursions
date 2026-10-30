#!/usr/bin/env bash
# STAGING ONLY: builds the site with online booking in Stripe TEST mode and uploads it to a
# Cloudflare Pages PREVIEW branch of chania-shore-excursions. Never touches production (branch main).
#
#   bash scripts/staging-deploy.sh            checks only; prints the preview deploy command (default)
#   bash scripts/staging-deploy.sh --deploy   checks, then uploads to the preview branch
#
# Environment:
#   STAGING_BRANCH        preview branch name (default aptera-booking-staging; "main"/"production" refused)
#   STAGING_BOOKINGS_API  staging bookings Worker URL (default https://chania-bookings-staging.dark-violet-8d91.workers.dev)
#   STAGING_ENQUIRY_ENDPOINT  enquiry endpoint baked into the preview (default "disabled": the form sends nothing;
#                         the production wowatour-enquiries service is refused)
#
# The preview URL is https://<STAGING_BRANCH>.chania-shore-excursions.pages.dev, which _headers
# serves with X-Robots-Tag: noindex.
set -euo pipefail

PROJECT="chania-shore-excursions"
STAGING_BRANCH="${STAGING_BRANCH:-aptera-booking-staging}"
STAGING_BOOKINGS_API="${STAGING_BOOKINGS_API:-https://chania-bookings-staging.dark-violet-8d91.workers.dev}"
DEPLOY=0
[[ "${1:-}" == "--deploy" ]] && DEPLOY=1

cd "$(dirname "$0")/.."

step() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nSTOP: %s\n' "$*" >&2; exit 1; }

step "Target"
case "$STAGING_BRANCH" in
  main | master | production | "") fail "refusing preview branch '$STAGING_BRANCH': that is (or could be) production" ;;
esac
[[ "$STAGING_BOOKINGS_API" == *staging* ]] || fail "STAGING_BOOKINGS_API must be a staging Worker (got $STAGING_BOOKINGS_API)"
STAGING_ENQUIRY_ENDPOINT="${STAGING_ENQUIRY_ENDPOINT:-disabled}"
[[ "$STAGING_ENQUIRY_ENDPOINT" != *wowatour-enquiries* ]] || fail "STAGING_ENQUIRY_ENDPOINT must not be the production enquiry service"
echo "Pages project $PROJECT, preview branch $STAGING_BRANCH"
echo "Bookings API  $STAGING_BOOKINGS_API (Stripe TEST)"

step "Lint, typecheck, unit tests"
npx eslint
npm run typecheck
npm test

step "Build (booking runtime: test)"
NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=test \
NEXT_PUBLIC_BOOKINGS_API_URL="$STAGING_BOOKINGS_API" \
NEXT_PUBLIC_ENQUIRY_ENDPOINT="$STAGING_ENQUIRY_ENDPOINT" \
ALLOW_NON_PRODUCTION_BOOKING_BUILD=1 \
  npm run build

step "Output checks (staging)"
node scripts/seo-qa.mjs
node scripts/predeploy-checks.mjs out --target=staging
node scripts/ranking-check.mjs check out --allow-booking-module
node scripts/cost-leak-check.mjs out

head="$(git rev-parse --short HEAD)"
dirty="$([[ -n "$(git status --porcelain)" ]] && echo true || echo false)"
cmd=(npx wrangler pages deploy out --project-name "$PROJECT" --branch "$STAGING_BRANCH" --commit-hash "$head" --commit-message "STAGING chania three-tour booking (test mode)" --commit-dirty="$dirty")

step "All checks passed"
printf 'Preview deploy command:\n '
printf ' %q' "${cmd[@]}"
echo
if [[ $DEPLOY -eq 0 ]]; then
  echo "Not deployed (run with --deploy to upload the preview)."
  exit 0
fi
"${cmd[@]}"
echo
echo "Preview: https://${STAGING_BRANCH}.${PROJECT}.pages.dev"
echo "IMPORTANT: out/ now holds a TEST build. Rebuild before any production check: npm run build"
