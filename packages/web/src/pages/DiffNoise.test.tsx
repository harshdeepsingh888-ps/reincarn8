import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type { DiffRow, DiffState, DivergenceClass, SpanBrief, TraceDiff } from "../api/types";
import { DivergenceBadge } from "../components/DivergenceBadge";
import { HIDE_WORDING_KEY } from "../lib/use-hide-wording";
import { connectedStorage, jsonResponse, renderApp, traceSummary } from "../test/helpers";

const BASE = "a".repeat(32);
const HEAD = "b".repeat(32);
const PATH = `/diff?base=${BASE}&head=${HEAD}`;

function brief(spanId: string, name: string, overrides: Partial<SpanBrief> = {}): SpanBrief {
  return {
    spanId,
    parentSpanId: null,
    name,
    kind: "tool",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:01.000Z",
    durationMs: 1000,
    sequence: 1,
    error: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    hasInput: true,
    hasOutput: true,
    replayMode: null,
    ...overrides,
  };
}

const NO_NUMBERS = { durationMs: null, inputTokens: null, outputTokens: null, costUsd: null };

function changed(depth: number, n: number, name: string, kind: SpanBrief["kind"], divergence: DivergenceClass, changes: DiffRow["changes"]): DiffRow {
  const parentSpanId = depth === 0 ? null : undefined;
  return {
    key: `a00000000000000${n}:b00000000000000${n}`,
    depth,
    base: brief(`a00000000000000${n}`, name, { kind, ...(parentSpanId === null ? {} : { parentSpanId: "a000000000000001" }) }),
    head: brief(`b00000000000000${n}`, name, { kind, ...(parentSpanId === null ? {} : { parentSpanId: "b000000000000001" }) }),
    state: "changed",
    changes,
    divergence,
    deltas: NO_NUMBERS,
  };
}

/** A replay that reworded its agent and its chat, and called get_weather for another city. */
const ROWS: DiffRow[] = [
  changed(0, 1, "weather-agent", "agent", "wording", ["output"]),
  changed(1, 2, "chat", "llm", "wording", ["output"]),
  changed(1, 3, "get_weather", "tool", "arguments", ["input", "output"]),
];

function diffFixture(rows: DiffRow[], firstNonWordingDivergence: string | null): TraceDiff {
  const counts: Record<DiffState, number> = { same: 0, changed: 0, added: 0, removed: 0, cached: 0, skipped: 0, not_run: 0 };
  const divergences: Record<DivergenceClass, number> = { status: 0, path: 0, arguments: 0, wording: 0 };
  for (const each of rows) {
    counts[each.state] += 1;
    if (each.divergence) divergences[each.divergence] += 1;
  }
  return {
    relation: "replay",
    base: traceSummary({ traceId: BASE, name: "weather-agent" }),
    head: traceSummary({ traceId: HEAD, name: "weather-agent", replayOf: { traceId: BASE, spanId: "a000000000000002" } }),
    summary: {
      counts,
      totals: { base: NO_NUMBERS, head: NO_NUMBERS, delta: NO_NUMBERS },
      saved: null,
      firstDivergence: "a000000000000002:b000000000000002",
      divergences,
      firstNonWordingDivergence,
    },
    rows,
  };
}

/** /v1/diff answers `diff`; a span's payloads are not needed here. */
function server(diff: TraceDiff) {
  return Object.assign(
    async (input: string) =>
      new URL(input).pathname === "/v1/diff"
        ? jsonResponse(diff)
        : jsonResponse({ error: { code: "NOT_FOUND", message: "Span not found" } }, 404),
    { calls: [] },
  );
}

function treeItem(name: RegExp) {
  return within(screen.getByRole("tree", { name: "Aligned spans" })).getByRole("treeitem", { name });
}

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

describe("divergence classes on the diff page", () => {
  test("a badge says each row's class, described on hover", () => {
    render(<DivergenceBadge divergence="arguments" />);
    expect(screen.getByText("arguments")).toHaveAttribute("title", "The same step with other parameters: other tool arguments, or another model.");
    const { container } = render(<DivergenceBadge divergence={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  test("wording-only changes are hidden by default; the jump goes to the first that is not wording", async () => {
    const user = userEvent.setup();
    const { router } = renderApp(PATH, { fetchImpl: server(diffFixture(ROWS, "a000000000000003:b000000000000003")), storage: connectedStorage() });

    const toggle = await screen.findByRole("checkbox", { name: "Hide wording-only changes" });
    expect(toggle).toBeChecked();
    const classes = screen.getByRole("list", { name: "Divergences by class" });
    expect(within(classes).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "1arguments the same step with other arguments or another model",
      "2wording the same step with other text",
    ]);
    // Hidden: a reworded row is greyed out with a "wording" chip for its state, its name unchanged;
    // the argument change keeps its badges.
    const chat = treeItem(/^chat, llm, changed: output differ \(wording\)$/);
    expect(chat).toHaveAttribute("data-muted", "true");
    expect(chat).toHaveTextContent(/^wording/);
    expect(chat).not.toHaveTextContent("changed");
    expect(treeItem(/^get_weather/)).not.toHaveAttribute("data-muted");
    expect(treeItem(/^get_weather, tool, changed: input, output differ \(arguments\)/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Jump to first divergence" }));
    expect(router.state.location.search).toContain("row=a000000000000003%3Ab000000000000003");
  });

  test("turned off, the setting is remembered, wording rows show again and the jump goes to the first divergence", async () => {
    const user = userEvent.setup();
    const first = renderApp(PATH, { fetchImpl: server(diffFixture(ROWS, "a000000000000003:b000000000000003")), storage: connectedStorage() });
    await user.click(await screen.findByRole("checkbox", { name: "Hide wording-only changes" }));
    expect(window.localStorage.getItem(HIDE_WORDING_KEY)).toBe("false");
    first.unmount();

    const { router } = renderApp(PATH, { fetchImpl: server(diffFixture(ROWS, "a000000000000003:b000000000000003")), storage: connectedStorage() });
    expect(await screen.findByRole("checkbox", { name: "Hide wording-only changes" })).not.toBeChecked();
    const chat = treeItem(/^chat, llm, changed: output differ \(wording\)/);
    expect(chat).not.toHaveAttribute("data-muted");
    expect(chat).toHaveTextContent(/changed/);
    await user.click(screen.getByRole("button", { name: "Jump to first divergence" }));
    expect(router.state.location.search).toContain("row=a000000000000002%3Ab000000000000002");
  });

  test("with no wording-only change there is nothing to hide, so no checkbox", async () => {
    renderApp(PATH, { fetchImpl: server(diffFixture(ROWS.slice(2), "a000000000000003:b000000000000003")), storage: connectedStorage() });
    const classes = await screen.findByRole("list", { name: "Divergences by class" });
    expect(within(classes).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("checkbox", { name: "Hide wording-only changes" })).toBeNull();
  });

  test("a reworded replay with nothing else changed says only wording differs", async () => {
    renderApp(PATH, { fetchImpl: server(diffFixture(ROWS.slice(0, 2), null)), storage: connectedStorage() });
    expect(await screen.findByText("Only wording differs: the runs take the same path, with the same tool calls.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Jump to first divergence" })).toBeNull();
  });
});
