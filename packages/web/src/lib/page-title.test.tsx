import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, onTestFinished, test } from "vitest";

import type { TraceDiff } from "../api/types";
import { connectedStorage, fakeFetch, jsonResponse, memoryStorage, renderApp, traceSummary } from "../test/helpers";
import { exampleOutline, TRACE_ID } from "../test/spans";
import { diffPageName, tracePageName } from "./page-title";

const REPLAY_ID = "b".repeat(32);
const replayOf = { traceId: TRACE_ID, spanId: "a000000000000003" };

beforeEach(() => {
  document.title = "Reincarn8";
});

function show(path: string, storage = connectedStorage()) {
  const outline = exampleOutline();
  const base = outline.trace;
  const head = { ...base, traceId: REPLAY_ID, replayOf };
  const none = { durationMs: null, inputTokens: null, outputTokens: null, costUsd: null };
  const diff: TraceDiff = {
    relation: "replay",
    base,
    head,
    summary: {
      counts: { same: 0, cached: 0, changed: 0, added: 0, removed: 0, skipped: 0, not_run: 0 },
      totals: { base: none, head: none, delta: none },
      saved: null,
      firstDivergence: null,
    },
    rows: [],
  };
  return renderApp(path, {
    fetchImpl: fakeFetch({
      "/v1/traces": () => jsonResponse({ traces: [traceSummary()], nextCursor: null }),
      [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(outline),
      [`/v1/traces/${REPLAY_ID}`]: () => jsonResponse({ ...outline, trace: head }),
      [`/v1/traces/${"c".repeat(32)}`]: () => jsonResponse({ error: { code: "NOT_FOUND", message: "no such trace" } }, 404),
      "/v1/diff": () => jsonResponse(diff),
    }),
    storage,
  });
}

describe("the tab's title", () => {
  test.each([
    ["the list", "/", "Traces · Reincarn8"],
    ["a trace", `/traces/${TRACE_ID}`, "weather-agent · Reincarn8"],
    ["a replay, which has its source's name", `/traces/${REPLAY_ID}`, "weather-agent (replay) · Reincarn8"],
    ["a trace that does not exist", `/traces/${"c".repeat(32)}`, "Trace not found · Reincarn8"],
    ["a comparison", `/diff?base=${TRACE_ID}&head=${REPLAY_ID}`, "Compare weather-agent runs · Reincarn8"],
    ["a comparison of nothing", "/diff", "Compare traces · Reincarn8"],
    ["an unknown address", "/nowhere", "Page not found · Reincarn8"],
  ])("names %s", async (_page, path, title) => {
    show(path);
    await waitFor(() => expect(document.title).toBe(title));
  });

  test("names the connect page", async () => {
    show("/connect", memoryStorage());
    await waitFor(() => expect(document.title).toBe("Connect · Reincarn8"));
  });

  test("follows the page, and is not changed before the next one has its name", async () => {
    // Every title the tab shows: an effect sets it, a moment after the page is drawn.
    const titles: string[] = [];
    const observer = new MutationObserver(() => {
      if (titles.at(-1) !== document.title) titles.push(document.title);
    });
    observer.observe(document.head, { childList: true, characterData: true, subtree: true });
    onTestFinished(() => observer.disconnect());

    const [trace, comparison, list] = ["weather-agent · Reincarn8", "Compare weather-agent runs · Reincarn8", "Traces · Reincarn8"];
    const { router } = show(`/traces/${TRACE_ID}`);
    await waitFor(() => expect(titles).toEqual([trace]));
    await router.navigate(`/diff?base=${TRACE_ID}&head=${REPLAY_ID}`);
    await waitFor(() => expect(titles).toEqual([trace, comparison]));
    await router.navigate("/");
    await waitFor(() => expect(titles).toEqual([trace, comparison, list]));
    // The comparison is in the cache now: its name still wins.
    await router.navigate(`/diff?base=${TRACE_ID}&head=${REPLAY_ID}`);
    await waitFor(() => expect(titles).toEqual([trace, comparison, list, comparison]));
    await screen.findByRole("heading", { level: 1, name: "Compare traces" });
    expect(titles).toEqual([trace, comparison, list, comparison]);
  });
});

test("a trace with no name, and two with different names", () => {
  expect(tracePageName({ name: null, replayOf: null })).toBe("Unnamed trace");
  expect(tracePageName({ name: null, replayOf })).toBe("Unnamed trace (replay)");
  expect(diffPageName({ name: "one" }, { name: null })).toBe("Compare one and unnamed trace");
});
