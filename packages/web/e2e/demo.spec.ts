import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import { DEMO_BASE } from "../playwright.demo.config";

/**
 * The demo build (npm run demo:ci: record, build:demo, then this), served by
 * `vite preview` under its sub-path: no server, no database. The recorded
 * runs' ids are fixed (scripts/record-demo.ts numbers them oldest first):
 * the cost run, the example's run, then its replay.
 */
const fixedTraceId = (index: number) =>
  createHash("sha256").update(`reincarn8-demo/trace/${index}`).digest("hex").slice(0, 32);
const COST_RUN = fixedTraceId(0);
const EXAMPLE_RUN = fixedTraceId(1);
const REPLAY = fixedTraceId(2);
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist-demo");
const NEEDS_SERVER = "These steps need your own Reincarn8 server.";

/** Errors in the page or its console, and any request that leaves the demo's own origin. */
function watchProblems(page: Page, origin: string): string[] {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("request", (request) => {
    if (!request.url().startsWith(origin)) problems.push(`request off the demo: ${request.url()}`);
  });
  return problems;
}

test("the demo: the list, a trace, the diff's first divergence, the cost markers and a deep link", async ({
  page,
  baseURL,
}) => {
  const problems = watchProblems(page, baseURL ?? "");

  // The list: the three recorded runs, under the banner.
  await page.goto(DEMO_BASE);
  await expect(page.getByRole("note", { name: "Demo" })).toContainText("Demo: recorded runs, read-only.");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(4);
  await expect(page.locator(`a[href="${DEMO_BASE}traces/${COST_RUN}"]`)).toHaveText("demo-research-agent");

  // The example's run: its failed call, and "Replay from here" with its note.
  await page.locator(`a[href="${DEMO_BASE}traces/${EXAMPLE_RUN}"]`).click();
  await expect(page).toHaveURL(`${baseURL}${DEMO_BASE}traces/${EXAMPLE_RUN}`);
  const tree = page.getByRole("tree", { name: "Spans" });
  await expect(tree.getByRole("treeitem")).toHaveCount(5);
  await tree.getByRole("treeitem", { name: /^get_weather, tool, failed/ }).click();
  const panel = page.getByRole("region", { name: "Selected span" });
  await expect(panel.getByText("WeatherTimeoutError", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Replay from here" }).click();
  const replayDialog = page.getByRole("dialog", { name: "Replay from get_weather" });
  await expect(replayDialog.getByRole("note")).toContainText(NEEDS_SERVER);
  await expect(replayDialog.locator("pre").first()).toContainText("fromSpanId:");
  await page.keyboard.press("Escape");
  await expect(replayDialog).toBeHidden();
  await page.getByRole("button", { name: "Make this a test" }).click();
  const testDialog = page.getByRole("dialog", { name: "Make this a test" });
  await expect(testDialog.getByRole("note")).toContainText(NEEDS_SERVER);
  await page.keyboard.press("Escape");

  // The replay, opened by a deep link: compare it with its source, then jump to the first divergence.
  await page.goto(`${DEMO_BASE}traces/${REPLAY}`);
  await page.getByRole("note", { name: "Replay" }).getByRole("link", { name: "Compare with source" }).click();
  await expect(page).toHaveURL(new RegExp(`/diff\\?base=${EXAMPLE_RUN}&head=${REPLAY}`));
  const aligned = page.getByRole("tree", { name: "Aligned spans" });
  const divergence = aligned.getByRole("treeitem", { name: /^get_weather, tool, changed: .*first divergence$/ });
  await page.getByRole("button", { name: "Jump to first divergence" }).click();
  await expect(aligned).toBeFocused();
  await expect(divergence).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Selected span pair" })).toContainText("Differs in: status, error");

  // The cost run: the unpriced call is marked, and the header's count goes to it.
  await page.goto(DEMO_BASE);
  await page.locator(`a[href="${DEMO_BASE}traces/${COST_RUN}"]`).click();
  const costTree = page.getByRole("tree", { name: "Spans" });
  // The unpriced call is the run's last span, below the virtualized tree's
  // first screen: the header's count scrolls it into view and selects it.
  await page.getByRole("button", { name: "1 of 28 LLM calls unpriced" }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${COST_RUN}\\?span=[0-9a-f]{16}$`));
  const unpriced = costTree.getByRole("treeitem", { name: /^classify, llm, unpriced: / });
  await expect(unpriced).toHaveAttribute("aria-selected", "true");
  await expect(unpriced).toContainText("no $");

  // A reload of a deep link loads the app there, with the span still selected.
  await page.reload();
  await expect(costTree.getByRole("treeitem", { name: /^classify, llm, unpriced: / })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Connect: shown, turned off, and a way back.
  await page.goto(`${DEMO_BASE}connect`);
  await expect(page.getByRole("note").filter({ hasText: NEEDS_SERVER })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect" })).toBeDisabled();
  await page.getByRole("link", { name: "Back to the recorded runs" }).click();
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(4);

  expect(problems).toEqual([]);
});

test("the demo build serves its runs and answers deep links on GitHub Pages", () => {
  // Pages answers an unknown path with 404.html: the app, which routes it.
  expect(readFileSync(path.join(DIST, "404.html"), "utf8")).toBe(readFileSync(path.join(DIST, "index.html"), "utf8"));
  expect(statSync(path.join(DIST, "demo-data.json")).size).toBeLessThan(1024 * 1024);
});

test("the demo's stylesheet is index.css over every source, src/demo included", () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const base = (file: string) => {
    const css = readFileSync(path.join(src, file), "utf8").replace(/\r\n/g, "\n");
    return css.slice(css.indexOf("@layer base"));
  };
  expect(base("demo/demo.css")).toBe(base("index.css"));
  expect(readFileSync(path.join(src, "index.css"), "utf8")).toContain('@source not "./demo";');
  expect(readFileSync(path.join(src, "demo", "demo.css"), "utf8")).not.toContain("@source not");
});

/** Phones upright and on their side, tablets, small and large laptop windows. */
const WIDTHS = [
  { width: 360, height: 800 },
  { width: 390, height: 844 },
  { width: 640, height: 800 },
  { width: 768, height: 1024 },
  { width: 844, height: 390 },
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
];

test("at every width, from a phone to a laptop, every run's name shows in full and nothing scrolls sideways", async ({
  page,
}) => {
  for (const viewport of WIDTHS) {
    const size = `${viewport.width}×${viewport.height}`;
    await page.setViewportSize(viewport);
    await page.goto(DEMO_BASE);
    const names = page.getByRole("table").getByRole("link");
    await expect(names).toHaveCount(3);
    for (const name of await names.all()) {
      const fit = await name.evaluate((element) => {
        const cell = element.closest("td") as HTMLElement;
        const box = element.getBoundingClientRect();
        return {
          text: element.textContent,
          scrollWidth: cell.scrollWidth,
          clientWidth: cell.clientWidth,
          left: Math.round(box.left),
          right: Math.round(box.right),
          viewport: window.innerWidth,
        };
      });
      const label = `${size}: ${JSON.stringify(fit)}`;
      expect(fit.scrollWidth, label).toBeLessThanOrEqual(fit.clientWidth);
      expect(fit.left, label).toBeGreaterThanOrEqual(0);
      expect(fit.right, label).toBeLessThanOrEqual(fit.viewport);
    }

    const widths = await page.evaluate(() => {
      const wrapper = (document.querySelector("table") as HTMLElement).parentElement as HTMLElement;
      return {
        page: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
        table: wrapper.scrollWidth,
        tableBox: wrapper.clientWidth,
      };
    });
    const label = `${size}: ${JSON.stringify(widths)}`;
    expect(widths.page, label).toBeLessThanOrEqual(widths.viewport);
    expect(widths.table, label).toBeLessThanOrEqual(widths.tableBox);
  }
});

test("on a phone, the banner's link and Run your own stay on one line", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(DEMO_BASE);
  const oneLine = (element: Element) => {
    const style = getComputedStyle(element);
    return (
      element.getClientRects().length === 1 && element.getBoundingClientRect().height < 2 * parseFloat(style.lineHeight)
    );
  };
  await expect.poll(() => page.getByRole("note", { name: "Demo" }).getByRole("link").evaluate(oneLine)).toBe(true);
  await expect.poll(() => page.getByRole("link", { name: "Run your own", exact: true }).evaluate(oneLine)).toBe(true);
});

test("at every width, the cost run's page and the replay's diff fit without sideways scroll; the cost run shows no loop", async ({
  page,
}) => {
  const pages = [
    { name: "the cost run", url: `${DEMO_BASE}traces/${COST_RUN}`, ready: page.getByRole("tree", { name: "Spans" }) },
    {
      name: "the replay's diff",
      url: `${DEMO_BASE}diff?base=${EXAMPLE_RUN}&head=${REPLAY}`,
      ready: page.getByRole("table", { name: "Totals" }),
    },
  ];
  for (const viewport of WIDTHS) {
    await page.setViewportSize(viewport);
    for (const { name, url, ready } of pages) {
      await page.goto(url);
      await expect(ready).toBeVisible();
      const widths = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
      }));
      expect(
        widths.page,
        `${name} at ${viewport.width}×${viewport.height}: ${JSON.stringify(widths)}`,
      ).toBeLessThanOrEqual(widths.viewport);
    }
  }

  // Three models given each note's steps, each its own prompt: not a loop.
  await page.goto(`${DEMO_BASE}traces/${COST_RUN}`);
  await expect(page.getByRole("tree", { name: "Spans" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Repeated LLM call/ })).toHaveCount(0);
});

test("on a phone, every row of the replay's diff shows its span's name, and no badge lies over a duration", async ({
  page,
}) => {
  for (const viewport of [
    { width: 360, height: 800 },
    { width: 390, height: 844 },
  ]) {
    const size = `${viewport.width}×${viewport.height}`;
    await page.setViewportSize(viewport);
    await page.goto(`${DEMO_BASE}diff?base=${EXAMPLE_RUN}&head=${REPLAY}`);
    const rows = page.getByRole("tree", { name: "Aligned spans" }).getByRole("treeitem");
    await expect(rows.first()).toBeVisible();
    for (const row of await rows.all()) {
      const boxes = await row.evaluate((element) => {
        const rect = (node: Element) => {
          const box = node.getBoundingClientRect();
          return {
            left: Math.round(box.left),
            right: Math.round(box.right),
            top: Math.round(box.top),
            bottom: Math.round(box.bottom),
          };
        };
        const name = element.querySelector("[data-span-name]");
        const column = element.firstElementChild as HTMLElement;
        const clip = rect(column);
        // What shows of a badge: its box cut to the name column, which clips it.
        const badges = Array.from(column.querySelectorAll("span.rounded, span.border"))
          .filter((badge) => !badge.matches("[data-span-name]"))
          .map((badge) => {
            const box = rect(badge);
            return {
              text: badge.textContent,
              left: Math.max(box.left, clip.left),
              right: Math.min(box.right, clip.right),
              top: box.top,
              bottom: box.bottom,
            };
          })
          .filter((box) => box.right > box.left);
        const durations = Array.from(element.querySelectorAll("[data-duration]"))
          .filter((cell) => getComputedStyle(cell).display !== "none")
          .map((cell) => ({ text: cell.textContent, ...rect(cell) }));
        return {
          label: element.getAttribute("aria-label"),
          row: rect(element),
          name: name === null ? null : { text: name.textContent, ...rect(name) },
          badges,
          durations,
        };
      });
      const label = `${size}: ${JSON.stringify(boxes)}`;
      // Rows of spans not run have no span name: they say what the replay never reached.
      if (boxes.name === null) continue;
      expect(boxes.name.right - boxes.name.left, label).toBeGreaterThan(0);
      expect(boxes.name.bottom - boxes.name.top, label).toBeGreaterThan(0);
      expect(boxes.name.left, label).toBeGreaterThanOrEqual(boxes.row.left);
      expect(boxes.name.right, label).toBeLessThanOrEqual(boxes.row.right);
      for (const badge of boxes.badges) {
        for (const duration of boxes.durations) {
          const overlap =
            badge.left < duration.right &&
            duration.left < badge.right &&
            badge.top < duration.bottom &&
            duration.top < badge.bottom;
          expect(overlap, `${label}: ${badge.text} over ${duration.text}`).toBe(false);
        }
      }
    }
  }
});
