import { randomBytes } from "node:crypto";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { E2E_BASE_URL, e2eEnabled } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

/**
 * A span nested 2,000 levels deep keeps room for its name, in a real browser:
 * jsdom has no layout, so only here can a test see the name's width. Uncapped,
 * the indent pushed the name out of its cell. Checked on the trace page and on
 * the diff page (a span row, and the row standing for the spans a replay never
 * ran), at a wide and a narrow viewport. The trace page's time axis, narrower
 * beside the wider Span column, must not let its labels touch.
 */

const DEPTH = 2000;
/** The replay stops after this many levels: the rest of the recording is "not run". */
const REPLAYED = 1500;
const MIN_NAME_PX = 120;
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
];

const at = (ms: number) => new Date(Date.UTC(2026, 3, 1, 10, 0, 0) + ms).toISOString();
const spanId = (prefix: string, index: number) => `${prefix}${index.toString(16).padStart(15, "0")}`;

/**
 * A chain: each span the only child of the one before, `count` levels. With
 * `replayOf`, a replay of that chain as the SDK writes one: each span names
 * the recorded span it replays (agent and function spans run live).
 */
function chain(
  traceId: string,
  prefix: string,
  count: number,
  root: Record<string, unknown> = {},
  replayOf?: { traceId: string; prefix: string },
) {
  return Array.from({ length: count }, (_, index) => ({
    traceId,
    spanId: spanId(prefix, index),
    parentSpanId: index === 0 ? null : spanId(prefix, index - 1),
    name: index === 0 ? "deep-agent" : `step ${index}`,
    kind: index === 0 ? "agent" : "function",
    status: "ok",
    startTime: at(index),
    endTime: at(2 * DEPTH - index),
    sequence: index,
    ...(index === 0 ? root : {}),
    attributes:
      replayOf === undefined
        ? {}
        : {
            ...(index === 0 ? { "reincarn8.replay.source_trace_id": replayOf.traceId } : {}),
            "reincarn8.replay.source_span_id": spanId(replayOf.prefix, index),
            "reincarn8.replay.mode": "live",
          },
  }));
}

async function post(apiKey: string, spans: unknown[]) {
  for (let start = 0; start < spans.length; start += 1000) {
    const response = await fetch(`${E2E_BASE_URL}/v1/spans`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ spans: spans.slice(start, start + 1000) }),
    });
    expect(response.ok, await response.text()).toBe(true);
  }
}

/**
 * The room the row gives its name, and whether it lies inside the row's name
 * cell. A short name is narrower than its room, so for the measurement the
 * name holds a long probe text, removed again before anything else runs.
 */
async function nameBox(row: Locator) {
  return row.evaluate((element) => {
    const cell = element.firstElementChild as HTMLElement;
    const name = cell.querySelector(":scope > span.truncate") as HTMLElement;
    const text = name.textContent;
    const probe = document.createElement("span");
    probe.textContent = "W".repeat(300);
    name.append(probe);
    const box = name.getBoundingClientRect();
    const bounds = cell.getBoundingClientRect();
    probe.remove();
    return {
      level: element.getAttribute("aria-level"),
      text,
      marker: cell.querySelector("[data-depth-marker]")?.textContent ?? null,
      width: Math.round(box.width),
      inside: box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5,
    };
  });
}

/** The time axis's shown labels, left to right: no two may touch. */
async function expectAxisLabelsApart(page: Page, label: string) {
  const boxes = await page.locator("[data-axis-label]").evaluateAll((labels) =>
    labels
      .filter((element) => getComputedStyle(element).visibility !== "hidden")
      .map((element) => {
        const box = element.getBoundingClientRect();
        return { text: element.textContent, left: Math.round(box.left), right: Math.round(box.right) };
      })
      .sort((a, b) => a.left - b.left),
  );
  expect(boxes.length, `${label}: ${JSON.stringify(boxes)}`).toBeGreaterThanOrEqual(2);
  for (let index = 1; index < boxes.length; index += 1) {
    const [before, after] = [boxes[index - 1], boxes[index]];
    expect(after!.left, `${label}: ${JSON.stringify(boxes)}`).toBeGreaterThan(before!.right);
  }
}

/** The marker a row shows past the indent cap (4 levels), or none. */
const markerFor = (depth: number) => (depth > 4 ? `↳${depth.toLocaleString("en-US")}` : null);

/** Moves the tree's active row (Home then down, End, or End then up one) and returns it. */
async function rowAt(page: Page, tree: Locator, depth: number | "last" | "before last"): Promise<Locator> {
  await tree.focus();
  await tree.press(typeof depth === "number" ? "Home" : "End");
  if (typeof depth === "number") {
    for (let step = 0; step < depth; step += 1) await tree.press("ArrowDown");
  } else if (depth === "before last") {
    await tree.press("ArrowUp");
  }
  const id = await tree.getAttribute("aria-activedescendant");
  expect(id).not.toBeNull();
  const row = page.locator(`[id="${id}"]`);
  await expect(row).toBeVisible();
  return row;
}

async function expectNameRoom(row: Locator, label: string) {
  const box = await nameBox(row);
  expect(box.inside, `${label}: ${JSON.stringify(box)}`).toBe(true);
  expect(box.width, `${label}: ${JSON.stringify(box)}`).toBeGreaterThanOrEqual(MIN_NAME_PX);
  return box;
}

test("a span 2,000 levels deep keeps room for its name, on the trace page and the diff page", async ({ page }) => {
  test.setTimeout(240_000);
  const apiKey = process.env.E2E_REPLAY_API_KEY ?? "";
  const base = randomBytes(16).toString("hex");
  const replay = randomBytes(16).toString("hex");
  await post(apiKey, chain(base, "d", DEPTH));
  // A replay of it that stopped REPLAYED levels down: the diff shows the rest as one "not run" row.
  await post(
    apiKey,
    chain(
      replay,
      "e",
      REPLAYED,
      { status: "error", error: { type: "ReplayDivergenceError", message: "the replay stopped" } },
      { traceId: base, prefix: "d" },
    ),
  );

  await page.goto(`/traces/${base}`);
  await expect(page).toHaveURL(/\/connect$/);
  await page.getByLabel("API key").fill(apiKey);
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page).toHaveURL(new RegExp(`/traces/${base}$`));

  for (const viewport of VIEWPORTS) {
    const size = `${viewport.width}×${viewport.height}`;
    await page.setViewportSize(viewport);

    await page.goto(`/traces/${base}`);
    const spans = page.getByRole("tree", { name: "Spans" });
    await expect(spans.getByRole("treeitem").first()).toBeVisible();
    await expectAxisLabelsApart(page, `trace page axis, ${size}`);
    for (const depth of [0, 10, 24] as const) {
      const box = await expectNameRoom(await rowAt(page, spans, depth), `trace page, ${size}, depth ${depth}`);
      expect(box).toMatchObject({ level: String(depth + 1), marker: markerFor(depth) });
    }
    const deepest = await expectNameRoom(await rowAt(page, spans, "last"), `trace page, ${size}, depth ${DEPTH - 1}`);
    expect(deepest).toMatchObject({ level: String(DEPTH), text: `step ${DEPTH - 1}`, marker: markerFor(DEPTH - 1) });

    await page.goto(`/diff?base=${base}&head=${replay}`);
    const aligned = page.getByRole("tree", { name: "Aligned spans" });
    await expect(aligned.getByRole("treeitem").first()).toBeVisible();
    for (const depth of [0, 10, 24] as const) {
      const box = await expectNameRoom(await rowAt(page, aligned, depth), `diff page, ${size}, depth ${depth}`);
      expect(box).toMatchObject({ level: String(depth + 1), marker: markerFor(depth) });
    }
    // The replay's deepest span, the row just above the not-run row.
    const replayed = await expectNameRoom(await rowAt(page, aligned, "before last"), `diff page, ${size}, depth ${REPLAYED - 1}`);
    expect(replayed).toMatchObject({ level: String(REPLAYED), text: `step ${REPLAYED - 1}`, marker: markerFor(REPLAYED - 1) });
    // The last row: the spans the replay never ran, as one row at the depth where they start.
    const notRun = await rowAt(page, aligned, "last");
    await expect(notRun).toHaveAttribute("data-state", "not_run");
    const stopped = await expectNameRoom(notRun, `diff page, ${size}, the not-run row`);
    expect(stopped).toMatchObject({ level: String(REPLAYED + 1), marker: markerFor(REPLAYED) });
  }
});
