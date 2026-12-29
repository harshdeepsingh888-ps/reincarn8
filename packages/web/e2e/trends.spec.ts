import { randomBytes } from "node:crypto";

import { expect, test } from "@playwright/test";

import { connectWithKey } from "./connect";
import { E2E_BASE_URL, e2eEnabled } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

test("the trends of one agent: its figures, a day read off a chart, and the runs that failed", async ({ page }) => {
  // In the replay project, so the smoke test's list is unchanged.
  const apiKey = process.env.E2E_REPLAY_API_KEY ?? "";
  const agent = `agent ${randomBytes(4).toString("hex")}`;
  // At noon, so that they are on one day in every time zone but the furthest.
  const noon = Date.UTC(2026, 2, 3, 12);
  const run = (minute: number, seconds: number, failed: boolean) => ({
    traceId: randomBytes(16).toString("hex"),
    spanId: "c000000000000001",
    name: agent,
    kind: "agent",
    status: failed ? "error" : "ok",
    ...(failed && { error: { type: "Error", message: "no" } }),
    startTime: new Date(noon + minute * 60_000).toISOString(),
    endTime: new Date(noon + minute * 60_000 + seconds * 1000).toISOString(),
    inputTokens: 10,
    costUsd: 0.5,
    attributes: {},
  });
  const response = await fetch(`${E2E_BASE_URL}/v1/spans`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ spans: [run(0, 1, false), run(1, 2, false), run(2, 3, false), run(3, 2, true)] }),
  });
  expect(response.ok).toBe(true);

  await page.goto("/");
  await connectWithKey(page, apiKey);
  await page.getByRole("link", { name: "Trends" }).click();
  await expect(page.getByRole("heading", { name: "Trends" })).toBeVisible();
  await page.getByLabel("When they started").selectOption("Between days…");
  await page.getByLabel("First day").fill("2026-03-01");
  await page.getByLabel("Last day").fill("2026-03-05");
  await page.getByRole("link", { name: agent }).click();
  await expect(page.getByRole("definition").filter({ hasText: "25%" })).toBeVisible();
  await expect(page.getByRole("definition").filter({ hasText: "$2.00" })).toBeVisible();

  const runs = page.getByRole("slider", { name: /^Runs/ });
  await runs.focus();
  await runs.press("Home");
  await runs.press("ArrowRight");
  await runs.press("ArrowRight");
  await expect(runs).toHaveAttribute("aria-valuetext", "Mar 3, 2026: 1 failed, 3 ok");

  await page.getByRole("link", { name: "See the 1 that failed" }).click();
  await expect(page.getByText("1 trace, all shown")).toBeVisible();
  await expect(page.getByRole("link", { name: agent })).toBeVisible();
});
