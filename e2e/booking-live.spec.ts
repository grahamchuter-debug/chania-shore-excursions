import { expect, test } from "@playwright/test";
import { CARDS, goToStripe, isDesktop, payWithCard, record, shot } from "./helpers";
import { APTERA_DEPARTURES_2027 } from "../shared/destinations/chania-departures";

/**
 * Booking-live REHEARSAL build (scripts/staging-deploy.sh with STAGING_PROFILE=booking-live-rehearsal):
 * the production booking-live site (Ancient Aptera only, no test banner) pointed at the staging Worker,
 * which still takes Stripe TEST payments. Run with E2E_PROFILE=booking-live.
 */
const SEO_PAGE = "/shore-excursions/ancient-aptera-excursion/";
const BOOK_PAGE = "/book/ancient-aptera-chania-old-town/";
const AGIA_TRIADA_PAGE = "/shore-excursions/agia-triada-monastery-and-chania/";

test.describe("Booking-live rehearsal — Ancient Aptera only", () => {
  test("only the Aptera page carries booking; Agia Triada, Falassarna and their booking pages are absent", async ({ page, request }, info) => {
    await page.goto(SEO_PAGE);
    await expect(page.locator('[data-booking-module="panel"]')).toBeVisible();
    await expect(page.locator('[data-booking-module="cta"] a').first()).toHaveText(/book now/i);
    await shot(page, info, "live-01-aptera-page");

    await page.goto(AGIA_TRIADA_PAGE);
    await expect(page.locator("h1")).toBeVisible();
    await expect(page.locator("[data-booking-module]")).toHaveCount(0);
    await shot(page, info, "live-02-agia-triada-no-booking");

    // The branch alias can keep serving edge-cached pages of an earlier preview deployment for removed
    // paths, so absence is checked on the immutable deployment URL when it is given.
    const origin = process.env.E2E_DEPLOYMENT_URL ?? "";
    for (const path of ["/book/agia-triada-prophet-elias-old-town/", "/book/falassarna-honey-olive-oil-wine/", "/shore-excursions/falassarna-beach-honey-olive-oil-wine/"]) {
      const response = await request.get(`${origin}${path}`, { maxRedirects: 0 });
      expect(response.status(), `${origin}${path}`).toBe(404);
    }
  });

  test("booking page: no test banner, noindex, 16 real dates listed but closed, Turnstile gates the pay button", async ({ page }, info) => {
    await page.goto(`${BOOK_PAGE}?utm_source=e2e-live`);
    expect(await page.locator('meta[name="robots"]').getAttribute("content")).toMatch(/noindex/);
    await expect(page.getByTestId("departure-list")).toBeVisible();
    await expect(page.getByTestId("test-banner")).toHaveCount(0);
    for (const d of APTERA_DEPARTURES_2027) {
      await expect(page.getByTestId(`departure-${d.id}`)).toBeDisabled();
      await expect(page.getByTestId(`departure-${d.id}`)).toContainText(/not open yet/i);
    }
    await shot(page, info, "live-03-book-page");
    await page.getByTestId("departure-TEST-2027-10-06-D").click();
    await page.getByTestId("lead-name").fill(`E2E Live ${info.project.name}`);
    await page.getByTestId("lead-email").fill(`e2e+live-${info.project.name}@example.com`);
    await page.getByTestId("lead-phone").fill("+44 7700 900123");
    await page.getByTestId("ack-request").check();
    await page.getByTestId("ack-minimum").check();
    await expect(page.getByTestId("turnstile")).toBeVisible();
    await expect(page.getByTestId("pay-button")).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId("turnstile").scrollIntoViewIfNeeded();
    await shot(page, info, "live-04-turnstile-passed");
  });

  test("pays with 4242 through the live UI against the staging Worker and lands on the receipt", async ({ page }, info) => {
    test.skip(!isDesktop(info), "one payment per browser");
    await page.goto(BOOK_PAGE);
    await page.getByTestId("departure-TEST-2027-06-02-B").click();
    await page.getByTestId("adults-minus").click();
    await page.getByTestId("lead-name").fill(`E2E Live ${info.project.name}`);
    await page.getByTestId("lead-email").fill(`e2e+live-paid-${info.project.name}@example.com`);
    await page.getByTestId("lead-phone").fill("+44 7700 900123");
    await page.getByTestId("ack-request").check();
    await page.getByTestId("ack-minimum").check();
    await goToStripe(page);
    await shot(page, info, "live-05-stripe");
    await payWithCard(page, CARDS.success);
    await page.waitForURL(/\/book\/ancient-aptera-chania-old-town\/received\/\?session_id=cs_test_/, { timeout: 90_000 });
    await expect(page.getByTestId("received-ok")).toBeVisible({ timeout: 60_000 });
    const reference = (await page.getByTestId("received-reference").textContent())?.trim();
    record(info, { scenario: "live_rehearsal_paid_4242", departure: "TEST-2027-06-02-B", reference });
    await shot(page, info, "live-06-received");
  });
});
