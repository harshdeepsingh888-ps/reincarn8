import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import { accountServer, ASHA, DEV, NEW_SHARED, project, refusal, run, sharedRun, type AccountServer } from "../test/account-server";
import { connectedStorage, fakeFetch, jsonResponse, memoryStorage, renderApp, TEST_BASE_URL } from "../test/helpers";
import { exampleOutline } from "../test/spans";

const LINK = `http://localhost:3000/shared/${NEW_SHARED}`;
const OUTLINE = exampleOutline();
const TRACE_ID = OUTLINE.trace.traceId;
const RUN = `/api/projects/p-default/traces/${TRACE_ID}/link`;

const server = (state: Parameters<typeof accountServer>[0] = {}): AccountServer =>
  accountServer({
    user: ASHA,
    projects: [project("default", "2026-12-20T00:00:00.000Z")],
    runs: { "p-default": [run({ traceId: TRACE_ID })] },
    ...state,
    answers: { [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(OUTLINE), ...state.answers },
  });

function open(path: string, fetchImpl: AccountServer["fetchImpl"], storage = memoryStorage()) {
  return { user: userEvent.setup(), ...renderApp(path, { fetchImpl, storage }) };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const dialog = () => within(screen.getByRole("dialog", { name: "Share this run" }));

describe("Share, on a run's page", () => {
  test("makes a link only when asked to, and says first what whoever has it can read", async () => {
    const from = server();
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    await user.click(await screen.findByRole("button", { name: "Share" }));

    expect(await dialog().findByText(/without an account: every prompt, answer, tool call and error in it/)).toHaveTextContent(
      "Check first that it holds no secrets.",
    );
    expect(from.changes()).toEqual([]);

    await user.click(button("Make a link"));
    expect(await dialog().findByText(LINK)).toBeInTheDocument();
    expect(from.changes()).toEqual([`POST ${RUN}`]);
    // The button that had the focus is gone; what is said now has it.
    expect(document.activeElement).toHaveTextContent("Anyone with this link can read the run, without an account. Asha Rao shared it just now.");
    // The page of this test is at localhost.
    expect(dialog().getByText(/which opens only on this computer/)).toBeInTheDocument();

    await user.click(button("Copy the link"));
    expect(await navigator.clipboard.readText()).toBe(LINK);
    await user.click(button("Done"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  test("shows the link again to a colleague, who can stop it", async () => {
    const from = server({ user: DEV, sharedRuns: [sharedRun()] });
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    await user.click(await screen.findByRole("button", { name: "Share" }));
    expect(await dialog().findByText(LINK)).toBeInTheDocument();

    await user.click(button("Stop sharing"));
    await waitFor(() => expect(document.activeElement).toHaveTextContent(/^The link has stopped working\. Anyone with a new link/));
    expect(dialog().queryByText(LINK)).not.toBeInTheDocument();
    expect(from.changes()).toEqual([`DELETE ${RUN}`]);

    await user.click(button("Make a new link"));
    expect(await dialog().findByText(LINK)).toBeInTheDocument();
  });

  test("says why a link could not be made, and keeps the dialog open", async () => {
    const full = "This workspace shares 200 runs already. Stop sharing one first.";
    const from = server();
    from.answers[RUN] = (_url, init) => (init.method === "POST" ? refusal(409, full) : jsonResponse({ link: null }));
    const { user } = open(`/traces/${TRACE_ID}`, from.fetchImpl);
    await user.click(await screen.findByRole("button", { name: "Share" }));
    await user.click(await screen.findByRole("button", { name: "Make a link" }));
    expect(await dialog().findByText(full)).toBeInTheDocument();
    expect(button("Make a link")).toBeInTheDocument();
  });

  test("is not there for someone who reads with an API key", async () => {
    const fetchImpl = fakeFetch({ [`/v1/traces/${TRACE_ID}`]: () => jsonResponse(OUTLINE), "/v1/traces": () => jsonResponse({ traces: [], nextCursor: null }) });
    open(`/traces/${TRACE_ID}`, fetchImpl, connectedStorage());
    expect(await screen.findByRole("tree", { name: "Spans" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
  });
});

describe("the page a shared link opens", () => {
  const [root] = OUTLINE.spans;
  const visitor = (handlers: Parameters<typeof fakeFetch>[0] = {}) =>
    fakeFetch({
      [`/api/shared/${NEW_SHARED}`]: () => jsonResponse(OUTLINE),
      [`/api/shared/${NEW_SHARED}/spans/${root?.spanId}`]: () => {
        const { children: _c, hasInput: _i, hasOutput: _o, payloadBytes: _p, ...base } = root!;
        return jsonResponse({ span: { ...base, attributes: {}, input: "What is the weather in Oslo?" } });
      },
      ...handlers,
    });

  test("shows the run and its steps, and nothing that needs an account or leads to another run", async () => {
    const fetchImpl = visitor();
    const { user } = open(`/shared/${NEW_SHARED}`, fetchImpl);
    const tree = await screen.findByRole("tree", { name: "Spans" });
    expect(screen.getByText("Someone shared this run of an AI agent with you")).toBeInTheDocument();
    expect(document.title).toBe("weather-agent · Reincarn8");

    await user.click(within(tree).getAllByRole("treeitem")[0]!);
    expect(await screen.findByText(/What is the weather in Oslo\?/)).toBeInTheDocument();

    for (const name of ["Refresh", "Share", "Delete", /test/, /replay/i]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/",
      "https://harshdeepsingh888-ps.github.io/reincarn8/",
    ]);
    expect(fetchImpl.calls.map(({ url }) => url.pathname)).toEqual([`/api/shared/${NEW_SHARED}`, `/api/shared/${NEW_SHARED}/spans/${root?.spanId}`]);
  });

  test("says that it is a replay, without a link to the run it replays", async () => {
    const replay = exampleOutline();
    replay.trace.replayOf = { traceId: "0af7651916cd43dd8448eb211c80319d", spanId: null };
    open(`/shared/${NEW_SHARED}`, visitor({ [`/api/shared/${NEW_SHARED}`]: () => jsonResponse(replay) }));
    expect(await screen.findByText(/A replay of an earlier run\./)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /original|compare/i })).not.toBeInTheDocument();
  });

  test("a link that was stopped says so in plain words", async () => {
    const gone = () => refusal(404, "This link shows no run.");
    open(`/shared/${NEW_SHARED}`, visitor({ [`/api/shared/${NEW_SHARED}`]: gone }));
    expect(await screen.findByRole("heading", { level: 1, name: "Nothing is shared here" })).toBeInTheDocument();
    expect(document.title).toBe("Nothing shared here · Reincarn8");
    expect(screen.queryByText(/Someone shared this run/)).not.toBeInTheDocument();
    expect(screen.getByRole("main")).toHaveTextContent("Whoever sent you this link may have stopped sharing the run, or the run is deleted.");
  });

  test("a server that does not answer can be asked again", async () => {
    let down = true;
    const { user } = open(
      `/shared/${NEW_SHARED}`,
      visitor({ [`/api/shared/${NEW_SHARED}`]: () => (down ? refusal(503, "The database is not reachable.") : jsonResponse(OUTLINE)) }),
    );
    expect(await screen.findByText("Could not load this run")).toBeInTheDocument();
    down = false;
    await user.click(button("Retry"));
    expect(await screen.findByRole("tree", { name: "Spans" })).toBeInTheDocument();
  });

  test("shows the same to someone who reads another server with a key, and sends that key nowhere", async () => {
    const fetchImpl = visitor();
    open(`/shared/${NEW_SHARED}`, fetchImpl, connectedStorage());
    expect(await screen.findByRole("tree", { name: "Spans" })).toBeInTheDocument();
    for (const { url, init } of fetchImpl.calls) {
      expect(url.origin).not.toBe(TEST_BASE_URL);
      expect(new Headers(init.headers).has("authorization")).toBe(false);
    }
  });
});

describe("Settings, Shared runs", () => {
  test("lists every link of the workspace, for a member too, and stops one after asking", async () => {
    const other = sharedRun({ token: "aaaaaaaaaaaaaaaaaaaaaa", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", project: "quiz-agent", name: null, sharedBy: null });
    const from = server({ user: DEV, sharedRuns: [sharedRun({ traceId: TRACE_ID }), other] });
    const { user } = open("/settings/shared-runs", from.fetchImpl);

    expect(await screen.findByRole("link", { name: "weather-agent" })).toHaveAttribute("href", `/traces/${TRACE_ID}`);
    expect(document.title).toBe("Shared runs · Reincarn8");
    const cells = screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").slice(0, 2).map(({ textContent }) => textContent));
    expect(cells).toEqual([
      ["default", "Asha Rao"],
      ["quiz-agent", "Someone who left"],
    ]);
    await user.click(button("Copy the link to weather-agent"));
    expect(await navigator.clipboard.readText()).toBe(LINK);

    await user.click(button("Stop sharing weather-agent"));
    const asking = within(screen.getByRole("dialog", { name: "Stop sharing weather-agent?" }));
    expect(from.changes()).toEqual([]);
    await user.click(asking.getByRole("button", { name: "Stop sharing" }));
    expect(await screen.findByText("weather-agent is no longer shared.")).toBeInTheDocument();
    expect(from.changes()).toEqual([`DELETE ${RUN}`]);
    expect(await screen.findByText("No run is shared. To share one, open it and choose Share.")).toBeInTheDocument();
  });
});
