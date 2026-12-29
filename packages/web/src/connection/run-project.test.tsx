import { screen, waitFor } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import { accountServer, ASHA, MAIN, project, refusal, run, TRACE_ID, type AccountServer } from "../test/account-server";
import { connectedStorage, memoryStorage, renderApp } from "../test/helpers";
import { exampleOutline } from "../test/spans";

const OTHER_ID = "5cf92f3577b34da6a3ce929d0e0e4736";

/** The run is in "quiz"; the person last looked at "default". */
function server(): AccountServer {
  const made = accountServer({
    user: ASHA,
    projects: [project("default", "2026-12-20T00:00:00.000Z"), project("quiz")],
    runs: { "p-quiz": [run()] },
  });
  const outline = { ...exampleOutline(), trace: run() };
  made.answers[`/v1/traces/${TRACE_ID}`] = (_url, init) =>
    new Headers(init.headers).get("x-reincarn8-project") === "p-quiz" ? Response.json(outline) : refusal(404, "Trace not found.");
  made.answers["/v1/diff"] = () => refusal(404, "Trace not found.");
  return made;
}

describe("a link to a run of another project", () => {
  test("opens it, and the header shows the project it is in", async () => {
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: server().fetchImpl, storage: memoryStorage() });
    expect(await screen.findByRole("tree", { name: "Spans" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-quiz");
    expect(screen.queryByText("Trace not found")).not.toBeInTheDocument();
  });

  test("also in a project made since the page was opened", async () => {
    const made = server();
    const { router } = renderApp("/", { fetchImpl: made.fetchImpl, storage: memoryStorage() });
    await screen.findByRole("heading", { name: "No runs here yet" });
    made.projects = [...made.projects, project("late")];
    made.answers[`/api/traces/${TRACE_ID}`] = () => Response.json({ projectId: "p-late" });
    await router.navigate(`/traces/${TRACE_ID}`);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-late"));
  });

  test("also in a workspace the person joined since", async () => {
    const made = server();
    const { router } = renderApp("/", { fetchImpl: made.fetchImpl, storage: memoryStorage() });
    await screen.findByRole("heading", { name: "No runs here yet" });
    made.workspaces = [
      { id: MAIN, name: "Main", role: "owner" },
      { id: "w2", name: "Ravi and co", role: "member" },
    ];
    made.projects = [...made.projects, project("theirs", null, "w2")];
    made.answers[`/api/traces/${TRACE_ID}`] = () => Response.json({ projectId: "p-theirs" });
    await router.navigate(`/traces/${TRACE_ID}`);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-theirs"));
    expect(screen.getByRole("group", { name: "Ravi and co" })).toBeInTheDocument();
  });

  test("a comparison too, by its first run", async () => {
    const made = server();
    renderApp(`/diff?base=${TRACE_ID}&head=${OTHER_ID}`, { fetchImpl: made.fetchImpl, storage: memoryStorage() });
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-quiz"));
  });

  test("a run no project has is not found, once every project was asked", async () => {
    const made = server();
    made.runs = {};
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: made.fetchImpl, storage: memoryStorage() });
    expect(await screen.findByText("Trace not found")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-default");
  });

  test("with an API key only that key's project is asked", async () => {
    const made = server();
    made.answers["/v1/traces"] = () => Response.json({ traces: [], nextCursor: null });
    renderApp(`/traces/${TRACE_ID}`, { fetchImpl: made.fetchImpl, storage: connectedStorage() });
    expect(await screen.findByText("Trace not found")).toBeInTheDocument();
    expect(made.calls.some(({ url }) => url.pathname.startsWith("/api/"))).toBe(false);
  });
});
