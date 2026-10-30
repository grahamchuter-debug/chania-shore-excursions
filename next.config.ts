import type { NextConfig } from "next";
import { checkLiveBuild } from "./scripts/lib/booking-live.mjs";

/**
 * Online booking build guard. Production builds default to booking "off" (no booking UI).
 * A "test" build (Stripe TEST, staging API, TEST departures) must be requested explicitly and is
 * only for the Pages preview branch; a "live" build needs the owner approval gate in
 * scripts/lib/booking-live.mjs (production Worker URL, approved products, unexpired approval file).
 */
function assertBookingBuild(): void {
  const runtime = process.env.NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME ?? "off";
  const api = process.env.NEXT_PUBLIC_BOOKINGS_API_URL ?? "";
  if (!["off", "test", "live"].includes(runtime)) {
    throw new Error(`NEXT_PUBLIC_CHANIA_BOOKING_RUNTIME must be off, test or live (got "${runtime}").`);
  }
  if (runtime === "off") return;
  if (!api) throw new Error(`Booking runtime "${runtime}" needs NEXT_PUBLIC_BOOKINGS_API_URL.`);
  if (runtime === "test" && process.env.ALLOW_NON_PRODUCTION_BOOKING_BUILD !== "1") {
    throw new Error(
      "Refusing a TEST booking build: it bundles Stripe test mode, the staging API and TEST departures. " +
        "Set ALLOW_NON_PRODUCTION_BOOKING_BUILD=1 (scripts/staging-deploy.sh does) and deploy only to a preview branch.",
    );
  }
  if (runtime === "live") {
    const gate = checkLiveBuild(process.env);
    if (!gate.ok) {
      throw new Error(`Refusing a LIVE booking build:\n  - ${gate.errors.join("\n  - ")}`);
    }
    if (gate.rehearsal) {
      console.warn(`Booking-live REHEARSAL build against the staging Worker (products: ${gate.products.join(", ")}): Pages preview only.`);
    }
  }
}

assertBookingBuild();

const nextConfig: NextConfig = {
  output: "export",
  images: {
    unoptimized: true,
  },
  trailingSlash: true,
};

export default nextConfig;
