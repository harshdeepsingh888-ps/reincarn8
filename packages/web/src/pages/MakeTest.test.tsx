import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test } from "vitest";

import type { SpanDetail, SpanOutlineNode, TraceDiff, TraceOutline } from "../api/types";
import { resetLanguage } from "../components/LanguageTabs";
import { docUrl } from "../lib/repo";
import { connectedStorage, jsonResponse, renderApp, TEST_KEY, traceSummary } from "../test/helpers";
import { exampleOutline, TRACE_ID } from "../test/spans";

const HEAD = "b".repeat(32);

afterEach(() => resetLanguage());
const ANSWER = "Yes, take an umbrella in Oslo: 7°C and rain.\nThe forecast says so all day.";

function mapSpans(spans: SpanOutlineNode[], change: (span: SpanOutlineNode) => SpanOutlineNode): SpanOutlineNode[] {
  return spans.map((span) => change({ ...span, children: mapSpans(span.children, change) }));
}

/** A server with these traces, their replays (none) and each root span's output. */
function server(outlines: TraceOutline[], extra: Record<string, unknown> = {}) {
  const calls: URL[] = [];
  const fetchImpl = async (input: string) => {
    const url = new URL(input);
    calls.push(url);
    if (url.pathname === "/v1/traces") {
      return jsonResponse({ traces: [], nextCursor: null });
    }
    if (url.pathname in extra) {
      return jsonResponse(extra[url.pathname]);
    }
    for (const outline of outlines) {
      const { trace } = outline;
      if (url.pathname === `/v1/traces/${trace.traceId}`) {
        return jsonResponse(outline);
      }
      if (url.pathname === `/v1/traces/${trace.traceId}/spans/${trace.rootSpanId}`) {
        const root = outline.spans[0] as SpanOutlineNode;
        const detail: SpanDetail = {
          traceId: trace.traceId,
          spanId: root.spanId,
          parentSpanId: null,
          name: root.name,
          kind: root.kind,
          status: root.status,
          startTime: root.startTime,
          endTime: root.endTime,
          durationMs: root.durationMs,
          sequence: root.sequence,
          error: null,
          model: null,
          provider: null,
          inputTokens: null,
          outputTokens: null,
          costUsd: null,
          attributes: {},
          input: "Do I need an umbrella in Oslo?",
          output: ANSWER,
        };
        return jsonResponse({ span: detail });
      }
    }
    return jsonResponse({ error: { code: "NOT_FOUND", message: `no ${url.pathname}` } }, 404);
  };
  return Object.assign(fetchImpl, { calls });
}

function codeBlock(dialog: HTMLElement, label: string): string {
  const copy = within(dialog).getByRole("button", { name: `Copy the ${label}` });
  const block = copy.closest("div.rounded-md") as HTMLElement;
  return block.querySelector("code")?.textContent ?? "";
}

describe("Make this a test, on the trace detail page", () => {
  test("gives the pull command and an outcome test, in TypeScript and Python, each copied whole", async () => {
    const user = userEvent.setup();
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([exampleOutline()]), storage: connectedStorage() });

    // The first render in this file is slow on a cold start.
    await user.click(await screen.findByRole("button", { name: "Make this a test" }, { timeout: 10_000 }));
    const dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    await within(dialog).findByRole("tab", { name: "TypeScript", selected: true });

    const command = `npx reincarn8 pull ${TRACE_ID} -o test/cassettes/weather-agent-0af76519.cassette.json`;
    expect(codeBlock(dialog, "TypeScript pull command")).toBe(command);
    const tsCode = codeBlock(dialog, "TypeScript test file");
    expect(tsCode).toContain('cassette: "test/cassettes/weather-agent-0af76519.cassette.json",');
    expect(tsCode).toContain('outputMatches("Yes, take an umbrella in Oslo: 7°C and rain."),');
    expect(tsCode).toContain('toolCalled("get_weather"),');
    expect(tsCode).toContain('import { cassetteTest, outputMatches, toolCalled } from "@reincarn8/sdk/testing";');
    expect(within(dialog).getByText("test/weather-agent-0af76519.cassette.test.ts")).toBeInTheDocument();
    // The server is not the CLI's default, so the panel names it.
    expect(dialog).toHaveTextContent("REINCARN8_BASE_URL=http://reincarn8.test");
    expect(dialog).toHaveTextContent(
      "with REINCARN8_API_KEY and REINCARN8_BASE_URL=http://reincarn8.test set in your shell (or in a .env file in the folder you run it from):",
    );
    // npx runs @reincarn8/cli's bin only where it is installed, so the install line comes with it.
    expect(dialog).toHaveTextContent("If your project doesn't have them yet, install @reincarn8/sdk and @reincarn8/cli first:");
    expect(codeBlock(dialog, "TypeScript install command")).toBe("npm install --save-dev @reincarn8/sdk @reincarn8/cli");

    await user.click(within(dialog).getByRole("button", { name: "Copy the TypeScript pull command" }));
    expect(await navigator.clipboard.readText()).toBe(command);
    await user.click(within(dialog).getByRole("button", { name: "Copy the TypeScript test file" }));
    expect(await navigator.clipboard.readText()).toBe(tsCode);

    await user.click(within(dialog).getByRole("tab", { name: "Python" }));
    expect(within(dialog).getByRole("tab", { name: "Python" })).toHaveAttribute("aria-selected", "true");
    expect(codeBlock(dialog, "Python pull command")).toBe(
      `python -m reincarn8 pull ${TRACE_ID} -o tests/cassettes/test_weather_agent_0af76519/test_weather_agent_0af76519.json`,
    );
    expect(codeBlock(dialog, "Python install command")).toBe("pip install reincarn8");
    const pyCode = codeBlock(dialog, "Python test file");
    expect(pyCode).toContain("def test_weather_agent_0af76519(reincarn8_cassette):");
    expect(pyCode).toContain('output_matches("Yes, take an umbrella in Oslo: 7°C and rain."),');
    expect(pyCode).toContain('tool_called("get_weather"),');
    expect(pyCode).toContain("r8 = Reincarn8(enabled=False)");
    expect(dialog).toHaveTextContent("If your project doesn't have it yet, install reincarn8 first:");
    await user.click(within(dialog).getByRole("button", { name: "Copy the Python test file" }));
    expect(await navigator.clipboard.readText()).toBe(pyCode);

    expect(within(dialog).getByRole("link", { name: "docs/TESTING.md" })).toHaveAttribute("href", docUrl("TESTING.md"));

    // The API key is in no copyable text.
    expect(dialog.textContent).not.toContain(TEST_KEY);
    // Every call of the example can be served: no warning.
    expect(within(dialog).queryByRole("note")).not.toBeInTheDocument();
  });

  test("a run the SDK would refuse to replay says that the test would fail, and why; the test is still there", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const cut = "its output was cut by maxPayloadBytes / max_payload_bytes";
    const refused = {
      ...outline,
      spans: mapSpans(outline.spans, (span) => (span.name === "get_weather" ? { ...span, unservable: cut } : span)),
    };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([refused]), storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Make this a test" }));
    const dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    for (const language of ["TypeScript", "Python"]) {
      await user.click(await within(dialog).findByRole("tab", { name: language }));
      const refusal = within(dialog).getByRole("note", { name: "Replay refused" });
      expect(within(refusal).getByRole("link", { name: "docs/REPLAY.md" })).toHaveAttribute(
        "href",
        docUrl("REPLAY.md", "what-can-be-replayed"),
      );
      expect(refusal).toHaveTextContent(
        `This test would fail: the SDK will refuse its replay. It needs the recorded result of get_weather, but ${cut}. It is the first of 2 such calls. Record the run again so that every call can be served: see "What can be replayed" in docs/REPLAY.md.`,
      );
      expect(codeBlock(dialog, `${language} test file`)).toContain("get_weather");
    }
  });

  test("a root that is itself a call is one the test needs too, in both languages", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const [root] = outline.spans as [SpanOutlineNode];
    const lookup = { ...root, kind: "tool" as const, children: [], unservable: "it returned an iterator, whose values were not recorded" };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([{ ...outline, spans: [lookup] }]), storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Make this a test" }));
    const dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    for (const language of ["TypeScript", "Python"]) {
      await user.click(await within(dialog).findByRole("tab", { name: language }));
      expect(within(dialog).getByRole("note", { name: "Replay refused" })).toHaveTextContent(
        "It needs the recorded result of weather-agent, but it returned an iterator, whose values were not recorded. Record the run again",
      );
    }
  });

  test("an OTLP trace (no sequence numbers) has the button marked disabled, with the reason beside it", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const otlp = { ...outline, spans: mapSpans(outline.spans, (span) => ({ ...span, sequence: null })) };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([otlp]), storage: connectedStorage() });

    const button = await screen.findByRole("button", { name: "Make this a test" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    const reason =
      "This trace can't be replayed: its spans don't record their place in the run, as with OpenTelemetry (OTLP) traces. Record the run with the Reincarn8 SDK to replay it. See docs/TESTING.md.";
    // Text on the page, for those with no mouse to hover with.
    const shown = screen.getByText(/^This trace can't be replayed/);
    expect(shown).toBeVisible();
    expect(shown).toHaveTextContent(reason);
    expect(within(shown).getByRole("link", { name: "docs/TESTING.md" })).toHaveAttribute("href", docUrl("TESTING.md"));
    expect(button).toHaveAccessibleDescription(reason);
    expect(button).not.toHaveAttribute("title");
    // It can still take focus, so the reason can be read.
    button.focus();
    expect(button).toHaveFocus();
    await user.click(button);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("one span without a sequence (an orphan too) is enough to disable it", async () => {
    const outline = exampleOutline();
    const orphan = { ...(outline.spans[0]?.children[0] as SpanOutlineNode), spanId: "f000000000000001", sequence: null, children: [] };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([{ ...outline, orphans: [orphan] }]), storage: connectedStorage() });
    const button = await screen.findByRole("button", { name: "Make this a test" });
    expect(button).toHaveAccessibleDescription(/^This trace can't be replayed: its span "[^"]+" \(f000000000000001\) has no sequence number/);
  });

  test("a trace whose root has not arrived is disabled until it does", async () => {
    const outline = exampleOutline();
    const incomplete = { ...outline, trace: { ...outline.trace, rootSpanId: null, name: null } };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([incomplete]), storage: connectedStorage() });
    const button = await screen.findByRole("button", { name: "Make this a test" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(/no root span yet/);
  });

  test("a failed run explains the loop: fix, replay from the failed step, make the test from that replay", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const failed = {
      ...outline,
      trace: { ...outline.trace, status: "error" as const },
      spans: mapSpans(outline.spans, (span) => (span.kind === "agent" ? { ...span, status: "error" as const } : span)),
    };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([failed]), storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Make this a test" }));
    const dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    expect(dialog).toHaveAccessibleDescription("This run failed. A test from it can only pass after the fix.");
    expect(dialog).toHaveTextContent("Fix the bug.");
    // The failed step is the tool that failed, not the agent that passed its error on.
    expect(dialog).toHaveTextContent("Replay from the first failed step, get_weather");
    expect(dialog).toHaveTextContent("The calls before it are served from this recording");
    const replay = codeBlock(dialog, "TypeScript replay code");
    expect(replay).toContain(`sourceTraceId: "${TRACE_ID}",`);
    expect(replay).toContain('fromSpanId: "a000000000000003",');
    expect(dialog).toHaveTextContent("press Make this a test there");
    // No test file yet: that comes from the replay.
    expect(within(dialog).queryByRole("button", { name: /pull command|test file/ })).not.toBeInTheDocument();
  });

  test("a failed run whose replay the SDK would refuse says which call and why, and where to replay from", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const failed = {
      ...outline,
      trace: { ...outline.trace, status: "error" as const },
      spans: mapSpans(outline.spans, (span) => ({
        ...span,
        ...(span.kind === "agent" ? { status: "error" as const } : {}),
        ...(span.spanId === "a000000000000002" ? { unservable: "it returned an iterator, whose values were not recorded" } : {}),
      })),
    };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([failed]), storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Make this a test" }));
    const dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    expect(dialog).toHaveTextContent(
      "Replay from the first failed step, get_weather, where your agent runs. But the SDK will refuse that replay: it needs the recorded result of openai.chat.completions.create, and it returned an iterator, whose values were not recorded. Select openai.chat.completions.create in the trace and use Replay from here there.",
    );
    expect(dialog).not.toHaveTextContent("The calls before it are served");
    expect(codeBlock(dialog, "TypeScript replay code")).toContain('fromSpanId: "a000000000000003",');
  });

  test("the replay code comes in Python too, and the choice carries to the next panel", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const failed = {
      ...outline,
      trace: { ...outline.trace, status: "error" as const },
      spans: mapSpans(outline.spans, (span) => (span.kind === "agent" ? { ...span, status: "error" as const } : span)),
    };
    const ok = { ...outline, trace: { ...outline.trace, traceId: HEAD } };
    const view = renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([failed, ok]), storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Make this a test" }));
    let dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    await user.click(within(dialog).getByRole("tab", { name: "Python" }));
    expect(codeBlock(dialog, "Python replay code")).toBe(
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
    expect(within(dialog).queryByRole("button", { name: "Copy the TypeScript replay code" })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Copy the Python replay code" }));
    expect(await navigator.clipboard.readText()).toContain("result = r8.replay(");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // The replay's own panel opens on Python.
    await view.router.navigate(`/traces/${HEAD}`);
    await screen.findByText(HEAD);
    await user.click(screen.getByRole("button", { name: "Make this a test" }));
    dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    expect(await within(dialog).findByRole("tab", { name: "Python", selected: true })).toBeInTheDocument();
    expect(codeBlock(dialog, "Python pull command")).toContain(`python -m reincarn8 pull ${HEAD}`);
  });

  test("when the root itself is where it failed, the replay says the whole run is live", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const failed = {
      ...outline,
      trace: { ...outline.trace, status: "error" as const },
      spans: mapSpans(outline.spans, (span) => ({ ...span, status: span.kind === "agent" ? ("error" as const) : ("ok" as const) })),
    };
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server([failed]), storage: connectedStorage() });

    await user.click(await screen.findByRole("button", { name: "Make this a test" }));
    const dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    expect(dialog).toHaveTextContent("Replay from the first failed step, weather-agent");
    expect(dialog).toHaveTextContent("Nothing before it can be served, so the whole run is live");
    expect(codeBlock(dialog, "TypeScript replay code")).toContain('fromSpanId: "a000000000000001",');
  });
});

describe("Make this a test, on the diff page", () => {
  function diff(): TraceDiff {
    const zero = { durationMs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    return {
      relation: "replay",
      base: traceSummary({ traceId: TRACE_ID, name: "weather-agent", status: "error" }),
      head: traceSummary({ traceId: HEAD, name: "weather-agent", replayOf: { traceId: TRACE_ID, spanId: "a000000000000003" } }),
      summary: {
        counts: { same: 0, changed: 0, added: 0, removed: 0, cached: 0, skipped: 0, not_run: 0 },
        totals: { base: zero, head: zero, delta: zero },
        saved: null,
        firstDivergence: null,
      },
      rows: [],
    };
  }

  test("the head trace's card has the button, and its test is made from the head trace", async () => {
    const user = userEvent.setup();
    const outline = exampleOutline();
    const head = { ...outline, trace: { ...outline.trace, traceId: HEAD, replayOf: { traceId: TRACE_ID, spanId: "a000000000000003" } } };
    const fetchImpl = server([head], { "/v1/diff": diff() });
    renderApp(`/diff?base=${TRACE_ID}&head=${HEAD}`, { fetchImpl, storage: connectedStorage() });

    const button = await screen.findByRole("button", { name: "Make this a test" });
    expect(screen.getAllByRole("button", { name: "Make this a test" })).toHaveLength(1);
    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Make this a test" });
    await waitFor(() =>
      expect(codeBlock(dialog, "TypeScript pull command")).toBe(
        `npx reincarn8 pull ${HEAD} -o test/cassettes/weather-agent-bbbbbbbb.cassette.json`,
      ),
    );
    // Only the head's outline was loaded for it, not the base's.
    expect(fetchImpl.calls.some((url) => url.pathname === `/v1/traces/${TRACE_ID}`)).toBe(false);
  });
});
