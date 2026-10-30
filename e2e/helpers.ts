import { appendFileSync, mkdirSync } from "node:fs";
import type { Page, TestInfo } from "@playwright/test";

export const SHOTS = process.env.E2E_SCREENSHOTS ?? "/tmp/chania-aptera-booking/screenshots";
export const LOG = process.env.E2E_BOOKING_LOG ?? "/tmp/chania-aptera-booking/e2e-bookings.jsonl";
mkdirSync(SHOTS, { recursive: true });

export const CARDS = {
  success: "4242424242424242",
  declined: "4000000000000002",
  threeDS: "4000002500003155",
} as const;

export async function shot(page: Page, info: TestInfo, step: string) {
  await page.screenshot({ path: `${SHOTS}/${info.project.name}--${step}.png`, fullPage: false, animations: "disabled" });
}

export function record(info: TestInfo, data: Record<string, unknown>) {
  appendFileSync(LOG, JSON.stringify({ project: info.project.name, at: new Date().toISOString(), ...data }) + "\n");
}

export const isDesktop = (info: TestInfo) => info.project.name.endsWith("-desktop");
export const browserOf = (info: TestInfo) => info.project.name.split("-")[0];

export async function goToStripe(page: Page) {
  await page.getByTestId("pay-button").click();
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 45_000 });
  await page.locator("#cardNumber").waitFor({ timeout: 45_000 });
}

export async function payWithCard(page: Page, card: string) {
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
