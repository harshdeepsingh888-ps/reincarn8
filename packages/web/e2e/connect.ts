import { expect, type Page } from "@playwright/test";

/** From the page a first visit leads to, which is about accounts, to the runs of an API key. */
export async function connectWithKey(page: Page, apiKey: string): Promise<void> {
  await page.getByRole("link", { name: "Open its runs without an account" }).click();
  await expect(page).toHaveURL(/\/connect$/);
  await page.getByLabel("API key").fill(apiKey);
  await page.getByRole("button", { name: "Connect" }).click();
}
