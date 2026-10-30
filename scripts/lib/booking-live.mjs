/**
 * Booking-live build gate: the only way to build the site with public online booking and real payments.
 *
 * A live build needs ALL of:
 *   NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME=live
 *   NEXT_PUBLIC_BOOKINGS_API_URL=<the production bookings Worker URL below>
 *   CHANIA_BOOKING_LIVE_PRODUCTS=<comma list; today only the Ancient Aptera product is eligible>
 *   CHANIA_BOOKING_LIVE_APPROVAL_FILE=<owner approval JSON, kept in gitignored config/private/ or outside the repo>
 *
 * The approval file (see config/booking-live-approval.example.json) carries the owner's exact approval
 * phrase, who approved and when, a short expiry, the products and the API URL; every field must match the
 * build environment. A rehearsal (CHANIA_BOOKING_LIVE_REHEARSAL=1 plus `"rehearsal": true` in the file) may
 * point a live build at the STAGING Worker for a Pages preview test only; production checks refuse it.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const PRODUCTION_BOOKINGS_API = "https://bookings.chaniashoreexcursions.com";
export const STAGING_BOOKINGS_API = "https://chania-bookings-staging.dark-violet-8d91.workers.dev";

/** Products a live build may sell. Adding one is an owner decision and a reviewed code change. */
export const LIVE_ELIGIBLE_PRODUCTS = ["ancient-aptera-chania-old-town"];
/** Every online-booking product id, for output checks (non-live ones must not appear in a live build). */
export const ALL_BOOKING_PRODUCTS = ["ancient-aptera-chania-old-town", "agia-triada-prophet-elias-old-town", "falassarna-honey-olive-oil-wine"];

export const APPROVAL_PHRASE = "I approve public online booking with real payments for Ancient Aptera & Chania Old Town";
export const MAX_APPROVAL_DAYS = 14;

/** Cloudflare's published Turnstile test site keys (always pass / always block / force challenge). */
export const TURNSTILE_TEST_SITE_KEY = /^[123]x0{20}A[AB]$/;

const trimSlash = (s) => (s ?? "").trim().replace(/\/+$/, "");

export function liveProductIds(env = process.env) {
  return (env.CHANIA_BOOKING_LIVE_PRODUCTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Validates a live build's environment and approval file. Returns { ok, errors, rehearsal, products }.
 * `readFile` and `now` are injectable for tests.
 */
export function checkLiveBuild(env = process.env, { root = process.cwd(), readFile = (p) => readFileSync(p, "utf8"), now = new Date() } = {}) {
  const errors = [];
  const rehearsal = env.CHANIA_BOOKING_LIVE_REHEARSAL === "1";
  const api = trimSlash(env.NEXT_PUBLIC_BOOKINGS_API_URL);
  const products = liveProductIds(env);

  if (env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME !== "live") errors.push("NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME must be live");
  if (env.ALLOW_NON_PRODUCTION_BOOKING_BUILD === "1") errors.push("ALLOW_NON_PRODUCTION_BOOKING_BUILD must not be set for a live build");

  if (!products.length) errors.push("CHANIA_BOOKING_LIVE_PRODUCTS is empty: name the product(s) approved for public booking");
  for (const id of products) {
    if (!LIVE_ELIGIBLE_PRODUCTS.includes(id)) errors.push(`product "${id}" is not eligible for a live build (eligible: ${LIVE_ELIGIBLE_PRODUCTS.join(", ")})`);
  }

  if (rehearsal) {
    if (api !== STAGING_BOOKINGS_API) errors.push(`a rehearsal build must use the staging Worker (${STAGING_BOOKINGS_API}), got "${api}"`);
  } else if (api !== PRODUCTION_BOOKINGS_API) {
    errors.push(`NEXT_PUBLIC_BOOKINGS_API_URL must be the production bookings Worker ${PRODUCTION_BOOKINGS_API} (got "${api}")`);
  }

  const siteKey = (env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "").trim();
  if (!rehearsal && TURNSTILE_TEST_SITE_KEY.test(siteKey)) errors.push("NEXT_PUBLIC_TURNSTILE_SITE_KEY is a Cloudflare TEST key; use the production widget key or leave it empty");

  const file = (env.CHANIA_BOOKING_LIVE_APPROVAL_FILE ?? "").trim();
  if (!file) {
    errors.push("CHANIA_BOOKING_LIVE_APPROVAL_FILE is not set (owner approval file required)");
    return { ok: false, errors, rehearsal, products };
  }
  const abs = isAbsolute(file) ? file : resolve(root, file);
  const rel = relative(root, abs);
  const insideRepo = !rel.startsWith("..") && !isAbsolute(rel);
  if (insideRepo && !rel.startsWith(join("config", "private") + "/")) {
    errors.push("the approval file must live in gitignored config/private/ or outside the repository (never committed)");
  }

  let approval;
  try {
    approval = JSON.parse(readFile(abs));
  } catch (err) {
    errors.push(`approval file unreadable: ${err.message}`);
    return { ok: false, errors, rehearsal, products };
  }

  if (approval.approval !== "chania-booking-live") errors.push('approval file: "approval" must be "chania-booking-live"');
  if (approval.phrase !== APPROVAL_PHRASE) errors.push("approval file: phrase does not match the required owner approval phrase exactly");
  if (typeof approval.approvedBy !== "string" || !approval.approvedBy.trim()) errors.push("approval file: approvedBy is required");
  const approvedAt = Date.parse(approval.approvedAt ?? "");
  const expiresAt = Date.parse(approval.expiresAt ?? "");
  if (Number.isNaN(approvedAt)) errors.push("approval file: approvedAt must be an ISO date-time");
  else if (approvedAt > now.getTime() + 5 * 60_000) errors.push("approval file: approvedAt is in the future");
  if (Number.isNaN(expiresAt)) errors.push("approval file: expiresAt must be an ISO date-time");
  else {
    if (expiresAt <= now.getTime()) errors.push("approval file: approval has expired");
    if (!Number.isNaN(approvedAt) && expiresAt - approvedAt > MAX_APPROVAL_DAYS * 86_400_000) errors.push(`approval file: expiresAt is more than ${MAX_APPROVAL_DAYS} days after approvedAt`);
  }
  const approvedProducts = Array.isArray(approval.products) ? [...approval.products].sort() : [];
  if (JSON.stringify(approvedProducts) !== JSON.stringify([...products].sort())) errors.push("approval file: products do not match CHANIA_BOOKING_LIVE_PRODUCTS");
  if (trimSlash(approval.bookingsApiUrl) !== api) errors.push("approval file: bookingsApiUrl does not match NEXT_PUBLIC_BOOKINGS_API_URL");
  if (rehearsal && approval.rehearsal !== true) errors.push('CHANIA_BOOKING_LIVE_REHEARSAL=1 needs "rehearsal": true in the approval file');
  if (!rehearsal && approval.rehearsal === true) errors.push("a rehearsal approval file cannot authorise a production live build");

  return { ok: errors.length === 0, errors, rehearsal, products };
}
