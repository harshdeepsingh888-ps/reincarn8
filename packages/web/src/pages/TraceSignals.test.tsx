import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { TraceOutline } from "../api/types";
import { connectedStorage, fakeFetch, jsonResponse, renderApp } from "../test/helpers";
import { exampleOutline, TRACE_ID } from "../test/spans";

/** The outline, its replays lookup, the price dates, and the one span the test opens. */
function server(outline: TraceOutline, spanId: string) {
  return fakeFetch({
    [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(outline),
    "/v1/traces": () => jsonResponse({ traces: [], nextCursor: null }),
    "/v1/pricing": () => jsonResponse({ estimating: true, tableDate: "2026-12-14", overridesTableDate: null }),
    [`/v1/traces/${TRACE_ID}/spans/${spanId}`]: () => {
      const { children: _c, hasInput: _i, hasOutput: _o, payloadBytes: _p, ...span } = outline.spans[0]?.children[1] ?? {};
      return jsonResponse({ span: { ...span, attributes: {} } });
    },
  });
}

describe("signals on the trace detail page", () => {
  test("a chip selects its first span, inside a collapsed parent too", async () => {
    const user = userEvent.setup();
    const outline: TraceOutline = {
      ...exampleOutline(),
      signals: [{ kind: "provider_error", spanIds: ["a000000000000003"], message: "1 LLM call failed on a provider timeout." }],
    };
    const { router } = renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server(outline, "a000000000000003"), storage: connectedStorage() });

    const strip = await screen.findByRole("region", { name: "Signals" });
    await user.click(screen.getByRole("button", { name: "Collapse weather-agent" }));
    expect(within(screen.getByRole("tree")).getAllByRole("treeitem")).toHaveLength(1);

    await user.click(within(strip).getByRole("button", { name: "Provider error" }));
    expect(router.state.location.search).toBe("?span=a000000000000003");
    expect(within(screen.getByRole("tree")).getAllByRole("treeitem")).toHaveLength(5);
    expect(await screen.findByRole("region", { name: "Selected span" })).toBeInTheDocument();
  });

  test("no strip for a trace without signals, or from a server before them", async () => {
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server(exampleOutline(), "a000000000000003"), storage: connectedStorage() });
    expect(await screen.findByRole("heading", { level: 1, name: "weather-agent" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Signals" })).toBeNull();
  });
});
