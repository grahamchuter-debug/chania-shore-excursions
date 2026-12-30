#!/usr/bin/env node
/**
 * Checks the built export (out/) before a production deploy:
 *   - _headers sends X-Robots-Tag: noindex on *.pages.dev only
 *   - /enquire/ posts to the shared enquiry service (production endpoint, siteId chania), with every field named
 *   - every excursion page links its related guides and carries its slug on the enquiry link
 *   - the schedule hub ships no build-day Today & Tomorrow data
 *   - no Italian / IT contact details left in the schema
 *   - online booking: /book/ pages are noindex and absent from the sitemap, no Product/Offer price
 *     schema, no supplier name in the output; production builds additionally carry no booking UI,
 *     no TEST departures, no staging API and no staging-only draft product page or draft image
 *     (launching booking or publishing a draft requires an approved change here)
 *
 *   node scripts/predeploy-checks.mjs [outDir]                    production export, booking off (default)
 *   node scripts/predeploy-checks.mjs [outDir] --target=staging   Pages preview build with booking in TEST mode
 *   node scripts/predeploy-checks.mjs [outDir] --profile=booking-live
 *        production export with public booking for the approved live product(s) only (Ancient Aptera):
 *        booking UI on that page alone, its /book/ pages only, production bookings API, no staging/test
 *        references, no Turnstile test key, no other product id or draft anywhere in pages or client JS
 *   node scripts/predeploy-checks.mjs [outDir] --profile=booking-live-rehearsal
 *        the same build pointed at the staging Worker, for a Pages preview test only (never production)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { htmlRoutes } from "./lib/html-extract.mjs";
import { ALL_BOOKING_PRODUCTS, LIVE_ELIGIBLE_PRODUCTS, PRODUCTION_BOOKINGS_API, STAGING_BOOKINGS_API } from "./lib/booking-live.mjs";

const ROOT = join(import.meta.dirname, "..");
const ARGS = process.argv.slice(2);
const OUT = ARGS.find((a) => !a.startsWith("--")) ?? join(ROOT, "out");
const STAGING = ARGS.includes("--target=staging");
const PROFILE = ARGS.find((a) => a.startsWith("--profile="))?.slice("--profile=".length) ?? "off";
if (!["off", "booking-live", "booking-live-rehearsal"].includes(PROFILE) || (STAGING && PROFILE !== "off")) {
  console.error(`Unknown or conflicting profile "${PROFILE}" (use off, booking-live or booking-live-rehearsal; not with --target=staging).`);
  process.exit(2);
}
const LIVE = PROFILE !== "off";
const REHEARSAL = PROFILE === "booking-live-rehearsal";
const PROD_ENDPOINT = "https://wowatour-enquiries.dark-violet-8d91.workers.dev/v1/enquiries";

/** Staging-only draft product pages (never in production, never in the sitemap or enquiry options). */
const DRAFT_ROUTES = ["/shore-excursions/falassarna-beach-honey-olive-oil-wine/"];
const BOOKING_PRODUCT_IDS = ["ancient-aptera-chania-old-town", "agia-triada-prophet-elias-old-town", "falassarna-honey-olive-oil-wine"];
const TEST_DEPARTURE_ID = /TEST-(?:[A-Z]{3}-)?20\d\d-\d\d-\d\d/;

const results = [];
const check = (ok, msg) => results.push({ ok, msg });
function textFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return textFiles(p);
    return /\.(html|txt|js|json|xml)$/.test(e.name) ? [p] : [];
  });
}
const read = (rel) => readFileSync(join(OUT, rel), "utf8");

if (!existsSync(OUT)) {
  console.error(`No export at ${OUT}; run npm run build first.`);
  process.exit(1);
}
const routes = htmlRoutes(OUT);

// pages.dev noindex
const headers = existsSync(join(OUT, "_headers")) ? read("_headers") : "";
const rules = headers.split(/\n(?=\S)/).map((block) => block.trim()).filter((b) => b && !b.startsWith("#"));
const noindexHosts = rules.filter((r) => /X-Robots-Tag:\s*noindex/i.test(r)).map((r) => r.split("\n")[0].trim());
check(
  noindexHosts.includes("https://:project.pages.dev/*") && noindexHosts.includes("https://:version.:project.pages.dev/*"),
  "_headers: X-Robots-Tag noindex for *.pages.dev and *.<project>.pages.dev",
);
check(noindexHosts.every((h) => h.includes(".pages.dev/")), "_headers: no noindex rule for the custom domains or paths");

// enquiry form
const enquire = read("enquire/index.html");
const form = enquire.match(/<form[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
check(form && !/mailto:/i.test(form.match(/<form[^>]*>/)[0]) && /method="post"/.test(form), "/enquire/: form has no mailto action and uses method=post");
const names = [...form.matchAll(/<(?:input|textarea|select)[^>]*\sname="([^"]+)"/g)].map((m) => m[1]);
for (const field of ["name", "email", "productRef", "message", "website"]) check(names.includes(field), `/enquire/: field "${field}" is named and submitted`);
const excursionRoutes = [...routes.keys()].filter((r) => /^\/shore-excursions\/[^/]+\/$/.test(r) && !DRAFT_ROUTES.includes(r));
const optionValues = [...form.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
const slugs = excursionRoutes.map((r) => r.split("/")[2]).sort();
check(
  JSON.stringify(optionValues.filter(Boolean).sort()) === JSON.stringify(slugs) && optionValues[0] === "",
  `/enquire/: excursion options are the general option plus all ${slugs.length} excursions`,
);
check(/<meta name="robots" content="index, follow"\/>/.test(enquire) && enquire.includes('<link rel="canonical" href="https://chaniashoreexcursions.com/enquire/"/>'), "/enquire/: canonical /enquire/, index, follow");
const chunkDir = join(OUT, "_next/static/chunks");
const js = readdirSync(chunkDir).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(chunkDir, f), "utf8")).join("\n");
if (STAGING || REHEARSAL) {
  check(!js.includes(PROD_ENDPOINT) && !js.includes("wowatour-enquiries."), `${REHEARSAL ? "rehearsal" : "staging"}: client JS never references the production enquiry endpoint`);
} else {
  check(js.includes(PROD_ENDPOINT), "client JS posts to the production enquiry endpoint");
}
check(!/https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)[:/]/.test(js) && !/enquiries\.test\//.test(js), "client JS contains no loopback or test endpoint");
check(/"chania"/.test(js), 'client JS sends siteId "chania"');

// excursion pages
for (const route of excursionRoutes) {
  const html = read(route.slice(1) + "index.html");
  const slug = route.split("/")[2];
  const section = html.match(/Related guides<\/h2>([\s\S]*?)<\/div><\/div>/)?.[1] ?? "";
  const links = [...section.matchAll(/class="nav-card" href="([^"]+)"/g)].map((m) => m[1]);
  check(links.length > 0 && links.every((h) => routes.has(h)), `${route}: ${links.length} related guide link(s), all to existing pages`);
  check(html.includes(`href="/enquire/?tour=${slug}"`), `${route}: enquiry link carries ?tour=${slug}`);
}
check(read("shore-excursions/ancient-aptera-excursion/index.html").includes('class="nav-card" href="/ancient-aptera/"'), "Ancient Aptera excursion links to /ancient-aptera/");

// schedule hub
const hub = read("ship-schedules/chania/index.html");
check(hub.includes('data-today-tomorrow="pending"') && !/Today&#x27;s Ships|Tomorrow&#x27;s Ships/.test(hub), "/ship-schedules/chania/: Today & Tomorrow computed in the browser, no build-day data in HTML");

// schema
const italian = [...routes].filter(([, f]) => /Italian|"areaServed":"IT"/.test(readFileSync(f, "utf8"))).map(([r]) => r);
check(italian.length === 0, `no Italian / areaServed IT in any page${italian.length ? `: ${italian.join(", ")}` : ""}`);

// online booking
const APTERA_HTML = read("shore-excursions/ancient-aptera-excursion/index.html");
const bookRoutes = [...routes.keys()].filter((r) => r.startsWith("/book/"));
for (const route of bookRoutes) {
  const html = read(route.slice(1) + "index.html");
  check(/<meta name="robots" content="noindex, nofollow"\/>/.test(html), `${route}: robots noindex, nofollow`);
}
const sitemap = existsSync(join(OUT, "sitemap.xml")) ? read("sitemap.xml") : "";
check(sitemap.includes("<loc>") && !/<loc>[^<]*\/book\//.test(sitemap), "sitemap.xml: no /book/ URLs");
const requestRoutes = [...routes.keys()].filter((r) => r.startsWith("/request/"));
for (const route of requestRoutes) {
  const html = read(route.slice(1) + "index.html");
  check(/<meta name="robots" content="noindex, nofollow"\/>/.test(html), `${route}: robots noindex, nofollow`);
  check(!/stripe|checkout\.stripe|card number|Book now/i.test(html), `${route}: request page does not open checkout`);
  check(/Nothing is charged on this form/.test(html), `${route}: request page states that nothing is charged`);
  check(html.includes('data-testid="personalised-request"'), `${route}: personalised request panel present`);
  check(!sitemap.includes(route), `sitemap.xml: ${route} not listed`);
}
const allHtml = [...routes.values()].map((f) => readFileSync(f, "utf8"));
const priceSchema = allHtml.filter((h) => /"@type":"(Product|Offer|AggregateOffer)"/.test(h)).length;
check(priceSchema === 0, "no Product / Offer schema with prices on any page");
// Supplier names live only in a gitignored denylist (this repository is public).
const DENYLIST = join(ROOT, "config/private/output-denylist.txt");
const denied = existsSync(DENYLIST)
  ? readFileSync(DENYLIST, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  : [];
const commercialKeys = /supplierReferenceNotes|pendingCommercialRules|priceApproval/;
const leaks = [...allHtml, js].some((h) => commercialKeys.test(h) || denied.some((term) => h.toLowerCase().includes(term.toLowerCase())));
check(!leaks, `no supplier commercial notes${denied.length ? ` or denylisted supplier names (${denied.length})` : ""} in pages or client JS`);
for (const route of DRAFT_ROUTES) check(!sitemap.includes(route), `sitemap.xml: draft ${route} not listed`);
const draftLinks = [...routes]
  .filter(([r]) => !DRAFT_ROUTES.includes(r) && !r.startsWith("/book/"))
  .filter(([, f]) => DRAFT_ROUTES.some((d) => readFileSync(f, "utf8").includes(`href="${d}"`) || readFileSync(f, "utf8").includes(`href="${d.slice(0, -1)}"`)))
  .map(([r]) => r);
check(draftLinks.length === 0, `no published page links to a draft product page${draftLinks.length ? `: ${draftLinks.join(", ")}` : ""}`);
if (STAGING) {
  const AGIA_HTML = read("shore-excursions/agia-triada-monastery-and-chania/index.html");
  check(APTERA_HTML.includes('data-booking-module="panel"') && APTERA_HTML.includes('data-booking-module="cta"'), "staging: Aptera page carries the booking panel and Book now link");
  check(AGIA_HTML.includes('data-booking-module="panel"') && AGIA_HTML.includes('data-booking-module="cta"'), "staging: Agia Triada page carries the booking panel and Book now link");
  for (const id of BOOKING_PRODUCT_IDS) {
    check(bookRoutes.includes(`/book/${id}/`) && bookRoutes.includes(`/book/${id}/received/`), `staging: /book/${id}/ booking and received pages exported`);
  }
  for (const route of DRAFT_ROUTES) {
    const exists = routes.has(route);
    const html = exists ? read(route.slice(1) + "index.html") : "";
    check(exists && /<meta name="robots" content="noindex, nofollow"\/>/.test(html) && html.includes('data-testid="draft-banner"'), `staging: draft ${route} exported, noindex, nofollow, with the draft banner`);
  }
} else if (LIVE) {
  const label = REHEARSAL ? "booking-live rehearsal" : "booking-live";
  const liveIds = LIVE_ELIGIBLE_PRODUCTS;
  const APTERA_ROUTE = "/shore-excursions/ancient-aptera-excursion/";
  const withModule = [...routes].filter(([, f]) => readFileSync(f, "utf8").includes("data-booking-module")).map(([r]) => r).filter((r) => !r.startsWith("/book/"));
  check(APTERA_HTML.includes('data-booking-module="panel"') && APTERA_HTML.includes('data-booking-module="cta"'), `${label}: Aptera page carries the booking panel and Book now link`);
  check(withModule.length === 1 && withModule[0] === APTERA_ROUTE, `${label}: booking UI on the Aptera page only${withModule.length !== 1 ? ` (found on: ${withModule.join(", ")})` : ""}`);
  const expectedBook = liveIds.flatMap((id) => [`/book/${id}/`, `/book/${id}/received/`]).sort();
  check(JSON.stringify([...bookRoutes].sort()) === JSON.stringify(expectedBook), `${label}: /book/ pages are exactly ${expectedBook.join(", ")}`);
  const otherIds = ALL_BOOKING_PRODUCTS.filter((id) => !liveIds.includes(id));
  const exported = textFiles(OUT).map((f) => readFileSync(f, "utf8"));
  check(otherIds.every((id) => exported.every((h) => !h.includes(id))), `${label}: non-live product ids (${otherIds.join(", ")}) appear in no exported file (pages, RSC payloads, client JS)`);
  check(!TEST_DEPARTURE_ID.test(js) && allHtml.every((h) => !TEST_DEPARTURE_ID.test(h)), `${label}: no TEST departures in pages or client JS`);
  check(!/ALLOW_NON_PRODUCTION|STAGING_TEST_DEPARTURES|Stripe TEST|test mode/i.test(js), `${label}: client JS carries no test-mode switches or banners`);
  check(!/sk_(live|test)_|rk_(live|test)_|whsec_|pk_test_/.test(js) && allHtml.every((h) => !/sk_(live|test)_|rk_(live|test)_|whsec_/.test(h)), `${label}: no Stripe secret, restricted or webhook keys in pages or client JS`);
  if (REHEARSAL) {
    check(js.includes(STAGING_BOOKINGS_API), `${label}: client JS calls the staging bookings Worker (${STAGING_BOOKINGS_API})`);
    check(!js.includes(PRODUCTION_BOOKINGS_API), `${label}: client JS does not call the production bookings Worker`);
  } else {
    check(js.includes(PRODUCTION_BOOKINGS_API), `${label}: client JS calls the production bookings Worker (${PRODUCTION_BOOKINGS_API})`);
    check(!/chania-bookings-staging|workers\.dev\/api\/bookings|aptera-booking-staging/.test(js) && allHtml.every((h) => !/chania-bookings-staging|aptera-booking-staging/.test(h)), `${label}: no staging Worker or preview references in pages or client JS`);
    check(!/[123]x0{20}A[AB]/.test(js) && allHtml.every((h) => !/[123]x0{20}A[AB]/.test(h)), `${label}: no Cloudflare Turnstile TEST site key`);
  }
  const draftSlugs = DRAFT_ROUTES.map((r) => r.split("/")[2]);
  check(DRAFT_ROUTES.every((r) => !routes.has(r)), `${label}: no staging-only draft product page exported`);
  check(!existsSync(join(OUT, "images/drafts")), `${label}: no draft images exported`);
  check(allHtml.every((h) => draftSlugs.every((d) => !h.includes(d))) && draftSlugs.every((d) => !js.includes(d)), `${label}: draft product slugs appear in no page or client JS`);
  check(!allHtml.some((h) => h.includes('data-testid="draft-banner"')), `${label}: no draft banner on any page`);
} else {
  check(allHtml.every((h) => !h.includes("data-booking-module")), "production: no booking UI on any page (booking runtime off)");
  check(bookRoutes.length === 0, "production: no /book/ pages exported (booking runtime off)");
  check(!TEST_DEPARTURE_ID.test(js) && allHtml.every((h) => !TEST_DEPARTURE_ID.test(h)), "production: no TEST departures in pages or client JS");
  check(!/chania-bookings-staging|ALLOW_NON_PRODUCTION/.test(js), "production: client JS has no staging bookings API");
  const draftSlugs = DRAFT_ROUTES.map((r) => r.split("/")[2]);
  check(DRAFT_ROUTES.every((r) => !routes.has(r)), "production: no staging-only draft product page exported");
  check(!existsSync(join(OUT, "images/drafts")), "production: no draft images exported");
  check(allHtml.every((h) => draftSlugs.every((d) => !h.includes(d))) && draftSlugs.every((d) => !js.includes(d)), "production: draft product slugs appear in no page or client JS");
}

for (const r of results) console.log(`[${r.ok ? "PASS" : "FAIL"}] ${r.msg}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
