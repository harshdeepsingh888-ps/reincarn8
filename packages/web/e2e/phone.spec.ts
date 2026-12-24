import { expect, test } from "@playwright/test";

import { e2eEnabled } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

// A phone: one column, with the details below the tree.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test("on a phone, a tapped span's details and the first divergence come into view", async ({ page }) => {
  const sourceId = process.env.E2E_REPLAY_SOURCE_ID ?? "";
  const replayId = process.env.E2E_REPLAY_TRACE_ID ?? "";
  const scrolled = () => page.evaluate(() => window.scrollY);

  await page.goto(`/traces/${sourceId}`);
  await expect(page).toHaveURL(/\/connect$/);
  await page.getByLabel("API key").fill(process.env.E2E_REPLAY_API_KEY ?? "");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${sourceId}$`));

  // Tap a span: its details, off the screen until then, come into view.
  const spans = page.getByRole("tree", { name: "Spans" });
  const failed = spans.getByRole("treeitem", { name: /^get_weather, tool, failed/ });
  const details = page.getByRole("region", { name: "Selected span" });
  await expect(failed).toBeInViewport();
  await expect(details).not.toBeInViewport();
  await failed.tap();
  await expect(details.getByRole("heading", { level: 2, name: /get_weather/ })).toBeInViewport({ ratio: 1 });
  await expect(details.getByText("weather API timed out for Oslo").first()).toBeInViewport({ ratio: 1 });
  await expect(failed).not.toBeInViewport();

  // And back: the tree has focus on that row, and the arrow keys move in it without moving the page.
  await details.getByRole("button", { name: "Back to the tree" }).tap();
  await expect(failed).toBeInViewport({ ratio: 1 });
  await expect(spans).toBeFocused();
  let before = -1;
  const stopped = async () => {
    const last = before;
    before = await scrolled();
    return before === last;
  };
  await expect.poll(stopped, { message: "the page has stopped scrolling" }).toBe(true);
  await page.keyboard.press("ArrowDown");
  await expect(spans).not.toHaveAttribute("aria-activedescendant", (await failed.getAttribute("id")) ?? "");
  expect(await scrolled()).toBe(before);

  // The diff opens on its first divergence, but at the top of the page: the button goes to the row.
  await page.goto(`/diff?base=${sourceId}&head=${replayId}`);
  const pairs = page.getByRole("tree", { name: "Aligned spans" });
  const divergence = pairs.getByRole("treeitem", { name: /, first divergence$/ });
  await expect(divergence).toHaveAttribute("aria-selected", "true");
  await expect(divergence).not.toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Jump to first divergence" }).tap();
  await expect(divergence).toBeInViewport({ ratio: 1 });
  await expect(pairs).toBeFocused();
  await expect(pairs).toHaveAttribute("aria-activedescendant", (await divergence.getAttribute("id")) ?? "");
});
