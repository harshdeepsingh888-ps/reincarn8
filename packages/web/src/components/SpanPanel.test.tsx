import { cleanup, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, test } from "vitest";

import type { JsonValue, SpanDetail, SpanOutlineNode } from "../api/types";
import { AppProviders } from "../connection/ConnectionProvider";
import { connectedStorage, fakeFetch, jsonResponse } from "../test/helpers";
import { outlineSpan, TRACE_ID } from "../test/spans";
import { CAPTURING_CONTENT_DOCS, SpanPanel } from "./SpanPanel";

const HINT = /No prompt or response was recorded: the instrumentation didn't capture message content/;

/** The panel for one span, whose detail carries `payloads`. */
async function showSpan(overrides: Partial<SpanOutlineNode>, payloads: { input?: JsonValue; output?: JsonValue } = {}) {
  const span = outlineSpan({ name: "chat gpt-4o-mini", kind: "llm", ...overrides });
  const { children: _children, hasInput: _i, hasOutput: _o, payloadBytes: _p, ...base } = span;
  const detail: SpanDetail = { ...base, attributes: { "gen_ai.operation.name": "chat" }, ...payloads };
  const fetchImpl = fakeFetch({ [`/v1/traces/${TRACE_ID}/spans/${span.spanId}`]: () => jsonResponse({ span: detail }) });
  const router = createMemoryRouter([{ path: "/", element: <SpanPanel traceId={TRACE_ID} span={span} /> }]);
  render(
    <AppProviders storage={connectedStorage()} fetchImpl={fetchImpl} retryDelayMs={0}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  // Loaded once the attributes show.
  await screen.findByText("gen_ai.operation.name");
}

describe("the span panel's hint when no content was captured", () => {
  test("an OTLP llm span with neither input nor output links to how to capture them", async () => {
    await showSpan({ sequence: null });
    const hint = screen.getByRole("note");
    expect(hint).toHaveTextContent(HINT);
    expect(within(hint).getByRole("link", { name: "Capturing prompts and responses" })).toHaveAttribute("href", CAPTURING_CONTENT_DOCS);
  });

  test("not with an input or an output, for an SDK span, or for a span that is not an llm call", async () => {
    const cases: Array<[Partial<SpanOutlineNode>, { input?: JsonValue; output?: JsonValue }]> = [
      [{ sequence: null }, { input: [{ role: "user", parts: [{ type: "text", content: "hi" }] }] }],
      [{ sequence: null }, { output: null }],
      [{ sequence: 3 }, {}],
      [{ sequence: null, kind: "tool" }, {}],
    ];
    for (const [overrides, payloads] of cases) {
      await showSpan(overrides, payloads);
      expect(screen.queryByText(HINT)).toBeNull();
      cleanup();
    }
  });
});

describe("usage that is a total over the spans below", () => {
  test("is marked Σ, with its own numbers kept", async () => {
    await showSpan({
      name: "invoke_agent weather",
      kind: "agent",
      inputTokens: 100,
      outputTokens: 20,
      tokensIncludeChildren: true,
    });
    const mark = screen.getByLabelText("Total over the spans below (tokens)");
    expect(mark).toHaveTextContent("Σ");
    expect(mark.parentElement).toHaveTextContent("Σ100 in / 20 out");
    cleanup();
  });

  test("is not marked on a span whose usage counts", async () => {
    await showSpan({ inputTokens: 50, outputTokens: 10, tokensIncludeChildren: false });
    expect(screen.queryByLabelText(/Total over the spans below/)).toBeNull();
    cleanup();
  });
});
