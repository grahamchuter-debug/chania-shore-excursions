#!/usr/bin/env node
/**
 * Guards the ranking elements of protected pages against a committed snapshot.
 *
 *   node scripts/ranking-check.mjs check [outDir]      compare out/ with scripts/ranking-baseline.json (exit 1 on any change)
 *   node scripts/ranking-check.mjs snapshot <outDir>   rewrite the snapshot from a reviewed export
 *
 *   --allow-booking-module   staging builds only: elements marked data-booking-module (the online
 *                            booking panel and "Book now" link) are removed before comparing, so every
 *                            other protected element must still be byte-identical. Production checks
 *                            never pass this flag; snapshot refuses it.
 *   --booking-live           production booking-live builds: the same comparison, but a booking module is
 *                            allowed on the Ancient Aptera excursion page only.
 *
 * Every protected page keeps its title, meta description, canonical, robots and H1. The bookable
 * excursions that already rank (Ancient Aptera, Agia Triada) additionally keep their opening paragraph,
 * FAQ section, JSON-LD (except the sitewide TravelAgency block) and all visible text outside the
 * "Related guides" list.
 *
 * Owner-approved copy changes are listed in the snapshot's `approvedChanges` (route, exact old and new
 * text). The check requires the new text to be present and puts the old text back before comparing, so
 * nothing else on the page may differ. Taking a new snapshot clears the list.
 *
 * Booking modules are looked for on every exported page: production checks fail on any; staging
 * checks fail on any outside the pages allowed to carry one (the two excursions above and the
 * staging-only Falassarna draft).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractPage, htmlRoutes, sha256, stripBookingModules } from "./lib/html-extract.mjs";

const ROOT = join(import.meta.dirname, "..");
const SNAPSHOT = join(ROOT, "scripts/ranking-baseline.json");
const APTERA = "/shore-excursions/ancient-aptera-excursion/";
const AGIA_TRIADA = "/shore-excursions/agia-triada-monastery-and-chania/";
const FALASSARNA_DRAFT = "/shore-excursions/falassarna-beach-honey-olive-oil-wine/";
const DEEP_PROTECTED = new Set([APTERA, AGIA_TRIADA]);
const MODULE_ALLOWED = new Set([APTERA, AGIA_TRIADA, FALASSARNA_DRAFT]);
const PROTECTED = [
  "/",
  "/shore-excursions/",
  APTERA,
  AGIA_TRIADA,
  "/cruise-port-guide/",
  "/chania-old-town-walking-guide/",
  "/ancient-aptera/",
  "/ship-schedules/",
];
const isProtected = (route) => PROTECTED.includes(route) || route.startsWith("/ship-schedules/chania/");
const SITEWIDE_JSON_LD = new Set(["TravelAgency"]);

function withoutRelatedGuides(text) {
  return text.replace(/ Related guides .*? Related excursions /, " Related excursions ");
}

function rankingElements(route, html) {
  const p = extractPage(html);
  const elements = { title: p.title, metaDescription: p.metaDescription, canonical: p.canonical, robots: p.robots, h1: p.h1 };
  if (DEEP_PROTECTED.has(route)) {
    elements.lead = p.lead;
    elements.faqSectionSha256 = p.faqSection && sha256(p.faqSection);
    elements.jsonLdSha256 = Object.fromEntries(p.jsonLd.filter((b) => !SITEWIDE_JSON_LD.has(b.type)).map((b) => [b.type, sha256(b.raw)]));
    elements.textOutsideRelatedGuidesSha256 = sha256(withoutRelatedGuides(p.text));
  }
  return elements;
}

const args = process.argv.slice(2);
const bookingLive = args.includes("--booking-live");
const allowBookingModule = args.includes("--allow-booking-module") || bookingLive;
const moduleAllowed = bookingLive ? new Set([APTERA]) : MODULE_ALLOWED;
const [mode = "check", outArg] = args.filter((a) => !a.startsWith("--"));
const moduleCounts = {};

const approvalFailures = [];

/** Puts each approved change back to its old text; the new text must appear (visible FAQ + JSON-LD at least). */
function revertApprovedChanges(route, html, approved) {
  for (const change of approved.filter((c) => c.route === route)) {
    const found = html.split(change.to).length - 1;
    if (found < 2) {
      approvalFailures.push(`${route}: approved change not found as recorded (${found} occurrence(s) of the new text): ${change.element}`);
      continue;
    }
    html = html.split(change.to).join(change.from);
  }
  return html;
}

function collect(outDir, approved = []) {
  const pages = {};
  for (const [route, file] of [...htmlRoutes(outDir)].sort(([a], [b]) => a.localeCompare(b))) {
    let html = revertApprovedChanges(route, readFileSync(file, "utf8"), approved);
    const stripped = stripBookingModules(html);
    if (stripped.count) moduleCounts[route] = stripped.count;
    if (!isProtected(route)) continue;
    if (allowBookingModule) html = stripped.html;
    pages[route] = rankingElements(route, html);
  }
  return pages;
}

if (bookingLive && args.includes("--allow-booking-module")) {
  console.error("Use either --booking-live or --allow-booking-module, not both.");
  process.exit(1);
}
if (mode === "snapshot" && allowBookingModule) {
  console.error("Refusing to snapshot with --allow-booking-module or --booking-live: the baseline must come from a reviewed production export.");
  process.exit(1);
}
const outDir = outArg ?? join(ROOT, "out");
if (!existsSync(outDir)) {
  console.error(`No export at ${outDir}; run npm run build first.`);
  process.exit(1);
}

if (mode === "snapshot") {
  const pages = collect(outDir);
  writeFileSync(SNAPSHOT, JSON.stringify({ source: outDir, pages, approvedChanges: [] }, null, 2) + "\n");
  console.log(`Wrote ${Object.keys(pages).length} protected pages to ${SNAPSHOT}`);
  process.exit(0);
}

const snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
const expected = snapshot.pages;
const approved = snapshot.approvedChanges ?? [];
const actual = collect(outDir, approved);
const failures = [...approvalFailures];
for (const [route, want] of Object.entries(expected)) {
  const got = actual[route];
  if (!got) {
    failures.push(`${route}: page missing`);
    continue;
  }
  for (const key of Object.keys(want)) {
    if (JSON.stringify(want[key]) !== JSON.stringify(got[key])) {
      failures.push(`${route}: ${key} changed\n    was: ${JSON.stringify(want[key])}\n    now: ${JSON.stringify(got[key])}`);
    }
  }
}
for (const route of Object.keys(actual)) if (!expected[route]) failures.push(`${route}: new protected page not in snapshot`);
for (const route of Object.keys(moduleCounts)) {
  if (!allowBookingModule) failures.push(`${route}: booking module found in a build that must not carry any`);
  else if (!moduleAllowed.has(route)) failures.push(`${route}: booking module found on a page that must not carry one`);
}

const count = Object.keys(expected).length;
if (failures.length) {
  console.error(`Ranking check FAILED (${failures.length} change(s) across ${count} protected pages):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`Ranking check passed: ${count} protected pages unchanged (title, meta description, canonical, robots, H1; Aptera and Agia Triada lead, FAQ, JSON-LD, body text).`);
for (const change of approved) console.log(`  approved change applied exactly as recorded on ${change.route}: ${change.element} (${change.approvedBy}, ${change.approvedOn})`);
if (allowBookingModule) {
  for (const route of moduleAllowed) {
    console.log(`  ${bookingLive ? "--booking-live" : "--allow-booking-module"}: ${moduleCounts[route] ?? 0} booking module element(s) excluded on ${route}; everything else compared strictly.`);
  }
}
