#!/usr/bin/env node
/**
 * Post-build: when the booking runtime is off (the production default), remove the exported
 * /book/ pages and the staging-only draft product pages (and their draft images) so production
 * output has exactly the live route set. `output: export` cannot skip a route, so the pages are
 * built and then pruned here.
 *
 * Fails if any remaining page still links to /book/ or to a draft page.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const OUT = join(process.cwd(), "out");
const runtime = (process.env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME ?? "off").trim() || "off";

if (runtime !== "off") {
  console.log(`prune-booking-routes: runtime "${runtime}", keeping /book/ pages.`);
  process.exit(0);
}

/** Staging-only draft product pages; publishing one is an owner decision. */
const DRAFT_ROUTES = ["/shore-excursions/falassarna-beach-honey-olive-oil-wine/"];
const PRUNE_DIRS = ["book", "images/drafts", ...DRAFT_ROUTES.map((r) => r.replace(/^\/|\/$/g, ""))];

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
  if (/href="\/book\//.test(html)) linking.push(`${file.slice(OUT.length)} -> /book/`);
  for (const route of DRAFT_ROUTES) if (html.includes(`href="${route}"`) || html.includes(`href="${route.slice(0, -1)}"`)) linking.push(`${file.slice(OUT.length)} -> ${route}`);
}
if (linking.length) {
  console.error(`prune-booking-routes: pages still link to pruned routes: ${linking.join(", ")}`);
  process.exit(1);
}
console.log("prune-booking-routes: booking runtime off, /book/ pages, draft product pages and draft images removed from out/.");
