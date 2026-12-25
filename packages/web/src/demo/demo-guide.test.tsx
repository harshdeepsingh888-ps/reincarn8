import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";

import type { TraceSummary } from "../api/types";
import { fakeFetch, fakeScreen, connectedStorage, jsonResponse, renderApp, traceSummary } from "../test/helpers";
import { exampleOutline, TRACE_ID } from "../test/spans";
import { resetGuide } from "./DemoExtras";
import { OTHER_RUNS } from "./demo-about";
import { DEMO_RUNS } from "./demo-runs";

// As the demo build does (vite.config.ts); the Dialog's note has its own test in demo-ui.test.tsx.
vi.mock("../components/Extras", () => import("./DemoExtras"));
vi.mock("../components/AppLayout", () => import("./DemoAppLayout"));
vi.mock("../lib/list-path", () => import("./list-path"));

const REPLAY_ID = "b".repeat(32);
const FAILED_SPAN = "a000000000000003";
const DIFF = `/diff?base=${TRACE_ID}&head=${REPLAY_ID}`;

const otherId = (index: number) => String(index).repeat(32);
const RUNS: TraceSummary[] = [
  ...OTHER_RUNS.map(({ name }, index) => traceSummary({ traceId: otherId(index + 1), name })),
  traceSummary({ traceId: REPLAY_ID, replayOf: { traceId: TRACE_ID, spanId: FAILED_SPAN } }),
  traceSummary({ traceId: TRACE_ID }),
];

/** The demo's runs: weather-agent, whose get_weather failed, and its replay from that call. */
function demo() {
  const outline = exampleOutline();
  const replay = {
    ...outline,
    trace: { ...outline.trace, traceId: REPLAY_ID, replayOf: { traceId: TRACE_ID, spanId: FAILED_SPAN } },
  };
  return fakeFetch({
    "/v1/traces": (url) => {
      const replayOf = url.searchParams.get("replayOf");
      const traces = replayOf === null ? RUNS : RUNS.filter((run) => run.replayOf?.traceId === replayOf);
      return jsonResponse({ traces, nextCursor: null });
    },
    [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(outline),
    [`/v1/traces/${REPLAY_ID}`]: () => jsonResponse(replay),
  });
}

const open = (path: string) => renderApp(path, { fetchImpl: demo(), storage: connectedStorage() });

beforeEach(() => {
  resetGuide();
});

describe("the demo's list of runs", () => {
  test("says what Reincarn8 does, which run to open first and why, and what each other run shows", async () => {
    open("/traces");
    const intro = await screen.findByRole("region", { name: "About this demo" });
    expect(intro).toHaveTextContent(
      "Reincarn8 records each step of an AI agent's run, replays it from any step with the steps before it served from the recording, and turns the run into an offline test.",
    );
    expect(intro).toHaveTextContent(
      "Start here: weather-agent, whose first get_weather call timed out. Replay the run from that call, then compare the two.",
    );
    // The run that was replayed, not its replay, which has the same name.
    expect(await within(intro).findByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/${TRACE_ID}`);
    const others = within(within(intro).getByRole("list", { name: "Other runs" }));
    OTHER_RUNS.forEach(({ name }, index) => {
      expect(others.getByRole("link", { name })).toHaveAttribute("href", `/traces/${otherId(index + 1)}`);
    });
    expect(others.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "demo-failed-booking: a run that fails. book_table timed out three times: the agent retried the first two (recovered) and gave up after the third.",
      "demo-looping-agent: a run that loops. search_docs ran five times with the same input.",
      "demo-research-agent: the biggest run, with costs.",
    ]);
  });

  test("names every run the demo has", () => {
    expect([...OTHER_RUNS.map(({ name }) => name), "weather-agent"].sort()).toEqual([...new Set(DEMO_RUNS)].sort());
  });

  test("has no Live, and a run's page has no introduction and no Refresh", async () => {
    const { router } = open("/traces");
    await screen.findByRole("table");
    expect(screen.queryByRole("button", { name: "Live" })).not.toBeInTheDocument();

    await router.navigate(`/traces/${TRACE_ID}`);
    await screen.findByRole("tree", { name: "Spans" });
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "About this demo" })).not.toBeInTheDocument();
  });
});

describe("the guide on the run that was replayed", () => {
  test("its three steps open the failed call, its replay dialog and the comparison", async () => {
    const user = userEvent.setup();
    const { router } = open(`/traces/${TRACE_ID}`);
    const guide = await screen.findByRole("region", { name: "Guide" });
    expect(within(guide).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "1.Open the failed get_weather",
      "2.Replay from get_weather",
      "3.Compare with the recorded replay",
    ]);
    // The recorded replay is in sight too.
    expect(screen.getByRole("button", { name: /Replays \(1\)/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("list", { name: "Replays of this trace" })).toBeVisible();

    await user.click(within(guide).getByRole("button", { name: "Open the failed get_weather" }));
    expect(router.state.location.search).toBe(`?span=${FAILED_SPAN}`);
    expect(
      within(screen.getByRole("region", { name: "Selected span" })).getByRole("heading", { name: /get_weather/ }),
    ).toBeInTheDocument();

    const second = within(guide).getByRole("button", { name: "Replay from get_weather" });
    await user.click(second);
    expect(await screen.findByRole("dialog", { name: "Replay from get_weather" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(second).toHaveFocus();

    await user.click(within(guide).getByRole("link", { name: "Compare with the recorded replay" }));
    await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe(DIFF));
  });

  test("comes with the page, however late the replays are, so the tree under it does not move", async () => {
    const inner = demo();
    let answer = () => {};
    const asked = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const fetchImpl = Object.assign(
      async (input: string, init: RequestInit) => {
        if (new URL(input).searchParams.has("replayOf")) {
          await asked;
        }
        return inner(input, init);
      },
      { calls: inner.calls },
    );
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl, storage: connectedStorage() });

    await waitFor(() => expect(inner.calls.some(({ url }) => url.pathname === `/v1/traces/${TRACE_ID}`)).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("tree", { name: "Spans" })).toBeNull();
    answer();
    await screen.findByRole("tree", { name: "Spans" });
    // At once with the tree: not awaited.
    expect(screen.getByRole("region", { name: "Guide" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Replays of this trace" })).toBeInTheDocument();
  });

  test("the second step works first, with nothing selected", async () => {
    const user = userEvent.setup();
    const { router } = open(`/traces/${TRACE_ID}`);
    const guide = await screen.findByRole("region", { name: "Guide" });
    await user.click(within(guide).getByRole("button", { name: "Replay from get_weather" }));
    expect(await screen.findByRole("dialog", { name: "Replay from get_weather" })).toBeInTheDocument();
    expect(router.state.location.search).toBe(`?span=${FAILED_SPAN}`);
  });

  test("on a phone, the first step brings the call's details into view", async () => {
    const user = userEvent.setup();
    const phone = fakeScreen({ oneColumn: true });
    try {
      open(`/traces/${TRACE_ID}`);
      const guide = await screen.findByRole("region", { name: "Guide" });
      await user.click(within(guide).getByRole("button", { name: "Open the failed get_weather" }));
      await waitFor(() => expect(phone.scrolls.map(({ to }) => to)).toContain("Selected span"));
    } finally {
      phone.restore();
    }
  });

  test("closed, it stays closed, and the replays start closed, for the rest of the visit", async () => {
    const user = userEvent.setup();
    const { router } = open(`/traces/${TRACE_ID}`);
    const guide = await screen.findByRole("region", { name: "Guide" });
    await user.click(within(guide).getByRole("button", { name: "Close the guide" }));
    expect(guide).not.toBeInTheDocument();

    await router.navigate("/traces");
    await screen.findByRole("table");
    await router.navigate(`/traces/${TRACE_ID}`);
    expect(await screen.findByRole("button", { name: /Replays \(1\)/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Guide" })).not.toBeInTheDocument();
  });

  test("is not on a run with no recorded replay", async () => {
    open(`/traces/${REPLAY_ID}`);
    await screen.findByRole("tree", { name: "Spans" });
    await screen.findByRole("note", { name: "Replay" });
    expect(screen.queryByRole("region", { name: "Guide" })).not.toBeInTheDocument();
  });
});

describe("the replay dialog, when a replay of the trace is recorded", () => {
  async function dialogFrom(spanId: string) {
    const user = userEvent.setup();
    const view = open(`/traces/${TRACE_ID}?span=${spanId}`);
    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    const dialog = await screen.findByRole("dialog");
    return { user, ...view, recorded: await within(dialog).findByTestId("recorded-replay") };
  }

  test("from the span it was replayed from: links to that replay and to the comparison", async () => {
    const { user, router, recorded } = await dialogFrom(FAILED_SPAN);
    expect(recorded).toHaveTextContent("This replay is already recorded.");
    expect(within(recorded).getByRole("link", { name: "Compare it with this run" })).toHaveAttribute("href", DIFF);
    await user.click(within(recorded).getByRole("link", { name: "Open the replay" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/traces/${REPLAY_ID}`));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  test("from the retry, which has the same name: says the recorded one starts at the failed call", async () => {
    const { recorded } = await dialogFrom("a000000000000004");
    expect(recorded).toHaveTextContent("A replay of this run from the failed get_weather is already recorded.");
    expect(within(recorded).getByRole("link", { name: "Compare it with this run" })).toHaveAttribute("href", DIFF);
  });
});
