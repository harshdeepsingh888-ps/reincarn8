import { randomBytes } from "node:crypto";

import { expect, test } from "@playwright/test";

import { connectWithKey } from "./connect";
import { E2E_BASE_URL, e2eEnabled } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

test("a run is found by what one of its steps says, and opens at that step", async ({ page }) => {
  // In the replay project, so the smoke test's list is unchanged.
  const apiKey = process.env.E2E_REPLAY_API_KEY ?? "";
  const traceId = randomBytes(16).toString("hex");
  const order = `order ${randomBytes(6).toString("hex")}`;
  const at = (ms: number) => new Date(Date.UTC(2026, 2, 2, 10, 0, 0, ms)).toISOString();
  const span = (spanId: string, fields: Record<string, unknown>) => ({ traceId, spanId, status: "ok", attributes: {}, ...fields });
  const step = { parentSpanId: "c000000000000001", kind: "tool" };
  const response = await fetch(`${E2E_BASE_URL}/v1/spans`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      spans: [
        span("c000000000000001", { name: "support-agent", kind: "agent", startTime: at(0), endTime: at(900), output: `Sent for ${order}` }),
        span("c000000000000002", { ...step, name: "find_order", startTime: at(10), endTime: at(400), output: { note: `Found "${order}",\npaid` } }),
        span("c000000000000003", { ...step, name: "send_parcel", startTime: at(410), endTime: at(800), input: { order } }),
      ],
    }),
  });
  expect(response.ok).toBe(true);

  await page.goto("/");
  await connectWithKey(page, apiKey);
  await page.getByLabel("Search trace names").fill(order.toUpperCase());
  await page.getByRole("button", { name: "Search every step for it" }).click();
  await expect(page.getByText("find_order, output:")).toBeVisible();
  await expect(page.locator("mark")).toHaveText(order);
  await expect(page.getByText("1 trace, all shown")).toBeVisible();

  // It started in March 2026, and so not in the last hour.
  await page.getByLabel("When they started").selectOption("Last hour");
  await expect(page.getByText("No traces match these filters.")).toBeVisible();
  await page.getByLabel("When they started").selectOption("Any time");

  await page.getByRole("link", { name: "support-agent" }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId}\\?span=c000000000000002$`));
  await expect(page.getByRole("treeitem", { selected: true })).toContainText("find_order");
});
