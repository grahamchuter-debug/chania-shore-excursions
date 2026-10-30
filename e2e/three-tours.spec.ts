import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { CARDS, goToStripe, isDesktop, payWithCard, record, shot } from "./helpers";

const AGT_PAGE = "/shore-excursions/agia-triada-monastery-and-chania/";
const AGT_BOOK = "/book/agia-triada-prophet-elias-old-town/";
const FAL_PAGE = "/shore-excursions/falassarna-beach-honey-olive-oil-wine/";
const FAL_BOOK = "/book/falassarna-honey-olive-oil-wine/";

async function robots(page: Page) {
  return page.locator('meta[name="robots"]').getAttribute("content");
}

async function fillLead(page: Page, info: TestInfo, tag: string) {
  const who = `${info.project.name}-${tag}`;
  await page.getByTestId("lead-name").fill(`E2E Test ${who}`);
  await page.getByTestId("lead-email").fill(`e2e+${who}@example.com`);
  await page.getByTestId("lead-phone").fill("+44 7700 900123");
  await page.getByTestId("ack-request").check();
  await page.getByTestId("ack-minimum").check();
}

test.describe("Agia Triada booking — staging", () => {
  test("module sits below the fold on the protected page and Book now opens the noindex flow", async ({ page }, info) => {
    await page.goto(AGT_PAGE);
    await expect(page.locator("h1")).toBeVisible();
    const panel = page.locator('[data-booking-module="panel"]');
    await expect(panel).toHaveCount(1);
    const panelTop = await panel.evaluate((el) => el.getBoundingClientRect().top);
    expect(panelTop).toBeGreaterThan(page.viewportSize()!.height);
    await panel.scrollIntoViewIfNeeded();
    await expect(panel).toContainText(/Prophet Elias/);
    await shot(page, info, "20-agt-module");
    await page.locator('[data-booking-module="cta"] a').first().click();
    await page.waitForURL(/\/book\/agia-triada-prophet-elias-old-town\//);
    expect(await robots(page)).toMatch(/noindex/);
    await expect(page.locator("h1")).toContainText("Agia Triada");
  });

  test("Tuesday departure is bookable, opening-to-verify is not, and no admission acknowledgement is asked", async ({ page }, info) => {
    await page.goto(AGT_BOOK);
    await expect(page.getByTestId("test-banner")).toBeVisible();
    await expect(page.getByTestId("departure-TEST-AGT-2027-06-22-OPENING")).toBeDisabled();
    await page.getByTestId("departure-TEST-AGT-2027-06-15-TUESDAY").click();
    await expect(page.getByTestId("inclusions-summary")).toBeVisible();
    await expect(page.getByTestId("ack-admission")).toHaveCount(0);
    await expect(page.getByTestId("price-breakdown")).toContainText("€154");
    await fillLead(page, info, "agt-form");
    await expect(page.getByTestId("pay-button")).toBeEnabled();
    await shot(page, info, "21-agt-form");
  });

  test("pays an Agia Triada test checkout and returns to its own receipt", async ({ page }, info) => {
    test.skip(!isDesktop(info), "one Agia Triada payment per browser");
    await page.goto(AGT_BOOK);
    await page.getByTestId("departure-TEST-AGT-2027-06-15-TUESDAY").click();
    await page.getByTestId("adults-minus").click();
    await expect(page.getByTestId("adults-count")).toHaveText("1");
    await fillLead(page, info, "agt-paid");
    await goToStripe(page);
    await payWithCard(page, CARDS.success);
    await page.waitForURL(/\/book\/agia-triada-prophet-elias-old-town\/received\/\?session_id=cs_test_/, { timeout: 90_000 });
    await expect(page.getByTestId("received-ok")).toContainText(/not yet confirmed/i, { timeout: 60_000 });
    const reference = (await page.getByTestId("received-reference").textContent())?.trim();
    record(info, { scenario: "agt_paid_4242", departure: "TEST-AGT-2027-06-15-TUESDAY", reference });
    await shot(page, info, "22-agt-received");
  });
});

test.describe("Falassarna draft — staging", () => {
  test("draft page is noindex, bannered and credits its image", async ({ page }, info) => {
    await page.goto(FAL_PAGE);
    expect(await robots(page)).toMatch(/noindex/);
    await expect(page.getByTestId("draft-banner")).toBeVisible();
    await expect(page.getByTestId("image-credit")).toContainText(/CC0/);
    const image = page.locator('img[src="/images/drafts/falassarna-beach.jpg"]');
    await image.scrollIntoViewIfNeeded();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(page.locator('[data-booking-module="panel"]')).toHaveCount(1);
    await shot(page, info, "23-fal-draft");
  });

  test("short calls are blocked; wine is adults 18+ and children 2–17 pay the child price", async ({ page }, info) => {
    await page.goto(FAL_BOOK);
    expect(await robots(page)).toMatch(/noindex/);
    await expect(page.getByTestId("departure-TEST-FAL-2027-06-09-SHORT")).toBeDisabled();
    await page.getByTestId("departure-TEST-FAL-2027-06-07-NOGUIDE").click();
    await expect(page.getByTestId("inclusions-summary")).toContainText(/18\+/);
    await expect(page.getByTestId("ack-admission")).toHaveCount(0);
    await page.getByTestId("children-plus").click();
    const ages = await page.getByTestId("child-age-0").locator("option").evaluateAll((opts) =>
      opts.map((o) => (o as HTMLOptionElement).value).filter((v) => v !== ""),
    );
    expect(ages[0]).toBe("2");
    expect(ages.at(-1)).toBe("17");
    await page.getByTestId("child-age-0").selectOption("12");
    await expect(page.getByTestId("price-breakdown")).toContainText("€139");
    await expect(page.getByTestId("price-breakdown")).toContainText("€129");
    await shot(page, info, "24-fal-form");
  });
});
