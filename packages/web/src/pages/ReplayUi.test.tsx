import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test } from "vitest";

import type { SpanOutlineNode, TraceOutline, TracePage } from "../api/types";
import { resetLanguage } from "../components/LanguageTabs";
import { docUrl } from "../lib/repo";
import { connectedStorage, fakeFetch, jsonResponse, renderApp, traceSummary } from "../test/helpers";
import { at, exampleOutline, outlineSpan, TRACE_ID } from "../test/spans";

const REPLAY_ID = "b".repeat(32);
const OTHER_REPLAY_ID = "c".repeat(32);

afterEach(() => resetLanguage());

/** The example trace as a replay of TRACE_ID from its failed get_weather. */
function replayOutline(): TraceOutline {
  const outline = exampleOutline();
  return {
    ...outline,
    trace: { ...outline.trace, traceId: REPLAY_ID, replayOf: { traceId: TRACE_ID, spanId: "a000000000000003" } },
  };
}

function page(traces: TracePage["traces"], nextCursor: string | null = null): TracePage {
  return { traces, nextCursor };
}

/** A server with the given outlines, ?replayOf= answered from `replays`, and 404 for `missing` traces. */
function server(outlines: TraceOutline[], replays: Record<string, TracePage> = {}, missing: string[] = []) {
  const handlers: Parameters<typeof fakeFetch>[0] = {
    "/v1/traces": (url) => {
      const replayOf = url.searchParams.get("replayOf");
      return jsonResponse(replayOf === null ? page([]) : (replays[replayOf] ?? page([])));
    },
  };
  for (const outline of outlines) {
    handlers[`/v1/traces/${outline.trace.traceId}`] = () => jsonResponse(outline);
  }
  for (const traceId of missing) {
    handlers[`/v1/traces/${traceId}`] = () =>
      jsonResponse({ error: { code: "NOT_FOUND", message: `Trace ${traceId} not found` } }, 404);
  }
  return fakeFetch(handlers);
}

describe("replays in the trace list", () => {
  test("a replay has a Replay badge; its link text stays the trace name", async () => {
    renderApp("/", {
      fetchImpl: fakeFetch({
        "/v1/traces": () =>
          jsonResponse(
            page([
              traceSummary({ traceId: REPLAY_ID, replayOf: { traceId: TRACE_ID, spanId: "a000000000000003" } }),
              traceSummary(),
            ]),
          ),
      }),
      storage: connectedStorage(),
    });

    const rows = await screen.findAllByRole("row");
    const replay = within(rows[1] as HTMLElement);
    expect(replay.getByText("Replay")).toHaveAttribute("title", `Replay of trace ${TRACE_ID}`);
    expect(replay.getByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/${REPLAY_ID}`);
    expect(within(rows[2] as HTMLElement).queryByText("Replay")).not.toBeInTheDocument();
  });
});

describe("replays on the trace detail page", () => {
  test("a replay says what it replays, from which span, and links to the comparison", async () => {
    renderApp(`/traces/${REPLAY_ID}`, { fetchImpl: server([replayOutline(), exampleOutline()]), storage: connectedStorage() });

    const banner = await screen.findByRole("note", { name: "Replay" });
    await waitFor(() => expect(banner).toHaveTextContent("Replay of weather-agent from get_weather"));
    expect(within(banner).getByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/${TRACE_ID}`);
    expect(within(banner).getByRole("link", { name: "get_weather" })).toHaveAttribute(
      "href",
      `/traces/${TRACE_ID}?span=a000000000000003`,
    );
    expect(within(banner).getByRole("link", { name: "Compare with source" })).toHaveAttribute(
      "href",
      `/diff?base=${TRACE_ID}&head=${REPLAY_ID}`,
    );
  });

  test("a full replay says so, its calls served from the recording, and links to the comparison", async () => {
    const full = replayOutline();
    full.trace = { ...full.trace, replayOf: { traceId: TRACE_ID, spanId: null } };
    renderApp(`/traces/${REPLAY_ID}`, { fetchImpl: server([full, exampleOutline()]), storage: connectedStorage() });

    const banner = await screen.findByRole("note", { name: "Replay" });
    await waitFor(() => expect(banner).toHaveTextContent("A full replay of weather-agent: its calls are served from the recording"));
    expect(within(banner).getByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/${TRACE_ID}`);
    expect(within(banner).getByRole("link", { name: "Compare with source" })).toHaveAttribute(
      "href",
      `/diff?base=${TRACE_ID}&head=${REPLAY_ID}`,
    );
    expect(within(banner).getAllByRole("link")).toHaveLength(2);
  });

  test("a full replay whose source this server does not have says so, with no comparison", async () => {
    const full = replayOutline();
    full.trace = { ...full.trace, replayOf: { traceId: TRACE_ID, spanId: null } };
    renderApp(`/traces/${REPLAY_ID}`, { fetchImpl: server([full], {}, [TRACE_ID]), storage: connectedStorage() });

    const banner = await screen.findByRole("note", { name: "Replay" });
    await waitFor(() =>
      expect(banner).toHaveTextContent(
        `A full replay of trace ${TRACE_ID}. This server does not have that trace: it may have been deleted.`,
      ),
    );
    expect(within(banner).queryByRole("link")).not.toBeInTheDocument();
  });

  test("a replay whose source this server does not have shows the ids, and no comparison", async () => {
    renderApp(`/traces/${REPLAY_ID}`, {
      fetchImpl: server([replayOutline()], {}, [TRACE_ID]),
      storage: connectedStorage(),
    });

    const banner = await screen.findByRole("note", { name: "Replay" });
    await waitFor(() => expect(banner).toHaveTextContent("This server does not have that trace: it may have been deleted."));
    expect(banner).toHaveTextContent(TRACE_ID);
    expect(within(banner).queryByRole("link")).not.toBeInTheDocument();
  });

  test("a trace with replays lists them, each with a Compare link", async () => {
    const user = userEvent.setup();
    const replays = page([
      traceSummary({ traceId: OTHER_REPLAY_ID, status: "error", startTime: at(9000) }),
      traceSummary({ traceId: REPLAY_ID, startTime: at(8000) }),
    ]);
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: server([exampleOutline()], { [TRACE_ID]: replays }),
      storage: connectedStorage(),
    });

    const toggle = await screen.findByRole("button", { name: "Replays (2)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);

    const list = screen.getByRole("list", { name: "Replays of this trace" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0] as HTMLElement).getByText("Error")).toBeInTheDocument();
    expect(within(items[0] as HTMLElement).getByRole("link", { name: "Compare" })).toHaveAttribute(
      "href",
      `/diff?base=${TRACE_ID}&head=${OTHER_REPLAY_ID}`,
    );
    expect(within(items[1] as HTMLElement).getAllByRole("link")[0]).toHaveAttribute("href", `/traces/${REPLAY_ID}`);
    // Not a replay itself: no banner.
    expect(screen.queryByRole("note", { name: "Replay" })).not.toBeInTheDocument();
  });

  test("more replays than one page shows the count as a lower bound", async () => {
    const many = page(
      Array.from({ length: 50 }, (_, index) => traceSummary({ traceId: index.toString(16).padStart(32, "0") })),
      "next",
    );
    renderApp(`/traces/${TRACE_ID}`, {
      fetchImpl: server([exampleOutline()], { [TRACE_ID]: many }),
      storage: connectedStorage(),
    });

    expect(await screen.findByRole("button", { name: "Replays (50+)" })).toBeInTheDocument();
  });

  test("a trace with no replays shows no Replays control", async () => {
    const fetchImpl = server([exampleOutline()]);
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl, storage: connectedStorage() });

    await screen.findByRole("tree", { name: "Spans" });
    await waitFor(() => expect(fetchImpl.calls.some((call) => call.url.searchParams.has("replayOf"))).toBe(true));
    expect(screen.queryByRole("button", { name: /Replays/ })).not.toBeInTheDocument();
  });
});

describe("Replay from here", () => {
  test("shows the code to run, with both ids, and what will be served from the recording", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000003`, {
      fetchImpl: server([exampleOutline()]),
      storage: connectedStorage(),
    });

    const open = await screen.findByRole("button", { name: "Replay from here" });
    await user.click(open);

    const dialog = screen.getByRole("dialog", { name: "Replay from get_weather" });
    expect(dialog).toHaveFocus();
    // Not inside the panel, whose sticky heading is a layer below the app's header.
    expect(screen.getByRole("region", { name: "Selected span" })).not.toContainElement(dialog);
    expect(within(dialog).getByTestId("replay-served")).toHaveTextContent(
      "1 step (200 tokens, $0.000039) will be served from the recording.",
    );
    const code = within(dialog).getByText(/r8\.replay\(/);
    expect(code.textContent).toContain(`  {\n    sourceTraceId: "${TRACE_ID}",\n    fromSpanId: "a000000000000003",\n  },`);
    expect(code.textContent).toContain("console.log(result.traceId, result.divergences);");

    await user.click(within(dialog).getByRole("button", { name: "Copy the TypeScript replay code" }));
    expect(await navigator.clipboard.readText()).toBe(code.textContent);

    const docs = within(dialog).getByRole("link", { name: "docs/REPLAY.md" });
    expect(docs).toHaveAttribute("href", docUrl("REPLAY.md"));
    // In a new tab: this dialog stays open.
    expect(docs).toHaveAttribute("target", "_blank");

    // Tab stays in the dialog; Escape closes it and gives focus back.
    await user.tab();
    await user.tab();
    await user.tab();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(open).toHaveFocus();
  });

  test("has the code in Python too, and the choice holds for other spans and for Make this a test", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000003`, {
      fetchImpl: server([exampleOutline()]),
      storage: connectedStorage(),
    });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    let dialog = screen.getByRole("dialog", { name: "Replay from get_weather" });
    expect(within(dialog).getByRole("tab", { name: "TypeScript" })).toHaveAttribute("aria-selected", "true");
    expect(dialog).toHaveTextContent("unless you list it in liveTools.");
    expect(dialog).toHaveTextContent(
      "It awaits, so run it as a .mts file, or put the part after the import inside an async function.",
    );
    await user.click(within(dialog).getByRole("tab", { name: "Python" }));
    const code = within(within(dialog).getByRole("tabpanel", { name: "Python" })).getByText(/r8\.replay\(/);
    expect(code.textContent).toBe(
      [
        "# Your agent's entry point, and the r8 it is traced with.",
        "from agent import r8, run_agent",
        "",
        "result = r8.replay(",
        "    run_agent,  # called as the recorded run was",
        `    source_trace_id="${TRACE_ID}",`,
        '    from_span_id="a000000000000003",',
        ")",
        "print(result.trace_id, result.divergences)",
      ].join("\n"),
    );
    // The option by its Python name; what is served does not depend on the language.
    expect(dialog).toHaveTextContent("unless you list it in live_tools.");
    expect(dialog).not.toHaveTextContent("liveTools");
    expect(dialog).not.toHaveTextContent("It awaits");
    expect(within(dialog).getByTestId("replay-served")).toHaveTextContent("1 step (200 tokens, $0.000039)");
    expect(within(dialog).queryByRole("button", { name: "Copy the TypeScript replay code" })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Copy the Python replay code" }));
    expect(await navigator.clipboard.readText()).toBe(code.textContent);
    await user.keyboard("{Escape}");

    await user.click(within(screen.getByRole("tree")).getAllByText("get_weather")[1] as HTMLElement);
    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    dialog = screen.getByRole("dialog", { name: "Replay from get_weather" });
    expect(within(dialog).getByRole("tab", { name: "Python" })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByText(/r8\.replay\(/).textContent).toContain('from_span_id="a000000000000004"');
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Make this a test" }));
    dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    expect(await within(dialog).findByRole("tab", { name: "Python" })).toHaveAttribute("aria-selected", "true");
  });

  test("from the root or the first call nothing is served, and the dialog says so with no zeros", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([exampleOutline()]), storage: connectedStorage() });
    const tree = await screen.findByRole("tree");

    for (const [index, spanId] of ["a000000000000001", "a000000000000002"].entries()) {
      await user.click(within(tree).getAllByRole("treeitem")[index] as HTMLElement);
      await user.click(screen.getByRole("button", { name: "Replay from here" }));
      expect(within(screen.getByRole("dialog")).getByText(/r8\.replay\(/).textContent).toContain(`fromSpanId: "${spanId}"`);
      expect(screen.getByTestId("replay-served").textContent).toBe(
        "Nothing before this span can be served, so the whole run is live.",
      );
      await user.keyboard("{Escape}");
    }
  });

  test("a model call without a cost leaves the cost out; steps that spent nothing show no zeros", async () => {
    const user = userEvent.setup();
    const servedLine = async (first: Partial<SpanOutlineNode>) => {
      const outline = exampleOutline();
      Object.assign(outline.spans[0]?.children[0] ?? {}, first);
      const { unmount } = renderApp(`/traces/${TRACE_ID}?span=a000000000000003`, {
        fetchImpl: server([outline]),
        storage: connectedStorage(),
      });
      await user.click(await screen.findByRole("button", { name: "Replay from here" }));
      const line = screen.getByTestId("replay-served").textContent;
      unmount();
      return line;
    };

    expect(await servedLine({ costUsd: null })).toBe("1 step (200 tokens) will be served from the recording.");
    expect(await servedLine({ kind: "tool", costUsd: null, inputTokens: null, outputTokens: null })).toBe(
      "1 step will be served from the recording.",
    );
  });

  test("a served cost the server estimated shows ≈, with the price date on hover", async () => {
    const outline = exampleOutline();
    const chat = outline.spans[0]?.children.find((span) => span.spanId === "a000000000000002");
    if (chat === undefined) {
      throw new Error("fixture has the first chat");
    }
    chat.costSource = "estimated";
    const inner = server([outline]);
    const fetchImpl = Object.assign(
      async (input: string, init: RequestInit) =>
        new URL(input).pathname === "/v1/pricing"
          ? jsonResponse({ estimating: true, tableDate: "2026-12-14", overridesTableDate: null })
          : inner(input, init),
      { calls: inner.calls },
    );
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000003`, { fetchImpl, storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    const served = screen.getByTestId("replay-served");
    expect(served).toHaveTextContent("1 step (200 tokens, ≈$0.000039) will be served from the recording.");
    await waitFor(
      () => expect(within(served).getByText("≈$0.000039")).toHaveAttribute("title", "Estimated from list prices dated 2026-12-14"),
      { timeout: 5000 },
    );
  });

  test("from the last call, every earlier call is served; the backdrop closes the dialog", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000005`, {
      fetchImpl: server([exampleOutline()]),
      storage: connectedStorage(),
    });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    expect(screen.getByTestId("replay-served")).toHaveTextContent(
      // The two get_weather calls are tools, which add nothing to the cost.
      "3 steps (200 tokens, $0.000039) will be served from the recording.",
    );
    await user.click(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("a replay the SDK would refuse says so and why, keeps the code, and moves to the call that cannot be served", async () => {
    const outline = exampleOutline();
    const retried = outline.spans[0]?.children.find((span) => span.spanId === "a000000000000004");
    if (retried === undefined) {
      throw new Error("fixture has the retried get_weather");
    }
    retried.unservable = "it returned an iterator, whose values were not recorded";
    const user = userEvent.setup();
    const { router } = renderApp(`/traces/${TRACE_ID}?span=a000000000000005`, {
      fetchImpl: server([outline]),
      storage: connectedStorage(),
    });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    let dialog = screen.getByRole("dialog", { name: "Replay from openai.chat.completions.create" });
    const note = within(dialog).getByRole("note", { name: "Replay refused" });
    expect(note).toHaveTextContent(
      "The SDK will refuse this replay. It needs the recorded result of get_weather, but it returned an iterator, whose values were not recorded.",
    );
    expect(note).not.toHaveTextContent("It is the first of");
    // The summary and the code stay: the user may run it all the same.
    expect(within(dialog).getByTestId("replay-served")).toHaveTextContent(
      "3 steps (200 tokens, $0.000039) would be served from the recording.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Copy the TypeScript replay code" }));
    expect(await navigator.clipboard.readText()).toContain('fromSpanId: "a000000000000005"');

    // The other get_weather, which failed first, is not the one: the dialog goes to the span itself.
    await user.click(within(note).getByRole("button", { name: "Replay from get_weather instead" }));
    dialog = screen.getByRole("dialog", { name: "Replay from get_weather" });
    expect(dialog).toHaveFocus();
    expect(router.state.location.search).toBe("?span=a000000000000004");
    expect(within(dialog).queryByRole("note")).toBeNull();
    expect(within(dialog).getByTestId("replay-served")).toHaveTextContent(
      "2 steps (200 tokens, $0.000039) will be served from the recording.",
    );
    expect(within(dialog).getByText(/r8\.replay\(/).textContent).toContain('fromSpanId: "a000000000000004"');

    // Its span is selected behind it, and closing gives focus to that span's button.
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Replay from here" })).toHaveFocus();
    expect(within(screen.getByRole("tree")).getByRole("treeitem", { selected: true })).toHaveAttribute("id", "span-row-a000000000000004");

    // Closed for good: selecting the first span again opens nothing.
    await user.click(within(screen.getByRole("tree")).getAllByText("openai.chat.completions.create")[1] as HTMLElement);
    expect(router.state.location.search).toBe("?span=a000000000000005");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("a dialog left by going to another span does not open again with its span", async () => {
    const user = userEvent.setup();
    const { router } = renderApp(`/traces/${TRACE_ID}?span=a000000000000003`, {
      fetchImpl: server([exampleOutline()]),
      storage: connectedStorage(),
    });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    expect(screen.getByRole("dialog", { name: "Replay from get_weather" })).toBeInTheDocument();
    await act(() => router.navigate(`/traces/${TRACE_ID}?span=a000000000000005`));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await act(() => router.navigate(`/traces/${TRACE_ID}?span=a000000000000003`));
    expect(screen.getByRole("button", { name: "Replay from here" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("with several calls that cannot be served, the note names the first and counts them", async () => {
    const outline = exampleOutline();
    for (const span of outline.spans[0]?.children ?? []) {
      span.unservable = "it was recorded with captureContent: false / capture_content=False";
    }
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}?span=a000000000000005`, { fetchImpl: server([outline]), storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Replay from here" }));
    expect(screen.getByRole("note", { name: "Replay refused" })).toHaveTextContent(
      "the recorded result of openai.chat.completions.create, but it was recorded with captureContent: false / capture_content=False. It is the first of 3 such steps.",
    );
  });

  test("is disabled, with the reason, on every span of a trace with a span with no sequence", async () => {
    const outline = exampleOutline();
    const legacy = outlineSpan({ spanId: "a0000000000000ff", name: "legacy step", sequence: null });
    const root = outline.spans[0];
    if (root === undefined) {
      throw new Error("fixture has a root");
    }
    root.children.push({ ...legacy, parentSpanId: root.spanId });
    const { router } = renderApp(`/traces/${TRACE_ID}?span=a0000000000000ff`, {
      fetchImpl: server([outline]),
      storage: connectedStorage(),
    });

    const reason = /^This trace can't be replayed: its span "legacy step" \(a0000000000000ff\) has no sequence number/;
    const button = await screen.findByRole("button", { name: "Replay from here" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(reason);
    // It can still take focus, so the reason can be read; it opens nothing.
    button.focus();
    expect(button).toHaveFocus();
    await userEvent.setup().click(button);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await act(() => router.navigate(`/traces/${TRACE_ID}?span=a000000000000003`));
    expect(screen.getByRole("button", { name: "Replay from here" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Replay from here" })).toHaveAccessibleDescription(reason);
    // "Make this a test" says the same, then where to read about tests.
    expect(screen.getByRole("button", { name: "Make this a test" })).toHaveAccessibleDescription(reason);
  });
});
