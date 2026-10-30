import type { NextConfig } from "next";

/**
 * Online booking build guard. Production builds default to booking "off" (no booking UI).
 * A "test" build (Stripe TEST, staging API, TEST departures) must be requested explicitly and is
 * only for the Pages preview branch; a "live" build must point at an https, non-staging API.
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
    const insecure = !api.startsWith("https://");
    const nonProduction = /localhost|127\.0\.0\.1|staging|test/i.test(api);
    if (insecure || nonProduction) {
      throw new Error(`Refusing a LIVE booking build against a non-production API (${api}).`);
    }
    if (process.env.ALLOW_NON_PRODUCTION_BOOKING_BUILD === "1") {
      throw new Error("ALLOW_NON_PRODUCTION_BOOKING_BUILD must not be set for a live booking build.");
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
