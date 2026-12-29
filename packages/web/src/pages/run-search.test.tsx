import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { TraceMatch } from "../api/types";
import { splitAt } from "../components/MatchLine";
import { connectedStorage, fakeFetch, jsonResponse, renderApp, traceSummary } from "../test/helpers";

const MATCH: TraceMatch = {
  spanId: "00f067aa0ba902b9",
  name: "get_weather",
  kind: "tool",
  in: "output",
  text: "…the sky over Oslo is clear, says OSLO's own station",
};

/** The app on a server that finds one run in a search inside them, and has it in the plain list too. */
function app(route: string, answer?: (params: URLSearchParams) => unknown) {
  const fetchImpl = fakeFetch({
    "/v1/traces": ({ searchParams }) =>
      jsonResponse(answer?.(searchParams) ?? { traces: [searchParams.has("contains") ? { ...traceSummary(), match: MATCH } : traceSummary()], nextCursor: null }),
  });
  const { router } = renderApp(route, { fetchImpl, storage: connectedStorage() });
  return { router, user: userEvent.setup(), asked: () => fetchImpl.calls.map(({ url }) => url.search) };
}

describe("searching every step of the runs", () => {
  test("shows which step has the words, marks them, and opens the run at that step", async () => {
    const { router, user, asked } = app("/?q=oslo");
    await user.selectOptions(await screen.findByLabelText("Search in"), "Every step");
    expect(router.state.location.search).toBe("?q=oslo&in=steps");
    expect(await screen.findByText("get_weather, output:")).toBeInTheDocument();
    expect(asked().at(-1)).toBe("?limit=50&contains=oslo");
    expect(screen.getByLabelText("Search every step")).toHaveValue("oslo");

    const row = screen.getAllByRole("row")[1] as HTMLElement;
    expect([...row.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["Oslo", "OSLO"]);
    expect(within(row).getByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/4bf92f3577b34da6a3ce929d0e0e4736?span=${MATCH.spanId}`);
    // Reading every step every few seconds is too much to ask.
    expect(screen.getByRole("button", { name: "Live" })).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("button", { name: "Live" }));
    expect(screen.getByRole("button", { name: "Live" })).toHaveAttribute("aria-pressed", "false");
  });

  test("goes on from where the server stopped to answer in time", async () => {
    const { user, asked } = app("/?q=oslo&in=steps", (params) =>
      params.has("cursor")
        ? { traces: [{ ...traceSummary(), match: MATCH }], nextCursor: null, searchedBackTo: null }
        : { traces: [], nextCursor: "further", searchedBackTo: "2026-01-10T08:30:00.000Z" },
    );
    expect(await screen.findByText(/^Nothing found so far\. Read every run back to 2026-01-10 08:30\.$/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Look further back" }));
    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
    expect(asked().at(-1)).toBe("?limit=50&cursor=further&contains=oslo");
    expect(screen.getByText("1 trace, all shown")).toBeInTheDocument();
  });

  test("is offered when no name has the words", async () => {
    const { router, user } = app("/?q=oslo", (params) => ({ traces: params.has("contains") ? [{ ...traceSummary(), match: MATCH }] : [], nextCursor: null }));
    await user.click(await screen.findByRole("button", { name: "Search every step for it" }));
    expect(await screen.findByText("get_weather, output:")).toBeInTheDocument();
    expect(router.state.location.search).toBe("?q=oslo&in=steps");
  });

  test("says so when the server is too old to know this search", async () => {
    app("/?q=oslo&in=steps", () => ({ traces: [traceSummary()], nextCursor: null }));
    expect(await screen.findByText(/This server is too old to search inside the runs\./)).toBeInTheDocument();
  });

  test("marks the words as they are written, whatever they hold", () => {
    expect(splitAt("costs $5 (or $5.50)", "$5")).toEqual(["costs ", "$5", " (or ", "$5", ".50)"]);
    expect(splitAt("clear until six", "clear  until")).toEqual(["", "clear until", " six"]);
    expect(splitAt("clear", " ")).toEqual(["clear"]);
  });
});

describe("when the runs started", () => {
  test("a while ago, between days, and any time again", async () => {
    const { router, user, asked } = app("/");
    const select = await screen.findByLabelText("When they started");
    const before = Date.now();
    await user.selectOptions(select, "Last 7 days");
    expect(router.state.location.search).toBe("?since=7d");
    await waitFor(() => expect(asked().at(-1)).toMatch(/^\?limit=50&from=/));
    const from = Date.parse(new URLSearchParams(asked().at(-1)).get("from") ?? "");
    expect(Math.abs(before - 7 * 86_400_000 - from)).toBeLessThan(5000);

    await user.selectOptions(select, "Between days…");
    expect(screen.getByLabelText("First day")).not.toHaveValue("");
    expect(router.state.location.search).toMatch(/^\?from=\d{4}-\d\d-\d\d&to=\d{4}-\d\d-\d\d$/);
    await waitFor(() => expect(asked().at(-1)).toMatch(/^\?limit=50&from=.*&to=/));

    await user.selectOptions(select, "Any time");
    expect(router.state.location.search).toBe("");
    expect(screen.queryByLabelText("First day")).not.toBeInTheDocument();
  });

  test("goes with the other filters when they are cleared", async () => {
    const { router, user } = app("/?since=1h&q=oslo&in=steps&status=error", () => ({ traces: [], nextCursor: null }));
    await user.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(router.state.location.search).toBe("");
  });
});
