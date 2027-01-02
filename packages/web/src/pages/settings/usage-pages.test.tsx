import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { ProjectUsage, Usage } from "../../api/account";
import { accountServer, ASHA, DEV, MAIN, NO_LIMITS, project, refusal, run, TRACE_ID, signUpBy, type AccountServer } from "../../test/account-server";
import { jsonResponse, memoryStorage, renderApp } from "../../test/helpers";
import { exampleOutline } from "../../test/spans";

const RECENT = "2026-12-20T00:00:00.000Z";
const HOSTED = {
  user: ASHA,
  shared: signUpBy("open"),
  workspaces: [{ id: MAIN, name: "Asha’s workspace", role: "owner" }],
} as const;

const used = (name: string, runs: number, steps: number, bytes: number): ProjectUsage => ({ id: `p-${name}`, name, runs, steps, bytes });
const LIMITED: Usage = {
  month: "2026-12",
  steps: 6240,
  bytes: 41_000_000,
  limits: { steps: 10_000, bytes: 100_000_000 },
  paid: null,
  keptDays: 14,
  serverFull: false,
  projects: [used("default", 214, 5108, 33_000_000), used("quiz-agent", 1, 1132, 8_000_000)],
};

const server = (state: Parameters<typeof accountServer>[0] = {}) =>
  accountServer({
    ...HOSTED,
    workspaces: [...HOSTED.workspaces],
    projects: [project("default", RECENT), project("quiz-agent")],
    runs: { "p-default": [run()] },
    usage: LIMITED,
    ...state,
  });

function open(path: string, from: AccountServer) {
  return { user: userEvent.setup(), ...renderApp(path, { fetchImpl: from.fetchImpl, storage: memoryStorage() }) };
}

const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const main = () => screen.getByRole("main").textContent;
/** The cells of each row: on a phone the first has the others under the name. */
const rows = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).queryAllByRole("cell").slice(0, 3).map(({ textContent }) => textContent));

describe("Usage", () => {
  test("measures the month's steps and what is kept against the workspace's limits", async () => {
    open("/settings/usage", server());
    expect(await screen.findByText("steps this month")).toBeInTheDocument();
    expect(main()).toContain("What Asha’s workspace records and keeps.");
    expect(main()).toContain("6,240 of 10,000 steps this month");
    expect(main()).toContain("Counts from zero again on 1 January.");
    expect(main()).toContain("41 MB of 100 MB kept");
    expect(main()).toContain("A run is deleted 14 days after it started.");
    expect(rows()).toEqual([
      ["214", "5,108", "33 MB"],
      ["1", "1,132", "8 MB"],
    ]);
    expect(screen.getByRole("heading", { name: "When it’s full" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Run Reincarn8 yourself" })).toHaveAttribute("href", expect.stringMatching(/\/setup$/));
  });

  test("a server without limits shows plain numbers, for a member with no way to delete", async () => {
    open("/settings/usage", accountServer({ user: DEV, usage: { ...NO_LIMITS, month: "2026-11", steps: 1, projects: [used("default", 1, 1, 0)] } }));
    expect(await screen.findByText("step this month")).toBeInTheDocument();
    expect(main()).toContain("What this server records and keeps.");
    expect(main()).toContain("Counts from zero again on 1 December.");
    expect(main()).toContain("Runs are kept until the owner deletes them.");
    expect(screen.queryByRole("heading", { name: /it’s full/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Delete runs/ })).not.toBeInTheDocument();
  });

  test("the owner deletes a project's runs, by age", async () => {
    const from = server();
    const { user } = open("/settings/usage", from);
    await screen.findByText("steps this month");
    await user.click(button("Delete runs of default"));
    const asking = within(await screen.findByRole("dialog", { name: "Delete runs of default?" }));
    // This server deletes a run after 14 days, so there are none older than 30.
    expect(asking.getAllByRole("option").map(({ textContent }) => textContent)).toEqual(["Older than 7 days", "Every run"]);
    expect(asking.getByRole("combobox", { name: "Which ones" })).toHaveDisplayValue("Older than 7 days");
    await user.selectOptions(asking.getByRole("combobox"), "Every run");
    from.usage = { ...LIMITED, bytes: 8_000_000 };
    await user.click(asking.getByRole("button", { name: "Delete them" }));
    expect(await screen.findByText("1 run of default is deleted.")).toHaveFocus();
    await waitFor(() => expect(main()).toContain("8 MB of 100 MB kept"));
    expect(from.changes()).toEqual(["DELETE /api/projects/p-default/traces?olderThanDays=0"]);

    await user.click(button("Delete runs of quiz-agent"));
    await user.click(button("Delete them"));
    expect(await screen.findByText("quiz-agent has no runs older than 7 days.")).toBeInTheDocument();
  });

  test("the runs are there to download, for a member too, and before the workspace or the account goes", async () => {
    const file = `/api/workspaces/${MAIN}/runs.jsonl`;
    const member = server({ user: DEV, workspaces: [{ ...HOSTED.workspaces[0], role: "member" }] });
    const first = open("/settings/usage", member);
    const link = await screen.findByRole("link", { name: "Download the runs" });
    expect(link).toHaveAttribute("href", file);
    expect(link).toHaveAttribute("download");
    first.unmount();

    const two = server({ workspaces: [...HOSTED.workspaces, { id: "w-2", name: "Rocket Lab", role: "owner" }] });
    const second = open("/settings/workspace", two);
    expect(await screen.findByRole("link", { name: "Download the runs" })).toHaveAttribute("href", file);
    second.unmount();

    open("/settings/account", two);
    expect(await screen.findByText(/To keep the runs, download them first, under/)).toBeInTheDocument();
  });

  test("a deletion too long for one answer goes on until all are gone", async () => {
    const from = server({ usage: { ...LIMITED, keptDays: null } });
    const answers = [{ runs: 900, more: true }, { runs: 600, more: false }];
    from.answers["/api/projects/p-default/traces"] = () => jsonResponse(answers.shift());
    const { user } = open("/settings/usage", from);
    await screen.findByText("steps this month");
    await user.click(button("Delete runs of default"));
    expect(screen.getByRole("combobox", { name: "Which ones" })).toHaveDisplayValue("Older than 30 days");
    await user.click(button("Delete them"));
    expect(await screen.findByText("1,500 runs of default are deleted.")).toBeInTheDocument();
    expect(from.changes()).toHaveLength(2);
  });

  test("a failure to load says so, and what a refusal says is said in the dialog", async () => {
    const from = server();
    from.answers[`/api/workspaces/${MAIN}/usage`] = () => jsonResponse({ steps: "many" });
    const broken = open("/settings/usage", from);
    expect(await screen.findByText("Could not load the usage")).toBeInTheDocument();
    broken.unmount();

    const refusing = server();
    refusing.answers["/api/projects/p-default/traces"] = () => refusal(403, "Only the owner of this workspace can delete runs.");
    const { user } = open("/settings/usage", refusing);
    await screen.findByText("steps this month");
    await user.click(button("Delete runs of default"));
    await user.click(button("Delete them"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Only the owner of this workspace can delete runs.");
  });
});

describe("a full workspace", () => {
  const notice = () => screen.findByRole("note", { name: "Limit reached" });

  test("is told so over its runs, and where to look", async () => {
    const { user } = open("/", server({ usage: { ...LIMITED, steps: 10_020, bytes: 100_000_000 } }));
    expect(await notice()).toHaveTextContent(
      "New runs are not recorded. The 10,000 steps of this month are used up. Recording goes on from 1 January.",
    );
    await user.click(screen.getByRole("link", { name: "See the usage" }));
    expect(await heading("Usage")).toBeInTheDocument();
    expect(await screen.findByText("Used up: new runs are recorded from 1 January.")).toBeInTheDocument();
    expect(screen.getByText("Full: new runs are recorded once you delete some.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "While it’s full" })).toBeInTheDocument();
  });

  test("the owner is led to delete runs, a member to who can; the wait for a first run says so too", async () => {
    const full = { ...LIMITED, bytes: 100_000_000 };
    const owner = open("/", server({ usage: full }));
    expect(await notice()).toHaveTextContent("The 100 MB for runs are full. Recording goes on once you delete some.");
    expect(screen.getByRole("link", { name: "Delete runs" })).toHaveAttribute("href", "/settings/usage");
    owner.unmount();
    open("/start", server({ user: DEV, workspaces: [{ id: MAIN, name: "Asha’s workspace", role: "member" }], runs: {}, usage: full }));
    expect(await heading("Record your first run")).toBeInTheDocument();
    expect(await notice()).toHaveTextContent("Recording goes on once the owner deletes some.");
  });

  test("so is one with room on a server that has none", async () => {
    const full = server({ usage: { ...LIMITED, serverFull: true } });
    const list = open("/", full);
    expect(await notice()).toHaveTextContent(
      "New runs are not recorded. This server has no room for more. Recording goes on once whoever runs it has made some.",
    );
    expect(screen.getByRole("link", { name: "See the usage" })).toBeInTheDocument();
    list.unmount();
    open("/settings/usage", full);
    expect(await screen.findByRole("note")).toHaveTextContent("This server has no room for more.");
  });

  test("one with room has no notice", async () => {
    const from = server();
    open("/", from);
    expect(await heading("Traces")).toBeInTheDocument();
    await waitFor(() => expect(from.calls.some(({ url }) => url.pathname.endsWith("/usage"))).toBe(true));
    expect(screen.queryByRole("note", { name: "Limit reached" })).not.toBeInTheDocument();
  });
});

describe("one run", () => {
  const withRun = (state: Parameters<typeof accountServer>[0] = {}) => {
    const from = server(state);
    const outline = exampleOutline();
    const shown = { ...outline, trace: { ...outline.trace, traceId: TRACE_ID } };
    from.answers[`/v1/traces/${TRACE_ID}`] = () => (from.runs["p-default"]?.length === 0 ? refusal(404, "No trace") : jsonResponse(shown));
    return from;
  };

  test("is deleted by the owner, after a question, and is in no list then", async () => {
    const from = withRun();
    const { user, router } = open("/", from);
    await user.click(await screen.findByRole("link", { name: "weather-agent" }));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await user.click(button("Keep it"));
    expect(from.changes()).toEqual([]);
    await user.click(button("Delete"));
    await user.click(button("Delete the run"));
    expect(await screen.findByRole("heading", { name: "No runs here yet" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    expect(from.changes()).toEqual([`DELETE /api/projects/p-default/traces/${TRACE_ID}`]);
  });

  test("a member has no such button", async () => {
    open(`/traces/${TRACE_ID}`, withRun({ user: DEV, workspaces: [{ id: MAIN, name: "Asha’s workspace", role: "member" }] }));
    expect(await screen.findByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });
});
