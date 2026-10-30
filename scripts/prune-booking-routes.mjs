#!/usr/bin/env node
/**
 * Post-build: when the booking runtime is off (the production default), remove the exported
 * /book/ pages so production output has exactly the live route set. `output: export` cannot
 * skip a dynamic route, so the pages are built and then pruned here.
 *
 * Fails if any remaining page still links to /book/.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const OUT = join(process.cwd(), "out");
const runtime = (process.env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME ?? "off").trim() || "off";

if (runtime !== "off") {
  console.log(`prune-booking-routes: runtime "${runtime}", keeping /book/ pages.`);
  process.exit(0);
}

const bookDir = join(OUT, "book");
if (existsSync(bookDir)) rmSync(bookDir, { recursive: true });

function* htmlFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* htmlFiles(p);
    else if (name.endsWith(".html")) yield p;
  }
}

const linking = [];
for (const file of htmlFiles(OUT)) {
  if (/href="\/book\//.test(readFileSync(file, "utf8"))) linking.push(file.slice(OUT.length));
}
if (linking.length) {
  console.error(`prune-booking-routes: pages still link to /book/: ${linking.join(", ")}`);
  process.exit(1);
}
console.log("prune-booking-routes: booking runtime off, /book/ pages removed from out/.");
