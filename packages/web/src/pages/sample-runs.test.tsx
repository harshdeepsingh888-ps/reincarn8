import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { TraceOutline } from "../api/types";
import { accountServer, ASHA, FAILED_SAMPLE, refusal, REPLAYED_SAMPLE, run, sampleRuns, type AccountServer } from "../test/account-server";
import { connectedStorage, fakeFetch, jsonResponse, memoryStorage, renderApp } from "../test/helpers";
import { exampleOutline, TRACE_ID } from "../test/spans";

const SAMPLES = "/api/projects/p-default/sample-runs";
const DIFF = `/diff?base=${FAILED_SAMPLE}&head=${REPLAYED_SAMPLE}`;

function open(path: string, server: AccountServer) {
  return { user: userEvent.setup(), ...renderApp(path, { fetchImpl: server.fetchImpl, storage: memoryStorage() }) };
}

const button = (name: string) => screen.findByRole("button", { name });
const note = () => screen.findByRole("region", { name: "About the sample runs" });

describe("without a run of one's own", () => {
  test("the empty list offers the samples, says over them where to start, and deletes them again", async () => {
    const server = accountServer({ user: ASHA });
    const { user } = open("/", server);
    await user.click(await button("Load sample runs"));

    const about = within(await note());
    expect(about.getByText(/The runs whose names start with “sample-” are examples, to look around in/)).toBeInTheDocument();
    expect(about.getByRole("link", { name: "sample-refund-agent" })).toHaveAttribute("href", `/traces/${FAILED_SAMPLE}`);
    expect(about.getByRole("link", { name: "compare the two" })).toHaveAttribute("href", DIFF);
    expect(within(about.getByRole("list", { name: "Other sample runs" })).getAllByRole("link")).toHaveLength(2);
    expect(within(screen.getByRole("table")).getAllByRole("link")).toHaveLength(4);

    await user.click(about.getByRole("button", { name: "Delete the samples" }));
    expect(await screen.findByRole("heading", { name: "No runs here yet" })).toBeInTheDocument();
    expect(server.changes()).toEqual([`POST ${SAMPLES}`, `DELETE ${SAMPLES}`]);
  });

  test("the page of the first run leads to them, and waits for the first run all the same", async () => {
    const server = accountServer({ user: ASHA });
    const { user, router } = open("/start", server);
    await user.click(await button("Load sample runs"));
    expect(await note()).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");

    /** How often a page asked whether there is a first run. */
    const asked = () => server.calls.filter(({ url }) => url.pathname === "/v1/traces" && url.searchParams.get("limit") === "5").length;
    const before = asked();
    await user.click(screen.getByRole("link", { name: "Set up an agent" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Record your first run" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Go to the sample runs" })).toHaveAttribute("href", "/");
    expect(screen.getByText(/Waiting for your first run/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load sample runs" })).not.toBeInTheDocument();

    // A run that is there when the page first asks would not send its reader away.
    await waitFor(() => expect(asked()).toBeGreaterThan(before));
    server.runs["p-default"]?.unshift(run());
    const waiting = asked();
    expect(await screen.findByRole("link", { name: "weather-agent" }, { timeout: 5000 })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    // It goes to the list once, and not back and forth: the answer, one more look, and the list's own.
    expect(asked() - waiting).toBeLessThanOrEqual(3);
  });

  test("why they do not load is said at the button", async () => {
    const server = accountServer({ user: ASHA, answers: { [SAMPLES]: () => refusal(403, "This workspace is full.") } });
    const { user } = open("/", server);
    await user.click(await button("Load sample runs"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This workspace is full.");
    expect(await button("Load sample runs")).toBeEnabled();
  });

  test("with an API key alone they are not offered", async () => {
    renderApp("/", { fetchImpl: fakeFetch({ "/v1/traces": () => jsonResponse({ traces: [], nextCursor: null }) }), storage: connectedStorage() });
    expect(await screen.findByRole("heading", { name: "Send your first trace" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load sample runs" })).not.toBeInTheDocument();
  });
});

describe("with runs of one's own", () => {
  const runs = (count: number) => Array.from({ length: count }, (_, index) => run({ traceId: String(index).padStart(32, "b") }));

  test("a few of them: the samples are offered under the list, and the note over it says where to start", async () => {
    const server = accountServer({ user: ASHA, runs: { "p-default": runs(1) } });
    const { user } = open("/", server);
    await user.click(await button("Load sample runs"));
    const about = within(await note());
    expect(about.getByText("The runs whose names start with “sample-” are examples.")).toBeInTheDocument();
    expect(about.getByRole("link", { name: "compare the two" })).toHaveAttribute("href", DIFF);
    expect(within(screen.getByRole("table")).getAllByRole("link")).toHaveLength(5);
    expect(screen.queryByRole("button", { name: "Load sample runs" })).not.toBeInTheDocument();
  });

  test("more than a few, or a search: they are not offered", async () => {
    const { user } = open("/", accountServer({ user: ASHA, runs: { "p-default": runs(6) } }));
    expect(await screen.findByText("6 traces, all shown")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load sample runs" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByRole("button", { name: "Load sample runs" })).not.toBeInTheDocument();
  });

  test("with an API key alone they are not offered", async () => {
    renderApp("/", { fetchImpl: fakeFetch({ "/v1/traces": () => jsonResponse({ traces: runs(1), nextCursor: null }) }), storage: connectedStorage() });
    expect(await screen.findByText("1 trace, all shown")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load sample runs" })).not.toBeInTheDocument();
  });
});

describe("over the list", () => {
  test("among more than a few runs of one's own the note only says what they are; in a search it is gone", async () => {
    const own = Array.from({ length: 6 }, (_, index) => run({ traceId: String(index).padStart(32, "b") }));
    const server = accountServer({ user: ASHA, runs: { "p-default": [...own, ...sampleRuns()] } });
    const { user } = open("/", server);
    expect(await note()).toHaveTextContent("The runs whose names start with “sample-” are examples.Delete the samples");
    await user.click(screen.getByRole("button", { name: "Failed" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "About the sample runs" })).not.toBeInTheDocument());
  });

  test("a sample deleted by itself is named without a link", async () => {
    const server = accountServer({ user: ASHA, runs: { "p-default": sampleRuns().filter(({ traceId }) => traceId !== FAILED_SAMPLE) } });
    open("/", server);
    const about = within(await note());
    expect(about.getByText("sample-refund-agent")).not.toHaveAttribute("href");
    expect(about.queryByRole("link", { name: "compare the two" })).not.toBeInTheDocument();
  });

  test("runs of one's own alone get no note", async () => {
    open("/", accountServer({ user: ASHA, runs: { "p-default": [run()] } }));
    await screen.findByRole("link", { name: "weather-agent" });
    expect(screen.queryByRole("region", { name: "About the sample runs" })).not.toBeInTheDocument();
  });
});

describe("what a run's page says to run", () => {
  function withOutline(traceId: string): AccountServer {
    const outline = exampleOutline();
    const its: TraceOutline = { ...outline, trace: { ...outline.trace, traceId } };
    return accountServer({
      user: ASHA,
      runs: { "p-default": [run({ traceId })] },
      answers: { [`/v1/traces/${traceId}`]: () => jsonResponse(its), [`/api/traces/${traceId}`]: () => jsonResponse({ projectId: "p-default" }) },
    });
  }

  test("no agent is behind a sample: said where a replay or a test of it is made, with the replay there is", async () => {
    const { user } = open(`/traces/${FAILED_SAMPLE}?span=a000000000000003`, withOutline(FAILED_SAMPLE));
    await user.click(await button("Replay from here"));
    const hint = within(screen.getByRole("dialog")).getByText(/There is no agent of yours behind it/);
    expect(within(hint).getByRole("link", { name: "compare the two" })).toHaveAttribute("href", DIFF);
    await user.keyboard("{Escape}");
    await user.click(await button("Make this a test"));
    expect(within(screen.getByRole("dialog")).getByText(/There is no agent of yours behind it/)).toBeInTheDocument();
  });

  test("of one's own run nothing of the kind is said", async () => {
    const { user } = open(`/traces/${TRACE_ID}?span=a000000000000003`, withOutline(TRACE_ID));
    await user.click(await button("Replay from here"));
    expect(within(screen.getByRole("dialog")).queryByText(/There is no agent of yours behind it/)).not.toBeInTheDocument();
  });
});
