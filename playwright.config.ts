import { defineConfig, devices } from "@playwright/test";

/**
 * Booking end-to-end tests. They pay real Stripe TEST checkouts, so they only ever run against a
 * staging preview or localhost:
 *
 *   E2E_BASE_URL=https://aptera-booking-staging.chania-shore-excursions.pages.dev npx playwright test
 */
const baseURL = process.env.E2E_BASE_URL ?? "";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$|^https:\/\/[a-z0-9-]*staging[a-z0-9-]*\.chania-shore-excursions\.pages\.dev$/.test(baseURL)) {
  throw new Error("E2E_BASE_URL must be localhost or a *staging* Pages preview (never production).");
}

const viewports = {
  desktop: { width: 1366, height: 900 },
  "390x844": { width: 390, height: 844 },
  "412x915": { width: 412, height: 915 },
} as const;

const browsers = {
  chromium: devices["Desktop Chrome"],
  webkit: devices["Desktop Safari"],
  firefox: devices["Desktop Firefox"],
} as const;

/** E2E_PROFILE=booking-live runs only the booking-live rehearsal spec; the default runs the staging (test) specs. */
const bookingLive = process.env.E2E_PROFILE === "booking-live";

export default defineConfig({
  testDir: "e2e",
  ...(bookingLive ? { testMatch: "booking-live.spec.ts" } : { testIgnore: "booking-live.spec.ts" }),
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 3,
  retries: 0,
  reporter: [["list"], ["json", { outputFile: process.env.E2E_REPORT ?? "/tmp/chania-aptera-booking/e2e-report.json" }]],
  use: { baseURL, actionTimeout: 30_000, navigationTimeout: 45_000, trace: "retain-on-failure", screenshot: "only-on-failure", locale: "en-GB" },
  outputDir: "/tmp/chania-aptera-booking/playwright-artifacts",
  projects: Object.entries(browsers).flatMap(([browser, device]) =>
    Object.entries(viewports).map(([vp, viewport]) => ({
      name: `${browser}-${vp}`,
      use: {
        ...device,
        viewport,
        hasTouch: vp !== "desktop" && browser !== "firefox",
      },
    })),
  ),
});
