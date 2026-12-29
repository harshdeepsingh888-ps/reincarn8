import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";

import type { TestRun, TestRunSummary } from "../api/types";
import { connectedStorage, fakeFetch, jsonResponse, renderApp } from "../test/helpers";

const RUN: TestRunSummary = {
  id: "2",
  createdAt: "2026-12-27T10:00:00.000Z",
  branch: "fix-refunds",
  commit: "1a2b3c4d5e6f",
  title: "Refund in pence (#12)",
  url: "https://github.com/a/b/actions/runs/9",
  passed: 2,
  failed: 1,
};
const PASSED = { name: "weather", status: "passed", durationMs: 41, calls: { cached: 3, live: 1, blocked: 0 }, divergenceCount: 0, failure: null } as const;
const FAILED = { ...PASSED, name: "refund", status: "failed", divergenceCount: 1, failure: "input of refund:\n  amount 10 became 12" } as const;
const WHOLE: TestRun = {
  ...RUN,
  tests: [FAILED, { ...PASSED, name: "new one", status: "recorded", calls: null, durationMs: null }, PASSED],
  previous: { id: "1", createdAt: "2026-12-27T09:00:00.000Z", branch: "main", commit: "9".repeat(40), failed: ["weather"] },
};

function app(route: string, handlers: Parameters<typeof fakeFetch>[0]) {
  const fetchImpl = fakeFetch(handlers);
  const { router } = renderApp(route, { fetchImpl, storage: connectedStorage() });
  return { router, user: userEvent.setup(), asked: () => fetchImpl.calls.map(({ url }) => url.pathname + url.search) };
}

test("the test runs, newest first and page by page, each a link to its own page", async () => {
  const older: TestRunSummary = { ...RUN, id: "1", title: null, branch: null, url: null, passed: 1, failed: 0 };
  const { user, asked, router } = app("/tests", {
    "/v1/test-runs": ({ searchParams }) => jsonResponse(searchParams.has("before") ? { testRuns: [older], more: false } : { testRuns: [RUN], more: true }),
    "/v1/test-runs/2": () => jsonResponse(WHOLE),
  });
  expect((await screen.findAllByRole("link", { name: "Tests" }))[0]).toHaveAttribute("aria-current", "page");
  await user.click(await screen.findByRole("button", { name: "Load older ones" }));
  expect(await screen.findByRole("link", { name: "1a2b3c4: The test passed" })).toHaveAttribute("href", "/tests/1");
  expect(screen.queryByRole("button", { name: "Load older ones" })).not.toBeInTheDocument();
  expect(asked()).toEqual(["/v1/test-runs?limit=50", "/v1/test-runs?limit=50&before=2"]);
  const [first, second] = within(screen.getByRole("table")).getAllByRole("row").slice(1);
  expect(within(first!).getAllByRole("cell").slice(0, 2).map(({ textContent }) => textContent)).toEqual(["✕1 of 3 failed", "fix-refunds"]);
  expect(within(second!).getAllByRole("cell")[0]).toHaveTextContent("✓1 passed");

  // Anywhere in the row.
  await user.click(within(first!).getByText("fix-refunds", { selector: "td" }));
  expect(await screen.findByRole("heading", { name: "1 of 3 failed" })).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/tests/2");
});

test("one test run: why each failed, what is new, and what it fixed", async () => {
  app("/tests/2", { "/v1/test-runs/2": () => jsonResponse(WHOLE) });
  expect(await screen.findByRole("heading", { name: "1 of 3 failed", level: 1 })).toBeInTheDocument();
  expect(document.title).toMatch(/^1 of 3 failed/);
  expect(screen.getByText("Refund in pence (#12)")).toBeInTheDocument();
  expect(screen.getByText("fix-refunds at 1a2b3c4")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open the CI job" })).toHaveAttribute("href", RUN.url);
  expect(screen.getByRole("link", { name: "The run before, on main" })).toHaveAttribute("href", "/tests/1");
  expect(screen.getByText("Fixed since the run before: weather")).toBeInTheDocument();
  const failure = screen.getByRole("article");
  expect(within(failure).getByRole("heading", { name: "refund" })).toBeInTheDocument();
  expect(within(failure).getByText("New")).toBeInTheDocument();
  expect(within(failure).getByText("1 difference · 3 from the recording, 1 live · 41 ms")).toBeInTheDocument();
  expect(within(failure).getByText(/amount 10 became 12/)).toBeInTheDocument();
  const rows = within(screen.getByRole("table", { name: "Tests that did not fail" })).getAllByRole("row").slice(1);
  expect(rows.map((row) => within(row).getAllByRole("cell").map(({ textContent }) => textContent))).toEqual([
    ["Recorded", "—", "—"],
    ["✓Passed", "3 from the recording, 1 live", "41 ms"],
  ]);
});

test("a first run has nothing to compare with, so nothing in it is new", async () => {
  app("/tests/2", { "/v1/test-runs/2": () => jsonResponse({ ...WHOLE, url: null, previous: null }) });
  await screen.findByRole("article");
  expect(screen.queryByText("New")).not.toBeInTheDocument();
  expect(screen.queryByText(/run before/)).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Open the CI job" })).not.toBeInTheDocument();
});

test("with none yet, the step to add to the workflow", async () => {
  app("/tests", { "/v1/test-runs": () => jsonResponse({ testRuns: [], more: false }) });
  expect(await screen.findByText(/None have come in yet/)).toBeInTheDocument();
  expect(screen.getByText(/actions\/replay-tests@v\d/)).toHaveTextContent("server: http://reincarn8.test api-key: ${{ secrets.REINCARN8_API_KEY }}");
});

test("an older server, and a test run that is gone", async () => {
  const gone = () => jsonResponse({ error: { code: "NOT_FOUND", message: "Route not found" } }, 404);
  const { router } = app("/tests", { "/v1/test-runs": gone, "/v1/test-runs/2": gone });
  expect(await screen.findByText(/This server is too old to keep test runs/)).toBeInTheDocument();
  await router.navigate("/tests/2");
  expect(await screen.findByText("Could not load this test run")).toBeInTheDocument();
});
