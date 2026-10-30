import { appendFileSync, mkdirSync } from "node:fs";
import { expect, test, type Frame, type Page, type TestInfo } from "@playwright/test";

const SHOTS = process.env.E2E_SCREENSHOTS ?? "/tmp/chania-aptera-booking/screenshots";
const LOG = process.env.E2E_BOOKING_LOG ?? "/tmp/chania-aptera-booking/e2e-bookings.jsonl";
const SEO_PAGE = "/shore-excursions/ancient-aptera-excursion/";
const BOOK_PAGE = "/book/ancient-aptera-chania-old-town/";
mkdirSync(SHOTS, { recursive: true });

const CARDS = {
  success: "4242424242424242",
  declined: "4000000000000002",
  threeDS: "4000002500003155",
} as const;

async function shot(page: Page, info: TestInfo, step: string) {
  await page.screenshot({ path: `${SHOTS}/${info.project.name}--${step}.png`, fullPage: false, animations: "disabled" });
}

function record(info: TestInfo, data: Record<string, unknown>) {
  appendFileSync(LOG, JSON.stringify({ project: info.project.name, at: new Date().toISOString(), ...data }) + "\n");
}

const isDesktop = (info: TestInfo) => info.project.name.endsWith("-desktop");
const browserOf = (info: TestInfo) => info.project.name.split("-")[0];

/** Spread paid seats over the two 12-seat TEST departures so the matrix never sells out. */
function happyDeparture(info: TestInfo): string {
  const b = browserOf(info);
  if (b === "chromium") return "TEST-2027-06-02-B";
  if (b === "webkit") return "TEST-2027-10-06-D";
  return isDesktop(info) ? "TEST-2027-06-02-B" : "TEST-2027-10-06-D";
}

async function fillBookingForm(page: Page, info: TestInfo, opts: { departure: string; child?: boolean; tag: string }) {
  await expect(page.getByTestId("test-banner")).toBeVisible();
  await page.getByTestId(`departure-${opts.departure}`).click();
  await page.getByTestId("adults-minus").click();
  await expect(page.getByTestId("adults-count")).toHaveText("1");
  if (opts.child) {
    await page.getByTestId("children-plus").click();
    await page.getByTestId("child-age-0").selectOption("7");
  }
  const who = `${info.project.name}-${opts.tag}`;
  await page.getByTestId("lead-name").fill(`E2E Test ${who}`);
  await page.getByTestId("lead-email").fill(`e2e+${who}@example.com`);
  await page.getByTestId("lead-phone").fill("+44 7700 900123");
  await page.getByTestId("ack-request").check();
  await page.getByTestId("ack-minimum").check();
  await page.getByTestId("ack-admission").check();
  await expect(page.getByTestId("total")).toContainText("€");
}

async function goToStripe(page: Page) {
  await page.getByTestId("pay-button").click();
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 45_000 });
  await page.locator("#cardNumber").waitFor({ timeout: 45_000 });
}

async function payWithCard(page: Page, card: string) {
  await page.locator("#cardNumber").fill(card);
  await page.locator("#cardExpiry").fill("12 / 34");
  await page.locator("#cardCvc").fill("123");
  const name = page.locator("#billingName");
  if (await name.isVisible().catch(() => false)) await name.fill("E2E Test Cardholder");
  const country = page.locator("#billingCountry");
  if (await country.isVisible().catch(() => false)) await country.selectOption("GB");
  const postal = page.locator("#billingPostalCode");
  if (await postal.isVisible().catch(() => false)) await postal.fill("SW1A 1AA");
  await page.locator('[data-testid="hosted-payment-submit-button"], button.SubmitButton').first().click();
}

/** Stripe's test 3DS challenge sits in nested iframes; find the frame with the authorise button. */
async function complete3DS(page: Page) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    for (const frame of page.frames() as Frame[]) {
      const button = frame.locator("#test-source-authorize-3ds").or(frame.getByRole("button", { name: /^complete$/i }));
      if (await button.first().isVisible().catch(() => false)) {
        await button.first().click();
        if (await page.waitForURL(/\/received\//, { timeout: 15_000 }).then(() => true).catch(() => false)) return;
      }
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("3DS challenge did not appear");
}

async function expectReceived(page: Page, info: TestInfo, scenario: string, departure: string) {
  await page.waitForURL(/\/book\/ancient-aptera-chania-old-town\/received\/\?session_id=cs_test_/, { timeout: 90_000 });
  await expect(page.getByTestId("received-ok")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("received-ok")).toContainText(/not yet confirmed/i);
  const reference = (await page.getByTestId("received-reference").textContent())?.trim();
  const sessionId = new URL(page.url()).searchParams.get("session_id");
  record(info, { scenario, departure, reference, sessionId, url: page.url().replace(/session_id=[^&]+/, "session_id=…") });
  return { reference, sessionId };
}

test.describe("Aptera booking — staging", () => {
  test("SEO page shows the booking module and Book now links to the noindex flow", async ({ page }, info) => {
    await page.goto(`${SEO_PAGE}?utm_source=e2e&utm_medium=test&utm_campaign=aptera`);
    await expect(page.locator("h1")).toBeVisible();
    await expect(page.locator('[data-booking-module="panel"]')).toBeVisible();
    await shot(page, info, "01-seo-page");
    await page.locator('[data-booking-module="panel"]').scrollIntoViewIfNeeded();
    await shot(page, info, "02-booking-module");
    const cta = page.locator('[data-booking-module="cta"] a').first();
    await expect(cta).toHaveText(/book now/i);
    await expect(page.locator('main a[href*="/enquire"]').filter({ hasText: /enquire \/ book|register interest/i }).first()).toBeVisible();
    await cta.click();
    await page.waitForURL(/\/book\/ancient-aptera-chania-old-town\/\?.*utm_source=e2e/);
    const robots = await page.locator('meta[name="robots"]').getAttribute("content");
    expect(robots).toMatch(/noindex/);
    await expect(page.getByTestId("departure-list")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const header = document.querySelector("header")!.getBoundingClientRect();
          const h1 = document.querySelector("h1")!.getBoundingClientRect();
          return h1.top >= header.bottom;
        }),
      )
      .toBe(true);
    await shot(page, info, "03-book-page");
  });

  test("closed departures are shown but cannot be booked", async ({ page }, info) => {
    await page.goto(BOOK_PAGE);
    await expect(page.getByTestId("departure-list")).toBeVisible();
    await expect(page.getByTestId("departure-TEST-2027-05-11-TUESDAY")).toBeDisabled();
    await expect(page.getByTestId("departure-TEST-2026-10-31-CUTOFF")).toBeDisabled();
    await expect(page.getByTestId("departure-APT-2027-05-12")).toBeDisabled();
    // Minivan-only departures stop at 6; a confirmed Sprinter allows up to 10. Parallel runs hold
    // seats, so each cap is min(vehicle seats, seats left now).
    for (const [id, vehicleSeats, step] of [
      ["TEST-2027-09-15-C", 6, "04-max-six-seats"],
      ["TEST-2027-10-06-D", 10, "04b-max-ten-seats"],
    ] as const) {
      const dep = page.getByTestId(`departure-${id}`);
      await dep.click();
      const left = Number((await dep.innerText()).match(/\b(\d{1,2})(?: seats?)? left/)?.[1] ?? vehicleSeats);
      const cap = Math.min(vehicleSeats, left);
      for (let i = 0; i < 12 && (await page.getByTestId("adults-plus").isEnabled()); i++) {
        await page.getByTestId("adults-plus").click();
      }
      await expect(page.getByTestId("adults-count")).toHaveText(String(cap));
      await expect(page.getByTestId("adults-plus")).toBeDisabled();
      await expect(page.getByTestId("infants-plus")).toBeDisabled();
      await expect(page.getByTestId("price-breakdown")).toContainText("€154");
      await expect(page.getByTestId("total")).toContainText(`€${(154 * cap).toLocaleString("en-GB")}`);
      await shot(page, info, step);
      for (let i = 0; i < 12 && (await page.getByTestId("adults-minus").isEnabled()); i++) {
        await page.getByTestId("adults-minus").click();
      }
    }
  });

  test("pays with 4242 in Stripe test checkout and returns to an unconfirmed receipt", async ({ page }, info) => {
    const departure = happyDeparture(info);
    await page.goto(`${BOOK_PAGE}?utm_source=e2e&utm_campaign=matrix`);
    await fillBookingForm(page, info, { departure, child: isDesktop(info), tag: "paid" });
    await shot(page, info, "05-form-filled");
    await goToStripe(page);
    await shot(page, info, "06-stripe-checkout");
    await payWithCard(page, CARDS.success);
    const { reference } = await expectReceived(page, info, "paid_4242", departure);
    expect(reference).toMatch(/\S+/);
    expect(page.url()).toContain("utm_source=e2e");
    await shot(page, info, "07-received");
  });

  test("declined card shows Stripe's error and the customer can come back", async ({ page }, info) => {
    test.skip(!isDesktop(info), "card scenarios run once per browser");
    await page.goto(BOOK_PAGE);
    await fillBookingForm(page, info, { departure: "TEST-2027-05-12-A", tag: "declined" });
    await goToStripe(page);
    await payWithCard(page, CARDS.declined);
    await expect(page.getByText(/declined/i).first()).toBeVisible({ timeout: 45_000 });
    await shot(page, info, "08-declined");
    record(info, { scenario: "declined_0002", departure: "TEST-2027-05-12-A", stripeUrl: page.url().split("#")[0] });
    await page.goBack();
    await page.waitForURL(/\/book\/ancient-aptera-chania-old-town\//, { timeout: 45_000 });
    await shot(page, info, "09-back-after-decline");
  });

  test("3DS card completes the challenge and returns to the receipt", async ({ page }, info) => {
    test.skip(!isDesktop(info), "card scenarios run once per browser");
    await page.goto(BOOK_PAGE);
    await fillBookingForm(page, info, { departure: "TEST-2027-09-15-C", tag: "3ds" });
    await goToStripe(page);
    await payWithCard(page, CARDS.threeDS);
    await complete3DS(page);
    await expectReceived(page, info, "paid_3ds_3155", "TEST-2027-09-15-C");
    await shot(page, info, "10-received-after-3ds");
  });

  test("cancelling at Stripe returns to the booking page with a cancelled notice", async ({ page }, info) => {
    test.skip(!isDesktop(info), "runs once per browser");
    await page.goto(BOOK_PAGE);
    await fillBookingForm(page, info, { departure: "TEST-2027-05-12-A", tag: "cancelled" });
    await goToStripe(page);
    const back = page.locator('a[href*="checkout=cancelled"], [data-testid="business-link"]').first();
    await back.click();
    await page.waitForURL(/checkout=cancelled/, { timeout: 45_000 });
    await expect(page.getByTestId("cancelled-banner")).toBeVisible();
    await shot(page, info, "11-cancelled");
    record(info, { scenario: "cancelled_at_stripe", departure: "TEST-2027-05-12-A" });
  });
});
