import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import { DEMO_BASE } from "../playwright.demo.config";
import { DOCS, LANDING_PAGE, OPEN_PAGE, SETUP_PAGE } from "../src/demo/demo-pages";

/**
 * The demo build (npm run demo:ci: record, build:demo, then this), served by
 * `vite preview` under its sub-path: no server, no database. The recorded
 * runs' ids are fixed (scripts/record-demo.ts numbers them oldest first):
 * the cost run, the example's run, its replay, then the run that loops and
 * the one that fails (src/demo/demo-runs.ts).
 */
const fixedTraceId = (index: number) =>
  createHash("sha256").update(`reincarn8-demo/trace/${index}`).digest("hex").slice(0, 32);
const COST_RUN = fixedTraceId(0);
const EXAMPLE_RUN = fixedTraceId(1);
const REPLAY = fixedTraceId(2);
const LOOPING_RUN = fixedTraceId(3);
const FAILED_RUN = fixedTraceId(4);
/** The viewer's list of runs; the demo's first page is the landing page. */
const LIST = `${DEMO_BASE}traces`;
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist-demo");
const NEEDS_SERVER = "These steps need your own Reincarn8 server.";
/** The replay compared with its source; the page adds the row it selects. */
const REPLAY_DIFF = new RegExp(`/diff\\?base=${EXAMPLE_RUN}&head=${REPLAY}(&|$)`);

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

  // The list: the five recorded runs, under the banner.
  await page.goto(LIST);
  await expect(page.getByRole("note", { name: "Demo" })).toContainText("Demo: recorded runs, read-only.");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(6);
  await expect(page.getByText("5 traces, all shown")).toBeVisible();
  const list = page.getByRole("table");
  await expect(list.locator(`a[href="${DEMO_BASE}traces/${COST_RUN}"]`)).toHaveText("demo-research-agent");

  // The example's run: its failed call, and "Replay from here" with its note.
  await list.locator(`a[href="${DEMO_BASE}traces/${EXAMPLE_RUN}"]`).click();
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
  // Its one served step is marked.
  await page.goto(`${DEMO_BASE}traces/${REPLAY}`);
  const servedRows = page.getByRole("tree", { name: "Spans" }).getByRole("treeitem", { name: /, served from recording, / });
  await expect(servedRows).toHaveCount(1);
  await expect(servedRows).toContainText("served");
  await page.getByRole("note", { name: "Replay" }).getByRole("link", { name: "Compare with source" }).click();
  await expect(page).toHaveURL(REPLAY_DIFF);
  const aligned = page.getByRole("tree", { name: "Aligned spans" });
  const divergence = aligned.getByRole("treeitem", { name: /^get_weather, tool, changed: .*first divergence$/ });
  await page.getByRole("button", { name: "Jump to first divergence" }).click();
  await expect(aligned).toBeFocused();
  await expect(divergence).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Selected span pair" })).toContainText("Differs in: status, error");

  // The cost run: the unpriced call is marked, and the header's count goes to it.
  await page.goto(LIST);
  await list.locator(`a[href="${DEMO_BASE}traces/${COST_RUN}"]`).click();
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
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(6);

  expect(problems).toEqual([]);
});

test("the list points to a run to start with, whose guide goes to what its replay changed", async ({
  page,
  baseURL,
}) => {
  const problems = watchProblems(page, baseURL ?? "");
  await page.goto(LIST);
  const intro = page.getByRole("region", { name: "About this demo" });
  await expect(intro).toContainText("Reincarn8 records each step of an AI agent's run");
  await expect(intro).toContainText("Start here: weather-agent");
  for (const [name, run] of [
    ["demo-failed-booking", FAILED_RUN],
    ["demo-looping-agent", LOOPING_RUN],
    ["demo-research-agent", COST_RUN],
  ] as const) {
    await expect(intro.getByRole("link", { name })).toHaveAttribute("href", `${DEMO_BASE}traces/${run}`);
  }
  // Nothing new ever comes in: no Live here, no Refresh on a run.
  await expect(page.getByRole("button", { name: "Live" })).toHaveCount(0);
  await intro.getByRole("link", { name: "weather-agent" }).click();
  await expect(page).toHaveURL(`${baseURL}${DEMO_BASE}traces/${EXAMPLE_RUN}`);
  const guide = page.getByRole("region", { name: "Guide" });
  await expect(guide.getByRole("listitem")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Refresh" })).toHaveCount(0);
  await expect(intro).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Replays of this trace" }).getByRole("listitem")).toHaveCount(1);

  // 1: the failed call.
  await guide.getByRole("button", { name: "Open the failed get_weather" }).click();
  await expect(
    page.getByRole("tree", { name: "Spans" }).getByRole("treeitem", { name: /^get_weather, tool, failed/ }),
  ).toHaveAttribute("aria-selected", "true");
  const panel = page.getByRole("region", { name: "Selected span" });
  await expect(panel.getByText("WeatherTimeoutError", { exact: true })).toBeVisible();

  // 2: its replay dialog, which has the recorded replay and the docs.
  await guide.getByRole("button", { name: "Replay from get_weather" }).click();
  const dialog = page.getByRole("dialog", { name: "Replay from get_weather" });
  await expect(dialog.getByRole("link", { name: "your own Reincarn8 server" })).toHaveAttribute(
    "href",
    `${DEMO_BASE}setup`,
  );
  await expect(dialog.getByRole("link", { name: "Replay from any step" })).toHaveAttribute(
    "href",
    `${DEMO_BASE}docs/replay`,
  );
  const recorded = dialog.getByTestId("recorded-replay");
  await expect(recorded).toContainText("This replay is already recorded.");
  await expect(recorded.getByRole("link", { name: "Open the replay" })).toHaveAttribute(
    "href",
    `${DEMO_BASE}traces/${REPLAY}`,
  );
  await recorded.getByRole("link", { name: "Compare it with this run" }).click();
  await expect(page).toHaveURL(REPLAY_DIFF);
  await expect(page.getByRole("tree", { name: "Aligned spans" })).toBeVisible();

  // 3: the same comparison, from the guide.
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await guide.getByRole("link", { name: "Compare with the recorded replay" }).click();
  await expect(page).toHaveURL(REPLAY_DIFF);

  // Closed, the guide stays closed on the way back to the run.
  await page.goBack();
  await guide.getByRole("button", { name: "Close the guide" }).click();
  await page.getByRole("link", { name: "← Traces" }).click();
  await intro.getByRole("link", { name: "weather-agent" }).click();
  await expect(page.getByRole("button", { name: /Replays \(1\)/ })).toHaveAttribute("aria-expanded", "false");
  await expect(guide).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("the Failed filter finds the failed run, which jumps to its failure and says how to test the fix", async ({
  page,
  baseURL,
}) => {
  const problems = watchProblems(page, baseURL ?? "");
  await page.goto(LIST);
  await page.getByRole("group", { name: "Filter by status" }).getByRole("button", { name: "Failed" }).click();
  await expect(page.getByText("1 trace, all shown")).toBeVisible();
  await page.getByRole("table").getByRole("link", { name: "demo-failed-booking" }).click();
  await expect(page).toHaveURL(`${baseURL}${DEMO_BASE}traces/${FAILED_RUN}`);

  // The failure: the third try, not the two the agent went on from.
  const tree = page.getByRole("tree", { name: "Spans" });
  await page.getByRole("button", { name: "Jump to failure" }).click();
  await expect(tree.getByRole("treeitem").last()).toHaveAttribute("aria-selected", "true");
  await expect(tree.getByRole("treeitem", { name: /^book_table, tool, failed, recovered/ })).toHaveCount(2);
  const panel = page.getByRole("region", { name: "Selected span" });
  await expect(panel.getByText("BookingTimeoutError", { exact: true })).toBeVisible();

  await panel.getByRole("button", { name: "Replay from here" }).click();
  const replayDialog = page.getByRole("dialog", { name: "Replay from book_table" });
  await expect(replayDialog.locator("pre").first()).toContainText("fromSpanId:");
  await expect(replayDialog.getByRole("note", { name: "Replay refused" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Make this a test" }).click();
  const testDialog = page.getByRole("dialog", { name: "Make this a test" });
  await expect(testDialog).toContainText("This run failed. A test from it can only pass after the fix.");
  await expect(testDialog).toContainText("Replay from the first failed step, book_table");
  expect(problems).toEqual([]);
});

test("the looping run ends OK, was bad all the same, and its signal goes to the call it repeats", async ({ page }) => {
  await page.goto(`${DEMO_BASE}traces/${LOOPING_RUN}`);
  await expect(page.getByRole("heading", { level: 1, name: "demo-looping-agent" })).toBeVisible();
  await expect(page.getByText(/^Bad, .* never found the port\.$/)).toBeVisible();
  await page.getByRole("button", { name: "1 score from code, 1 bad" }).click();
  await expect(page.getByRole("list", { name: "Scores from code" }).getByRole("listitem")).toContainText("answers-the-question");
  const signals = page.getByRole("region", { name: "Signals" }).getByRole("button");
  await expect(signals).toHaveCount(1);
  await expect(signals).toHaveText(/^Repeated tool call\s*×5$/);
  await signals.click();
  await expect(
    page.getByRole("tree", { name: "Spans" }).getByRole("treeitem", { name: /^search_docs, tool, / }).first(),
  ).toHaveAttribute("aria-selected", "true");
});

test("the cost run can be replayed and made a test", async ({ page }) => {
  await page.goto(`${DEMO_BASE}traces/${COST_RUN}`);
  await page.getByRole("tree", { name: "Spans" }).getByRole("treeitem", { name: /^summarize, llm, / }).first().click();
  await page.getByRole("region", { name: "Selected span" }).getByRole("button", { name: "Replay from here" }).click();
  const replayDialog = page.getByRole("dialog", { name: "Replay from summarize" });
  await expect(replayDialog.getByTestId("replay-served")).toContainText("2 steps");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Make this a test" }).click();
  await expect(page.getByRole("dialog", { name: "Make this a test" })).toContainText("replays it offline");
});

test("the demo build serves its runs and answers deep links on GitHub Pages", () => {
  // Pages answers an unknown path with 404.html: the app, which routes it, and not the landing page.
  const file = (name: string) => readFileSync(path.join(DIST, name), "utf8");
  expect(file("404.html")).toBe(file("traces.html"));
  expect(file("traces/index.html")).toBe(file("traces.html"));
  expect(file("404.html")).toContain('<div id="root"></div>');
  expect(statSync(path.join(DIST, "demo-data.json")).size).toBeLessThan(1024 * 1024);
});

test("every page a link can name has its own file, with the title the app gives it and a preview", async ({ page, request }) => {
  const site = `https://harshdeepsingh888-ps.github.io${DEMO_BASE}`;
  const pages = [
    { route: "", title: LANDING_PAGE.title },
    { route: "setup", title: SETUP_PAGE.title },
    { route: "docs", title: "Docs · Reincarn8" },
    { route: "docs/replay", title: "Replay from any step · Reincarn8 docs" },
    { route: "traces", title: "Traces · Reincarn8" },
    { route: `traces/${EXAMPLE_RUN}`, title: "weather-agent · Reincarn8" },
    { route: `traces/${REPLAY}`, title: "weather-agent (replay) · Reincarn8" },
    { route: "connect", title: "Connect · Reincarn8" },
  ];
  for (const { route, title } of pages) {
    const response = await request.get(`${DEMO_BASE}${route}`);
    expect(response.status(), route).toBe(200);
    const html = await response.text();
    expect(html, route).toContain(`<title>${title}</title>`);
    expect(html, route).toContain(`<meta property="og:url" content="${site}${route}" />`);
    expect(html, route).toContain(`<meta property="og:image" content="${site}social-card.png" />`);
    await page.goto(`${DEMO_BASE}${route}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page).toHaveTitle(title);
  }
  expect((await request.get(`${DEMO_BASE}diff?base=${EXAMPLE_RUN}&head=${REPLAY}`)).status()).toBe(200);
  const card = await request.get(`${DEMO_BASE}social-card.png`);
  expect(card.headers()["content-type"]).toBe("image/png");
});

test("a link that names a page's file opens the page, at its clean address", async ({ page }) => {
  await page.goto(`${DEMO_BASE}traces/${EXAMPLE_RUN}.html`);
  await expect(page.getByRole("heading", { level: 1, name: "weather-agent" })).toBeVisible();
  await expect(page).toHaveURL(`${DEMO_BASE}traces/${EXAMPLE_RUN}`);
  await page.goto(`${DEMO_BASE}diff.html?base=${EXAMPLE_RUN}&head=${REPLAY}`);
  await expect(page).toHaveTitle("Compare weather-agent runs · Reincarn8");
  await expect(page).toHaveURL(REPLAY_DIFF);
  await expect(page).not.toHaveURL(/\.html/);
  for (const file of ["traces.html", "traces/index.html", "traces/"]) {
    await page.goto(`${DEMO_BASE}${file}`);
    await expect(page.getByRole("heading", { level: 1, name: "Traces" })).toBeVisible();
    await expect(page).toHaveURL(LIST);
  }
  await expect(page.locator('a[href*=".html"]')).toHaveCount(0);
});

test("the demo's stylesheet is index.css over every source, src/demo included", () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  /** The file's rules, with the paths of the files it imports from src/. */
  const rules = (file: string) =>
    readFileSync(path.join(src, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/"(\.\.?\/[^"]+)"/g, (_, name: string) => `"${path.posix.join(path.posix.dirname(file), name)}"`)
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "");
  const shared = ['@import "tailwindcss";', '@import "look/look.css";'];
  expect(rules("demo/demo.css")).toEqual(shared);
  expect(rules("index.css")).toEqual([...shared, '@source not "demo";']);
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
    await page.goto(LIST);
    const names = page.getByRole("table").getByRole("link");
    await expect(names).toHaveCount(5);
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
    // As high as --header says (src/look/look.css), which the pages' heights and scroll margins count on.
    expect((await page.getByRole("banner").boundingBox())?.height, size).toBe(66);
  }
});

test("on a phone, the banner's link stays on one line, the only Run your own", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(LIST);
  const oneLine = (element: Element) => {
    const style = getComputedStyle(element);
    return (
      element.getClientRects().length === 1 && element.getBoundingClientRect().height < 2 * parseFloat(style.lineHeight)
    );
  };
  await expect.poll(() => page.getByRole("note", { name: "Demo" }).getByRole("link").evaluate(oneLine)).toBe(true);
  await expect(page.getByRole("link", { name: /Run your own/ })).toHaveCount(1);
});

test("on a phone, the guided run's tree stays where it first shows", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Every top the tree has had, from its first frame on.
  await page.addInitScript(() => {
    const tops: number[] = [];
    Object.assign(window, { treeTops: tops });
    const look = () => {
      const tree = document.querySelector("section[aria-label='Span tree and timeline']");
      if (tree !== null) {
        const top = Math.round(tree.getBoundingClientRect().top + window.scrollY);
        if (tops[tops.length - 1] !== top) tops.push(top);
      }
      requestAnimationFrame(look);
    };
    look();
  });
  await page.goto(`${DEMO_BASE}traces/${EXAMPLE_RUN}`);
  await expect(page.getByRole("region", { name: "Guide" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Replays of this trace" })).toBeVisible();
  await page.waitForTimeout(500);
  const tops = await page.evaluate(() => (window as unknown as { treeTops: number[] }).treeTops);
  expect(tops, `the tree's tops: ${tops.join(", ")}`).toHaveLength(1);
});

test("at every width, the runs' pages, the guided replay dialog and the replay's diff fit without sideways scroll; only the looping run shows a loop", async ({
  page,
}) => {
  const spans = page.getByRole("tree", { name: "Spans" });
  const guide = page.getByRole("region", { name: "Guide" });
  const pages = [
    { name: "the guided run", url: `${DEMO_BASE}traces/${EXAMPLE_RUN}`, ready: guide },
    { name: "the cost run", url: `${DEMO_BASE}traces/${COST_RUN}`, ready: spans },
    { name: "the looping run", url: `${DEMO_BASE}traces/${LOOPING_RUN}`, ready: spans },
    { name: "the failed run", url: `${DEMO_BASE}traces/${FAILED_RUN}`, ready: spans },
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

    // The guide's dialog: neither it nor the page behind it scrolls sideways, and nothing covers its Close.
    await page.goto(`${DEMO_BASE}traces/${EXAMPLE_RUN}`);
    await guide.getByRole("button", { name: "Replay from get_weather" }).click();
    const dialog = page.getByRole("dialog", { name: "Replay from get_weather" });
    await expect(dialog.getByTestId("recorded-replay")).toBeVisible();
    const over = await dialog.evaluate((element) => ({
      dialog: element.scrollWidth - element.clientWidth,
      page: document.documentElement.scrollWidth - window.innerWidth,
    }));
    const label = `the dialog at ${viewport.width}×${viewport.height}: ${JSON.stringify(over)}`;
    expect(over.dialog, label).toBeLessThanOrEqual(0);
    expect(over.page, label).toBeLessThanOrEqual(0);
    const closeOnTop = await dialog.getByRole("button", { name: "Close" }).evaluate((button) => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
    expect(closeOnTop, label).toBe(true);
  }

  // Three models given each note's steps, each its own prompt: not a loop. Nor are three failed tries.
  for (const run of [COST_RUN, FAILED_RUN]) {
    await page.goto(`${DEMO_BASE}traces/${run}`);
    await expect(spans).toBeVisible();
    await expect(page.getByRole("region", { name: "Signals" })).toHaveCount(0);
  }
});

test("on a phone, every row of the replay's diff shows its span's name in full, on top, and every duration is on top too", async ({
  page,
}) => {
  for (const viewport of [
    { width: 360, height: 800 },
    { width: 390, height: 844 },
  ]) {
    const size = `${viewport.width}×${viewport.height}`;
    await page.setViewportSize(viewport);
    await page.goto(`${DEMO_BASE}diff?base=${EXAMPLE_RUN}&head=${REPLAY}`);
    const tree = page.getByRole("tree", { name: "Aligned spans" });
    const rows = tree.getByRole("treeitem");
    await expect(rows.first()).toBeVisible();

    // Guard: the checks below find what they check. Every row of a span (not a
    // run of spans not run) has a name, and a row with both sides shows its change.
    const counts = await tree.evaluate((element) => {
      const items = Array.from(element.querySelectorAll("[role='treeitem']"));
      const named = items.filter((item) => item.getAttribute("data-state") !== "not_run");
      const paired = named.filter((item) =>
        ["same", "changed", "cached"].includes(item.getAttribute("data-state") ?? ""),
      );
      const shown = (item: Element) =>
        Array.from(item.querySelectorAll("[data-duration]")).filter(
          (cell) => getComputedStyle(cell).display !== "none" && (cell.textContent ?? "") !== "",
        ).length;
      return {
        named: named.length,
        names: element.querySelectorAll("[data-span-name]").length,
        paired: paired.length,
        pairedWithoutDuration: paired
          .filter((item) => shown(item) === 0)
          .map((item) => item.getAttribute("aria-label")),
      };
    });
    const guard = `${size}: ${JSON.stringify(counts)}`;
    expect(counts.named, guard).toBeGreaterThanOrEqual(5);
    expect(counts.names, guard).toBe(counts.named);
    expect(counts.paired, guard).toBeGreaterThan(0);
    expect(counts.pairedWithoutDuration, guard).toEqual([]);

    for (const row of await rows.all()) {
      // What is on top at a point, so a badge lying over a name or a duration shows, clipped or not;
      // and the width of the text against its box, to the sub-pixel, so a cut of 0.2 px shows too.
      const report = await row.evaluate((element) => {
        element.scrollIntoView({ block: "center" });
        const centre = (box: DOMRect) => ({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
        const describe = (node: Element | null) =>
          node === null ? null : `${node.tagName.toLowerCase()}.${node.className}: ${node.textContent ?? ""}`;
        const textBox = (node: Element) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getBoundingClientRect();
        };
        const measure = (node: HTMLElement) => {
          const box = node.getBoundingClientRect();
          const text = textBox(node);
          const point = centre(text);
          const hit = document.elementFromPoint(point.x, point.y);
          return {
            text: node.textContent,
            boxWidth: box.width,
            textWidth: text.width,
            onTop: hit !== null && node.contains(hit),
            hit: describe(hit),
          };
        };
        const name = element.querySelector<HTMLElement>("[data-span-name]");
        const durations = Array.from(element.querySelectorAll<HTMLElement>("[data-duration]"))
          .filter((cell) => getComputedStyle(cell).display !== "none" && (cell.textContent ?? "") !== "")
          .map((cell) => {
            // The cell has padding: its text must fit its content box.
            const style = getComputedStyle(cell);
            const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
            const measured = measure(cell);
            return { ...measured, boxWidth: measured.boxWidth - padding };
          });
        return { label: element.getAttribute("aria-label"), name: name === null ? null : measure(name), durations };
      });
      const label = `${size}: ${JSON.stringify(report)}`;
      for (const duration of report.durations) {
        expect(duration.onTop, label).toBe(true);
        expect(duration.textWidth, label).toBeLessThanOrEqual(duration.boxWidth + 0.01);
      }
      // Rows of spans not run have no span name: they say what the replay never reached.
      if (report.name === null) continue;
      expect(report.name.boxWidth, label).toBeGreaterThan(0);
      expect(report.name.onTop, label).toBe(true);
      expect(report.name.textWidth, label).toBeLessThanOrEqual(report.name.boxWidth + 0.01);
    }
  }
});

test("at every width, the diff's totals line up under their headers", async ({ page }) => {
  for (const viewport of WIDTHS) {
    const size = `${viewport.width}×${viewport.height}`;
    await page.setViewportSize(viewport);
    await page.goto(`${DEMO_BASE}diff?base=${EXAMPLE_RUN}&head=${REPLAY}`);
    const totals = page.getByRole("table", { name: "Totals" });
    await expect(totals).toBeVisible();
    const edges = await totals.evaluate((table) => {
      const right = (cell: Element) => Math.round(cell.getBoundingClientRect().right);
      const headers = Array.from(table.querySelectorAll("thead th")).map((cell) => ({
        text: cell.textContent,
        right: right(cell),
      }));
      const rows = Array.from(table.querySelectorAll("tbody tr"))
        .filter((row) => row.querySelector("th[scope='row']") !== null)
        .map((row) => ({
          label: row.querySelector("th")?.textContent,
          cells: Array.from(row.querySelectorAll("td")).map((cell) => ({ text: cell.textContent, right: right(cell) })),
        }));
      return { headers, rows };
    });
    const label = `${size}: ${JSON.stringify(edges)}`;
    expect(
      edges.headers.map((header) => header.text),
      label,
    ).toEqual(["Base", "Head", "Change"]);
    expect(edges.rows.length, label).toBe(4);
    for (const row of edges.rows) {
      expect(row.cells.length, label).toBe(3);
      row.cells.forEach((cell, index) => {
        expect(Math.abs(cell.right - (edges.headers[index]?.right ?? Number.NaN)), label).toBeLessThanOrEqual(1);
      });
    }
  }
});

/** The theme on <html>, and the page's background, which follows it: the landing page's is on <html>, the viewer's on <body>. */
const theme = (page: Page) =>
  page.evaluate(() => {
    const [html, body] = [document.documentElement, document.body].map((element) => getComputedStyle(element).backgroundColor);
    return {
      name: document.documentElement.dataset.theme,
      background: html === "rgba(0, 0, 0, 0)" ? body : html,
    };
  });
const LIGHT = { name: "light", background: "rgb(255, 255, 255)" };
const DARK = { name: "dark", background: "rgb(22, 10, 44)" };

test("a theme chosen on the landing page holds in the viewer, and one chosen there holds back on the landing page", async ({
  page,
}) => {
  await page.goto(DEMO_BASE);
  expect(await theme(page)).toEqual(LIGHT);
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await page.getByRole("link", { name: "Viewer demo" }).click();
  await expect(page).toHaveURL(LIST);
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(6);
  expect(await theme(page)).toEqual(DARK);

  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect.poll(() => theme(page)).toEqual(LIGHT);
  // The browser's Back, which may show the page as it was left.
  await page.goBack();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Rewind to step 7.");
  await expect.poll(() => theme(page)).toEqual(LIGHT);
});

test.describe("the landing page", () => {
  test("its four keys change the story, the cassette and the steps, and nothing it loads leaves the site", async ({
    page,
    baseURL,
  }) => {
    const problems = watchProblems(page, baseURL ?? "");
    await page.goto(DEMO_BASE);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your AI agent broke at step 7.Rewind to step 7.");
    const keys = page.getByRole("group", { name: "Demo controls" });
    const steps = page.getByRole("list", { name: "The nine steps of the run" }).getByRole("listitem");
    for (const [key, title, got, step7, step9] of [
      ["Stop at step 7", "Step 7 searched for the wrong word", "operating systems", "wrong word", "ran"],
      ["Fix and replay", "One line fixed, replayed from step 7", "databases", "live", "live"],
      ["Keep as a test", "The good run becomes a test", "databases", "recorded", "recorded"],
      ["Play the run", "It finished, and saved the wrong quiz", "operating systems", "ran", "ran"],
    ] as const) {
      await keys.getByRole("button", { name: key }).click();
      await expect(keys.getByRole("button", { name: key })).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("heading", { level: 2, name: title })).toBeVisible();
      await expect(page.getByRole("img", { name: `Got: a quiz on ${got}.` })).toBeVisible();
      await expect(steps).toHaveCount(9);
      await expect(steps.nth(6)).toContainText(`Search the notes${step7}`);
      await expect(steps.nth(8)).toContainText(`Save the quiz${step9}`);
    }

    // Every picture is there, the closing one once it is near, and every font is the site's own.
    await page.getByRole("contentinfo").scrollIntoViewIfNeeded();
    const pictures = () =>
      page.evaluate(() => Array.from(document.images, (image) => image.complete && image.naturalWidth > 0));
    await expect.poll(pictures).toEqual([true, true, true]);
    const fonts = () =>
      page.evaluate(() => {
        const loaded: string[] = [];
        document.fonts.forEach((font) => {
          if (font.status === "loaded") loaded.push(font.family.replaceAll('"', ""));
        });
        return loaded.sort();
      });
    await expect.poll(fonts).toEqual(["Anybody", "Kalam", "Martian Mono", "Outfit", "Schibsted Grotesk"]);
    expect(problems).toEqual([]);
  });

  test("its first screen and its viewer link open the recorded runs, whose logo and Home come back", async ({ page }) => {
    const open = page.locator(".hero").getByRole("link", { name: "Open the demo" });
    // On the first screen of a phone and of a small laptop, without scrolling.
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1280, height: 720 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(DEMO_BASE);
      await expect(open).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    }
    for (const [link, back] of [
      [open, "Reincarn8"],
      [page.getByRole("link", { name: "Viewer demo" }), "← Home"],
    ] as const) {
      await link.click();
      await expect(page).toHaveURL(LIST);
      await expect(page.getByRole("table").getByRole("row")).toHaveCount(6);
      await page.getByRole("banner").getByRole("link", { name: back, exact: true }).click();
      await expect(page).toHaveURL(DEMO_BASE);
      await expect(page.getByRole("heading", { level: 1 })).toContainText("Rewind to step 7.");
    }
  });

  test("its theme button works, and the choice survives a reload", async ({ page }) => {
    await page.goto(DEMO_BASE);
    expect(await theme(page)).toEqual(LIGHT);
    await page.getByRole("button", { name: "Switch to dark mode" }).click();
    await expect.poll(() => theme(page)).toEqual(DARK);
    await page.reload();
    expect(await theme(page)).toEqual(DARK);
    await page.getByRole("button", { name: "Switch to light mode" }).click();
    await page.reload();
    expect(await theme(page)).toEqual(LIGHT);
  });

  test("every page has a way to sign in: a key, or on a phone the first line of the menu", async ({ page }) => {
    for (const path of ["", "setup", "docs"]) {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(DEMO_BASE + path);
      const signIn = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Sign in" });
      await expect(signIn).toHaveAttribute("href", `${DEMO_BASE}open`);
      await page.setViewportSize({ width: 375, height: 812 });
      await expect(signIn).toHaveCount(0);
      await page.getByRole("button", { name: "Menu" }).click();
      await expect(signIn).toHaveAttribute("href", `${DEMO_BASE}open`);
    }
  });

  test("Sign in waits for a sleeping server, then opens it, and Back leads to the page before", async ({ page }) => {
    // The hosted app, played by the test: its host's error page three times, then the app.
    let asked = 0;
    await page.route("https://reincarn8.onrender.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/") {
        await route.fulfill({ contentType: "text/html", body: "<h1>The app</h1>" });
      } else if (++asked <= 3) {
        await route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" });
      } else {
        await route.fulfill({ contentType: "image/png", path: path.join(DIST, "icon-180.png") });
      }
    });
    await page.goto(`${DEMO_BASE}setup`);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Sign in" }).click();
    await expect(page).toHaveTitle(OPEN_PAGE.title);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("The server is waking up");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("The app", { timeout: 20_000 });
    expect(asked).toBe(4);
    await page.goBack();
    await expect(page).toHaveTitle(SETUP_PAGE.title);
  });

  test("on a phone, the menu opens, goes to a section and closes", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(DEMO_BASE);
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(nav.getByRole("link", { name: "Claude Code" })).toHaveCount(0);
    await nav.getByRole("button", { name: "Menu" }).click();
    await nav.getByRole("link", { name: "Claude Code" }).click();
    await expect(nav.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false");
    await expect(nav.getByRole("link", { name: "Claude Code" })).toHaveCount(0);
    // The section's title ends up below the header, which stays on top, and in the upper half of the screen.
    const heading = page.getByRole("heading", { level: 2, name: /^“Why is my last quiz/ });
    const headerBottom = async () => (await page.getByRole("banner").boundingBox())?.height ?? 0;
    await expect
      .poll(async () => {
        const top = await heading.evaluate((element) => element.getBoundingClientRect().top);
        return top >= (await headerBottom()) && top < 422;
      })
      .toBe(true);
  });

  test("at every width, in both themes and at every key, nothing scrolls sideways", async ({ page }) => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const width of [320, 360, 390, 820, 1024, 1280, 1440, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(DEMO_BASE);
        for (const key of ["Play the run", "Stop at step 7", "Fix and replay", "Keep as a test"]) {
          await page.getByRole("button", { name: key }).click();
          const widths = await page.evaluate(() => ({
            page: document.documentElement.scrollWidth,
            viewport: document.documentElement.clientWidth,
          }));
          expect(widths.page, `${key} at ${width}, ${colorScheme}`).toBeLessThanOrEqual(widths.viewport);
        }
      }
    }
  });

  test.describe("for a visitor whose system is dark", () => {
    test.use({ colorScheme: "dark" });

    test("is dark on the first visit", async ({ page }) => {
      await page.goto(DEMO_BASE);
      expect(await theme(page)).toEqual(DARK);
      await expect(page.getByRole("button", { name: "Switch to light mode" })).toBeVisible();
    });
  });

  test.describe("with JavaScript off", () => {
    test.use({ javaScriptEnabled: false });

    test("has its text and its links, and none of the buttons that need it", async ({ page }) => {
      await page.goto(DEMO_BASE);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      for (const name of ["It finished, and saved the wrong quiz", "Put it in your own agent", "Get it if"]) {
        await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
      }
      await expect(page.getByRole("button")).toHaveCount(0);
      await page.getByRole("link", { name: "Viewer demo" }).click();
      await expect(page).toHaveURL(LIST);
    });
  });
});

test.describe("the setup page", () => {
  test("is where the site's ways to a server of your own lead, and its first command downloads the compose file", async ({
    page,
    request,
    baseURL,
  }) => {
    const problems = watchProblems(page, baseURL ?? "");
    const heading = page.getByRole("heading", { level: 1, name: "Set it up on your own machine" });
    await page.goto(DEMO_BASE);
    await page.locator(".hero").getByRole("link", { name: "Set it up" }).click();
    await expect(page).toHaveURL(`${DEMO_BASE}setup`);
    await expect(heading).toBeVisible();
    await page.goto(LIST);
    await page.getByRole("note", { name: "Demo" }).getByRole("link").click();
    await expect(heading).toBeVisible();

    const command = await page.locator("pre:visible", { hasText: "fsSLO" }).textContent();
    const file = /https:\/\/[^/]+(\S+)/.exec(command ?? "")?.[1] ?? "";
    const response = await request.get(file);
    expect(response.status(), file).toBe(200);
    expect(await response.text()).toBe(readFileSync(path.resolve(DIST, "..", "..", "..", "docker-compose.image.yml"), "utf8"));
    expect(problems).toEqual([]);
  });

  test("at every width, for each choice, nothing scrolls the page sideways", async ({ page }) => {
    for (const width of [320, 390, 820, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${DEMO_BASE}setup`);
      for (const choice of ["Windows", "macOS or Linux", "TypeScript", "Python"]) {
        await page.getByRole("button", { name: choice }).first().click();
        const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(over, `${choice} at ${width}`).toBeLessThanOrEqual(0);
      }
    }
  });

  test.describe("with JavaScript off", () => {
    test.use({ javaScriptEnabled: false });

    test("shows the commands of both systems and both languages, and no buttons", async ({ page }) => {
      await page.goto(`${DEMO_BASE}setup`);
      await expect(page.getByRole("button")).toHaveCount(0);
      for (const text of ["curl.exe -fsSLO", "curl -fsSLO", "first_run.py", "first-run.mjs"]) {
        await expect(page.getByText(text).first()).toBeVisible();
      }
    });
  });
});

test.describe("the docs", () => {
  test("open from the header, link to each other on this site, and their samples copy", async ({ page, context, baseURL }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const problems = watchProblems(page, baseURL ?? "");
    await page.goto(DEMO_BASE);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Docs" }).click();
    await page.getByRole("main").getByRole("link", { name: "Replay from any step" }).click();
    await expect(page).toHaveURL(`${DEMO_BASE}docs/replay`);
    await expect(page.getByRole("heading", { level: 1, name: "Replay from any step" })).toBeVisible();

    const copy = page.getByRole("button", { name: "Copy the TypeScript sample" }).first();
    await copy.click();
    await expect(copy).toHaveText("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      await page.getByLabel("TypeScript sample", { exact: true }).first().textContent(),
    );
    await expect(copy).toHaveText("Copy");

    // A section, from the list of the page's own: it stops below the header.
    await page.getByRole("navigation", { name: "All docs" }).getByRole("link", { name: "Concepts" }).click();
    await expect(page).toHaveURL(`${DEMO_BASE}docs/replay#concepts`);
    const headerBottom = (await page.getByRole("banner").boundingBox())?.height ?? 0;
    const heading = page.getByRole("heading", { name: "Concepts" });
    await expect.poll(async () => Math.round((await heading.boundingBox())?.y ?? 0)).toBeLessThan(headerBottom + 60);
    expect((await heading.boundingBox())?.y).toBeGreaterThanOrEqual(headerBottom);
    // Another file's section, which the Markdown links as TESTING.md#turn-a-failed-run-into-a-test.
    await page.getByRole("main").getByRole("link", { name: "Runs as tests" }).first().click();
    await expect(page).toHaveURL(`${DEMO_BASE}docs/testing#turn-a-failed-run-into-a-test`);
    await expect(page.getByRole("heading", { level: 1, name: "Traces as tests" })).toBeVisible();
    expect(problems).toEqual([]);
  });

  test("on a phone, no page scrolls sideways, and each has a way to its sections and to the list", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const { route } of DOCS) {
      await page.goto(`${DEMO_BASE}${route}`);
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(over, route).toBeLessThanOrEqual(0);
    }
    await page.goto(`${DEMO_BASE}docs/replay`);
    await expect(page.getByRole("navigation", { name: "All docs" })).toBeHidden();
    await page.getByText("On this page").click();
    await page.getByRole("main").getByRole("link", { name: "Limitations" }).first().click();
    await expect(page.getByRole("heading", { name: "Limitations" })).toBeInViewport();
    await page.getByRole("link", { name: "← All docs" }).click();
    await expect(page).toHaveURL(`${DEMO_BASE}docs`);
  });
});
