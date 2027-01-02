import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { RunNumbers, Trends } from "../api/types";
import { connectedStorage, fakeFetch, jsonResponse, renderApp } from "../test/helpers";

const NOTHING: RunNumbers = { runs: 0, failed: 0, costUsd: null, runsWithoutCost: 0, inputTokens: null, outputTokens: null, medianMs: null, p95Ms: null };
const day = (date: number) => new Date(2026, 11, date).toISOString();
const EMPTY: Trends = { total: NOTHING, before: NOTHING, buckets: [], names: [], nameCount: 0, replays: 0 };
const WEEK: Trends = {
  total: { ...NOTHING, runs: 1200, failed: 30, costUsd: 4.5, runsWithoutCost: 2, medianMs: 1500, p95Ms: 9000 },
  before: { ...NOTHING, runs: 1000, failed: 100, costUsd: 5, medianMs: 2000, p95Ms: 8000 },
  buckets: [
    { ...NOTHING, start: day(24), runs: 1000, failed: 30, costUsd: 4, medianMs: 1500, p95Ms: 9000 },
    { ...NOTHING, start: day(27), runs: 200, costUsd: 0.5, medianMs: 1200, p95Ms: 3000 },
  ],
  names: [
    { ...NOTHING, name: "support agent", runs: 1100, failed: 30, costUsd: 4.5, medianMs: 1500, p95Ms: 9000 },
    { ...NOTHING, name: null, runs: 100, medianMs: 10, p95Ms: 20 },
  ],
  nameCount: 2,
  replays: 3,
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 27, 15, 20), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

function app(route: string, answer: (params: URLSearchParams) => Response = () => jsonResponse(WEEK)) {
  const fetchImpl = fakeFetch({ "/v1/trends": ({ searchParams }) => answer(searchParams) });
  const { router } = renderApp(route, { fetchImpl, storage: connectedStorage() });
  return { router, user: userEvent.setup(), asked: () => fetchImpl.calls.filter(({ url }) => url.pathname === "/v1/trends").map(({ url }) => Object.fromEntries(url.searchParams)) };
}
const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map(({ textContent }) => textContent);
const table = (name: string) => screen.getByRole("table", { name });

test("the last 7 days: the figures, what they were before, and every number of the charts in tables", async () => {
  const { asked } = app("/trends");
  expect(await screen.findByText("1,200")).toBeInTheDocument();
  expect(asked()).toEqual([{ from: day(21), by: "day", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }]);
  expect(screen.getAllByRole("link", { name: "Trends" })[0]).toHaveAttribute("aria-current", "page");
  // Someone with a key only has no settings.
  expect(screen.queryByRole("link", { name: "Settings" })).not.toBeInTheDocument();

  const figures = screen.getAllByRole("definition").map(({ textContent }) => textContent);
  expect(figures).toEqual(["1,200", "was 1,000See the runs", "2.5%", "was 10%See the 30 that failed", "$4.50", "was $5.00", "1.5 s", "was 2 s"]);
  expect(screen.getByText(/The cost is without 2 runs whose model has no known price\. 3 replays are not counted\.$/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "See the 30 that failed" })).toHaveAttribute("href", "/?status=error&since=7d");

  const agents = within(table("The runs of each agent")).getAllByRole("row").slice(1);
  expect(agents.map(cells)).toEqual([
    ["1,100", "30 (2.7%)", "$4.50", "1.5 s", "9 s"],
    ["100", "0", "—", "10 ms", "20 ms"],
  ]);
  const days = within(table("The runs of each day")).getAllByRole("row").slice(1);
  expect(days.map((row) => within(row).getByRole("rowheader").textContent)).toEqual(["Dec 27, 2026, so far", "Dec 26, 2026", "Dec 25, 2026", "Dec 24, 2026", "Dec 23, 2026", "Dec 22, 2026", "Dec 21, 2026"]);
  expect(cells(days[1]!)).toEqual(["0", "—", "—", "—", "—"]);
  expect(cells(days[3]!)).toEqual(["1,000", "30 (3.0%)", "$4.00", "1.5 s", "9 s"]);
  expect(within(days[3]!).getByRole("link")).toHaveAttribute("href", "/?from=2026-12-24&to=2026-12-24");
});

test("a chart is read with the arrow keys, and with the pointer", async () => {
  const { user } = app("/trends");
  const runs = await screen.findByRole("slider", { name: "Runs, from Dec 21, 2026 on" });
  expect(runs).toHaveAttribute("aria-valuetext", "Dec 27, 2026, so far: 0 failed, 200 ok");
  runs.focus();
  await user.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  expect(runs).toHaveAttribute("aria-valuetext", "Dec 24, 2026: 30 failed, 970 ok");
  await user.keyboard("{Home}{ArrowLeft}");
  expect(runs).toHaveAttribute("aria-valuetext", "Dec 21, 2026: none failed, none ok");
  await user.keyboard("{Escape}");
  expect(runs).toHaveAttribute("aria-valuetext", expect.stringMatching(/^Dec 27/));

  const time = screen.getByRole("slider", { name: /^Time a run takes/ });
  // Without a layout a chart is 640 wide, 570 of them for 7 days.
  fireEvent.pointerMove(time, { clientX: 56 + (570 / 7) * 3.5 });
  expect(time).toHaveAttribute("aria-valuetext", "Dec 24, 2026: 1.5 s typical, 9 s slow");
  expect(time).toHaveTextContent("Dec 24, 20261.5 sTypical9 sSlow1,000 runs");
  fireEvent.pointerLeave(time);
  expect(time).not.toHaveTextContent("Dec 24, 2026");
});

test("another time and one agent are in the address, and what is asked", async () => {
  const { router, user, asked } = app("/trends");
  await user.selectOptions(await screen.findByLabelText("When they started"), "Last 24 hours");
  await screen.findByRole("table", { name: "The runs of each hour" });
  expect(router.state.location.search).toBe("?since=24h");
  expect(asked().at(-1)).toMatchObject({ from: new Date(2026, 11, 26, 16).toISOString(), by: "hour" });

  await user.click(await screen.findByRole("link", { name: "support agent" }));
  expect(router.state.location.search).toBe("?agent=support+agent&since=24h");
  expect(asked().at(-1)).toMatchObject({ name: "support agent" });
  expect(await screen.findByLabelText("Which runs")).toHaveValue("support agent");
  expect(screen.queryByRole("table", { name: "The runs of each agent" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "See the runs" })).toHaveAttribute("href", "/?q=support+agent&since=24h");
  await user.selectOptions(screen.getByLabelText("Which runs"), "Every agent");
  expect(router.state.location.search).toBe("?since=24h");
});

test("no runs in that time", async () => {
  app("/trends?agent=trip+planner", () => jsonResponse({ ...EMPTY, replays: 1 }));
  expect(await screen.findByText("No runs of trip planner started in this time. 1 replay is not counted.")).toBeInTheDocument();
  expect(screen.queryByRole("slider")).not.toBeInTheDocument();
});

test("a server that is too old says so", async () => {
  app("/trends", () => jsonResponse({ error: { code: "NOT_FOUND", message: "No route" } }, 404));
  expect(await screen.findByRole("alert")).toHaveTextContent("This server is too old to count its runs over time. Update it.");
});

test("how many were good, of those that someone or some code marked", async () => {
  const scored: Trends = {
    ...WEEK,
    total: { ...WEEK.total, good: 30, bad: 10 },
    before: { ...WEEK.before, good: 0, bad: 0 },
    buckets: [{ ...WEEK.buckets[0]!, good: 30, bad: 10 }, WEEK.buckets[1]!],
    names: [{ ...WEEK.names[0]!, good: 30, bad: 10 }, { ...WEEK.names[1]!, good: 0, bad: 0 }],
  };
  app("/trends?agent=support+agent", () => jsonResponse(scored));
  expect(await screen.findByText("75%")).toBeInTheDocument();
  // None were marked before, so there is nothing to compare with.
  const figures = screen.getAllByRole("definition").map(({ textContent }) => textContent);
  expect(figures.slice(4, 6)).toEqual(["75%", "See the 10 bad"]);
  expect(screen.getByRole("link", { name: "See the 10 bad" })).toHaveAttribute("href", "/?q=support+agent&score=bad&since=7d");
  expect(screen.getByText(/Good is of the 40 runs marked as good or bad\./)).toBeInTheDocument();
  const days = within(table("The runs of each day")).getAllByRole("row").slice(1);
  expect([cells(days[0]!)[2], cells(days[1]!)[2], cells(days[3]!)[2]]).toEqual(["—", "—", "75% of 40"]);
});
