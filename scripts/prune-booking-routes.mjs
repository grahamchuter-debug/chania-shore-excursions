#!/usr/bin/env node
/**
 * Post-build: `output: export` cannot skip a route, so pages that must not ship are built and then
 * pruned here.
 *   - runtime off (the production default): remove every /book/ page and the staging-only draft product
 *     pages (and their draft images), so production output has exactly the live route set;
 *   - runtime live: remove the draft product pages, draft images and the /book/ pages of every product
 *     not approved in CHANIA_BOOKING_LIVE_PRODUCTS (only the approved product's booking pages remain);
 *   - runtime test (staging preview): keep everything.
 *
 * Fails if any remaining page still links to a pruned route.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ALL_BOOKING_PRODUCTS, liveProductIds } from "./lib/booking-live.mjs";

const OUT = join(process.cwd(), "out");
const runtime = (process.env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME ?? "off").trim() || "off";

if (runtime === "test") {
  console.log(`prune-booking-routes: runtime "${runtime}", keeping /book/ pages.`);
  process.exit(0);
}

/** Staging-only draft product pages; publishing one is an owner decision. */
const DRAFT_ROUTES = ["/shore-excursions/falassarna-beach-honey-olive-oil-wine/"];
const live = runtime === "live" ? liveProductIds() : [];
const prunedBookRoutes = runtime === "live" ? ALL_BOOKING_PRODUCTS.filter((id) => !live.includes(id)).map((id) => `/book/${id}/`) : ["/book/"];
const PRUNE_DIRS = [...prunedBookRoutes, "/images/drafts/", ...DRAFT_ROUTES].map((r) => r.replace(/^\/|\/$/g, ""));

for (const dir of PRUNE_DIRS) {
  const p = join(OUT, dir);
  if (existsSync(p)) rmSync(p, { recursive: true });
}

function* htmlFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* htmlFiles(p);
    else if (name.endsWith(".html")) yield p;
  }
}

const linking = [];
for (const file of htmlFiles(OUT)) {
  const html = readFileSync(file, "utf8");
  for (const route of [...prunedBookRoutes, ...DRAFT_ROUTES]) {
    if (html.includes(`href="${route}`) || html.includes(`href="${route.slice(0, -1)}"`)) linking.push(`${file.slice(OUT.length)} -> ${route}`);
  }
}
if (linking.length) {
  console.error(`prune-booking-routes: pages still link to pruned routes: ${linking.join(", ")}`);
  process.exit(1);
}
console.log(
  runtime === "live"
    ? `prune-booking-routes: booking runtime live (${live.join(", ")}): non-approved /book/ pages, draft product pages and draft images removed from out/.`
    : "prune-booking-routes: booking runtime off, /book/ pages, draft product pages and draft images removed from out/.",
);
