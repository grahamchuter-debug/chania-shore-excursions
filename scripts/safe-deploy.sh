#!/usr/bin/env bash
# Safe production deploy for chaniashoreexcursions.com (Cloudflare Pages project
# chania-shore-excursions, direct upload: there is no Git integration, so pushing never deploys).
#
#   bash scripts/safe-deploy.sh            checks only; prints the deploy command (default)
#   bash scripts/safe-deploy.sh --deploy   checks, then asks you to type "deploy" before uploading
#
# Environment:
#   EXPECTED_BRANCH  branch that may be deployed (default: main)
#   BASELINE_OUT     export of the currently live deployment, for a per-page diff summary
#                    (e.g. /tmp/chania-baseline-out-e405089); skipped with a warning when unset
#   BOOKING_PROFILE  off (default: no booking UI anywhere) or booking-live (public booking for the
#                    owner-approved product only; needs NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live,
#                    NEXT_PUBLIC_BOOKINGS_API_URL, CHANIA_BOOKING_LIVE_PRODUCTS and
#                    CHANIA_BOOKING_LIVE_APPROVAL_FILE; see scripts/lib/booking-live.mjs)
#
# Steps, stopping at the first failure: clean tree on EXPECTED_BRANCH -> booking profile gate -> npm ci ->
# lint, typecheck, unit tests -> build -> tree still clean -> seo-qa, predeploy checks, ranking check,
# cost-leak check, credentials scan -> diff vs baseline.
set -euo pipefail

PROJECT="chania-shore-excursions"
EXPECTED_BRANCH="${EXPECTED_BRANCH:-main}"
BOOKING_PROFILE="${BOOKING_PROFILE:-off}"
DEPLOY=0
[[ "${1:-}" == "--deploy" ]] && DEPLOY=1

cd "$(dirname "$0")/.."

step() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nSTOP: %s\n' "$*" >&2; exit 1; }

step "Git state"
branch="$(git rev-parse --abbrev-ref HEAD)"
[[ "$branch" == "$EXPECTED_BRANCH" ]] || fail "on branch '$branch', expected '$EXPECTED_BRANCH' (set EXPECTED_BRANCH to override)"
[[ -z "$(git status --porcelain --untracked-files=all)" ]] || fail "working tree is not clean; commit or stash first"
head="$(git rev-parse HEAD)"
echo "branch $branch at $head"

step "Booking runtime"
runtime="${NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME:-off}"
[[ "$runtime" != "test" ]] || fail "NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=test is a staging build; unset it for production"
[[ -z "${ALLOW_NON_PRODUCTION_BOOKING_BUILD:-}" ]] || fail "ALLOW_NON_PRODUCTION_BOOKING_BUILD is set; unset it for production"
[[ -z "${NEXT_PUBLIC_ENQUIRY_ENDPOINT:-}" ]] || fail "NEXT_PUBLIC_ENQUIRY_ENDPOINT is set; production uses the built-in enquiry endpoint"
[[ -z "${CHANIA_BOOKING_LIVE_REHEARSAL:-}" ]] || fail "CHANIA_BOOKING_LIVE_REHEARSAL is set; a rehearsal build is for a Pages preview only"
case "$BOOKING_PROFILE" in
  off)
    [[ "$runtime" == "off" ]] || fail "BOOKING_PROFILE=off needs NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME unset or off (got $runtime)"
    [[ -z "${CHANIA_BOOKING_LIVE_PRODUCTS:-}${CHANIA_BOOKING_LIVE_APPROVAL_FILE:-}" ]] || fail "booking-live variables are set; use BOOKING_PROFILE=booking-live or unset them"
    PREDEPLOY_ARGS=()
    RANKING_ARGS=()
    COMPARE_ARGS=()
    ;;
  booking-live)
    [[ "$runtime" == "live" ]] || fail "BOOKING_PROFILE=booking-live needs NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live"
    [[ -n "${CHANIA_BOOKING_LIVE_APPROVAL_FILE:-}" ]] || fail "BOOKING_PROFILE=booking-live needs CHANIA_BOOKING_LIVE_APPROVAL_FILE (owner approval)"
    node --input-type=module -e "
      import { checkLiveBuild } from './scripts/lib/booking-live.mjs';
      const g = checkLiveBuild(process.env);
      if (!g.ok) { console.error(g.errors.map((e) => '  - ' + e).join('\n')); process.exit(1); }
      console.log('owner approval valid for: ' + g.products.join(', '));
    " || fail "booking-live approval gate refused the build"
    PREDEPLOY_ARGS=(--profile=booking-live)
    RANKING_ARGS=(--booking-live)
    COMPARE_ARGS=(--allow-added=/book/ancient-aptera-chania-old-town/,/book/ancient-aptera-chania-old-town/received/)
    ;;
  *) fail "BOOKING_PROFILE must be off or booking-live (got $BOOKING_PROFILE)" ;;
esac
echo "booking profile: $BOOKING_PROFILE (online booking runtime: $runtime)"

step "Install (npm ci)"
npm ci --no-audit --no-fund

step "Lint, typecheck, unit tests"
npx eslint
npm run typecheck
npm test

step "Build"
npm run build

[[ -z "$(git status --porcelain --untracked-files=all)" ]] || fail "the build changed tracked files: $(git status --porcelain | head -5 | tr '\n' ' ')"

step "Output checks"
node scripts/seo-qa.mjs
node scripts/predeploy-checks.mjs out ${PREDEPLOY_ARGS[@]+"${PREDEPLOY_ARGS[@]}"}
node scripts/ranking-check.mjs check out ${RANKING_ARGS[@]+"${RANKING_ARGS[@]}"}
node scripts/cost-leak-check.mjs out
node scripts/credentials-scan.mjs out

step "Diff against the live baseline"
if [[ -n "${BASELINE_OUT:-}" ]]; then
  node scripts/compare-out.mjs "$BASELINE_OUT" out ${COMPARE_ARGS[@]+"${COMPARE_ARGS[@]}"}
else
  echo "WARNING: BASELINE_OUT not set; no per-page diff against the live deployment."
fi

cmd=(npx wrangler pages deploy out --project-name "$PROJECT" --branch main --commit-hash "$head" --commit-message "$(git log -1 --pretty=%s)" --commit-dirty=false)

step "All checks passed"
echo "Production deploy command (uploads out/ to $PROJECT, branch main = production):"
printf '  %q' "${cmd[@]}"
echo
echo "Before deploying, note the current production deployment for rollback:"
echo "  npx wrangler pages deployment list --project-name $PROJECT"

if [[ $DEPLOY -eq 0 ]]; then
  echo
  echo "Not deployed (run with --deploy to upload)."
  exit 0
fi

confirm="deploy"
[[ "$BOOKING_PROFILE" == "booking-live" ]] && confirm="deploy booking-live"
read -r -p "Type '$confirm' to upload to production: " answer
[[ "$answer" == "$confirm" ]] || fail "not confirmed; nothing deployed"
"${cmd[@]}"
