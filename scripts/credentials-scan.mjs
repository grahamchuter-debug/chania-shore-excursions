#!/usr/bin/env node
/**
 * Fails if anything that looks like a credential is in the built export (out/) or in a git-tracked file
 * of this PUBLIC repository. Matches are reported by file and pattern name only, never by value.
 *
 *   node scripts/credentials-scan.mjs [outDir]            out/ + git-tracked files
 *   node scripts/credentials-scan.mjs [outDir] --no-git   out/ only
 *
 * Complements cost-leak-check.mjs (supplier costs / commissions). Cloudflare's published Turnstile TEST
 * keys and the fake keys used by the unit tests are allowed in tracked source, never in out/ of a
 * production build (predeploy-checks.mjs --profile=booking-live checks that).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const ARGS = process.argv.slice(2);
const OUT = ARGS.find((a) => !a.startsWith("--")) ?? join(ROOT, "out");
const SCAN_GIT = !ARGS.includes("--no-git");

const PATTERNS = [
  ["Stripe secret key", /\bsk_(live|test)_[A-Za-z0-9]{16,}/],
  ["Stripe restricted key", /\brk_(live|test)_[A-Za-z0-9]{16,}/],
  ["Stripe webhook secret", /\bwhsec_[A-Za-z0-9+/]{24,}/],
  ["Resend API key", /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{16,}/],
  ["private key block", /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["Slack token", /\bxox[abpr]-[A-Za-z0-9-]{20,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Cloudflare API token assignment", /CLOUDFLARE_API_TOKEN\s*[=:]\s*["']?[A-Za-z0-9_-]{30,}/],
  ["Turnstile secret (non-test)", /\b0x4AAAAAA[A-Za-z0-9_-]{20,}/],
];
/** Test fixtures: fake keys that only exist in unit tests. */
const TEST_FIXTURE = /^workers\/bookings\/test\/|\.test\.(ts|mjs)$/;

const TEXT = /\.(html|js|mjs|cjs|ts|tsx|json|jsonc|txt|xml|md|css|sql|toml|yml|yaml|sh|csv|example)$|^[^.]+$/;

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

const findings = [];
function scan(label, text, allowFixtures) {
  for (const [name, re] of PATTERNS) {
    if (re.test(text) && !allowFixtures) findings.push(`${label}: ${name}`);
  }
}

if (!existsSync(OUT)) {
  console.error(`No export at ${OUT}; run npm run build first.`);
  process.exit(1);
}
let outFiles = 0;
for (const file of walk(OUT)) {
  if (!TEXT.test(file.split("/").pop())) continue;
  outFiles++;
  scan(`out${file.slice(OUT.length)}`, readFileSync(file, "utf8"), false);
}

let gitFiles = 0;
if (SCAN_GIT) {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const rel of tracked) {
    if (!TEXT.test(rel.split("/").pop()) || rel === "package-lock.json" || rel.startsWith("public/images/")) continue;
    const p = join(ROOT, rel);
    if (!existsSync(p)) continue;
    gitFiles++;
    scan(rel, readFileSync(p, "utf8"), TEST_FIXTURE.test(rel));
  }
}

if (findings.length) {
  console.error(`credentials-scan FAILED (${findings.length}):`);
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`credentials-scan passed: ${outFiles} exported file(s)${SCAN_GIT ? ` and ${gitFiles} tracked file(s)` : ""}, no credential patterns.`);
