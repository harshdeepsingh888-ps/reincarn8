import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test, type TestContext } from "node:test";

import type { WorkspaceLimits } from "../src/config/limits";
import type { ListedAlert } from "../src/modules/alerts/alerts.service";
import { sampleTraceIds } from "../src/modules/samples/sample-runs";
import type { WorkspaceUsage } from "../src/modules/usage/usage.service";
import { person } from "./helpers/fake-github";
import { start, TEST_DATABASE_URL, type Browser, type Harness } from "./helpers/account-server";

/** Loading and deleting sample runs, on PostgreSQL. What is in them is in sample-runs.test.ts. */

interface Site extends Harness {
  asha: Browser;
  workspace: string;
  projectId: string;
  /** Where the sample runs of a project are loaded and deleted. */
  samples: string;
  /** A run of the project's own; its id. */
  record: (traceId?: string) => Promise<string>;
  traces: () => Promise<string[]>;
  lastRunAt: () => Promise<string | null>;
  used: () => Promise<{ runs: number; steps: number; bytes: number }>;
}

async function site(t: TestContext, limits?: WorkspaceLimits): Promise<Site> {
  const harness = await start(t, limits === undefined ? {} : { limits });
  const asha = await harness.owner();
  const workspace = await asha.workspace();
  const { project } = (await asha.send("POST", `${workspace}/projects`, { name: "bot" })).body as unknown as { project: { id: string } };
  const { key } = (await asha.send("POST", `/api/projects/${project.id}/keys`, { name: "ci" })).body as unknown as { key: string };
  return {
    ...harness,
    asha,
    workspace,
    projectId: project.id,
    samples: `/api/projects/${project.id}/sample-runs`,
    record: async (traceId = randomBytes(16).toString("hex")) => {
      const at = new Date(Date.now() - 1_000).toISOString();
      const span = { traceId, spanId: "0".repeat(15) + "1", name: "bot", kind: "agent", status: "error", error: { type: "Error", message: "no" }, startTime: at, endTime: at };
      assert.equal((await harness.browser().send("POST", "/v1/spans", { spans: [span] }, { authorization: `Bearer ${key}` })).status, 200);
      return traceId;
    },
    traces: async () => {
      const { rows } = await harness.pool.query<{ id: string }>("SELECT trace_id AS id FROM traces WHERE project_id = $1 ORDER BY trace_id", [project.id]);
      return rows.map(({ id }) => id);
    },
    lastRunAt: async () => {
      const { projects } = (await asha.send("GET", "/api/workspaces")).body as unknown as { projects: Array<{ id: string; lastRunAt: string | null }> };
      return projects.find(({ id }) => id === project.id)?.lastRunAt ?? null;
    },
    used: async () => {
      const { projects } = (await asha.send("GET", `${workspace}/usage`)).body as unknown as WorkspaceUsage;
      const { runs, steps, bytes } = projects.find(({ name }) => name === "bot") ?? { runs: -1, steps: -1, bytes: -1 };
      return { runs, steps, bytes };
    },
  };
}

describe("sample runs, on PostgreSQL", { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL tests of sample runs" : false }, () => {
  test("load once however often they are asked for, count as runs do, and are not the project's own", async (t) => {
    const { asha, projectId, samples, record, traces, lastRunAt, used } = await site(t);
    const ids = sampleTraceIds(projectId);
    const loading = await Promise.all([asha.send("POST", samples), asha.send("POST", samples)]);
    assert.deepEqual(loading.map(({ status }) => status), [204, 204]);
    assert.deepEqual(await traces(), ids);
    const first = await used();
    assert.ok(first.runs === 4 && first.steps > 30 && first.bytes > 0, JSON.stringify(first));
    assert.equal((await asha.send("POST", samples)).status, 204);
    assert.deepEqual(await used(), first);
    assert.equal(await lastRunAt(), null, "a project with samples alone still waits for its first run");

    const own = await record();
    assert.notEqual(await lastRunAt(), null);
    const both = await used();
    assert.equal((await asha.send("DELETE", samples)).status, 204);
    assert.deepEqual(await traces(), [own]);
    assert.equal((await used()).bytes, both.bytes - first.bytes);
    assert.equal((await asha.send("DELETE", samples)).status, 204, "deleted already");
    assert.deepEqual(await traces(), [own]);

    // One of them deleted by itself comes back with the next loading.
    await asha.send("POST", samples);
    await asha.send("DELETE", `/api/projects/${projectId}/traces/${ids[1]}`);
    await asha.send("POST", samples);
    assert.deepEqual(await traces(), [...ids, own].sort());
  });

  test("are for everyone in the workspace, and nobody else", async (t) => {
    const { asha, browser, member, samples, record, traces } = await site(t);
    const own = await record();
    // As from another server's file.
    await record(sampleTraceIds("another project")[0]);
    const dev = await member(asha, "Dev");
    assert.equal((await dev.send("POST", samples)).status, 204);
    assert.equal((await traces()).length, 6);
    assert.equal((await dev.send("DELETE", samples)).status, 204);
    assert.deepEqual(await traces(), [own]);

    for (const method of ["POST", "DELETE"]) {
      assert.equal((await browser().send(method, samples)).status, 401, method);
      assert.equal((await asha.send(method, "/api/projects/none/sample-runs")).status, 404, method);
      assert.equal((await asha.send(method, samples, undefined, { origin: "https://elsewhere.example" })).status, 403, method);
    }
    assert.deepEqual(await traces(), [own]);
  });

  test("of another workspace's project are not found, and its runs stay", async (t) => {
    const harness = await start(t, { signUp: "open" });
    const [asha, dev] = [harness.browser(), harness.browser()];
    await asha.throughGitHub(person(7, "asha-rao", "Asha Rao"));
    await dev.throughGitHub(person(8, "dev-m", "Dev Mehta"));
    const { projects } = (await asha.send("GET", "/api/workspaces")).body as unknown as { projects: Array<{ id: string }> };
    const samples = `/api/projects/${projects[0]?.id}/sample-runs`;
    assert.equal((await asha.send("POST", samples)).status, 204);
    for (const method of ["POST", "DELETE"]) {
      assert.equal((await dev.send(method, samples)).status, 404, method);
    }
    assert.equal((await harness.pool.query("SELECT 1 FROM traces")).rowCount, 4);
  });

  test("need room in the workspace, as any run does", async (t) => {
    const { asha, samples, record, traces } = await site(t, { steps: 1, bytes: null });
    const own = await record();
    const refused = await asha.send("POST", samples);
    assert.deepEqual([refused.status, refused.body.error?.code], [403, "STEPS_USED_UP"]);
    assert.deepEqual(await traces(), [own]);
  });

  test("set off no alert", async (t) => {
    const { asha, url, workspace, projectId, samples, record, chats, alertChecks } = await site(t);
    const alert = { metric: "failed", atLeast: "1", per: "hour", agent: "", webhookUrl: "https://hooks.slack.com/services/T0AB/B0CD/x1Y2z3" };
    assert.equal((await asha.send("POST", `/api/projects/${projectId}/alerts`, alert, { origin: url })).status, 201);
    /** What the chat got since the last time. */
    const got = () => chats.sent.splice(0).map(({ body }) => String(body.text));
    got();
    await asha.send("POST", samples);
    alertChecks.noticed(projectId);
    await alertChecks.check();
    assert.deepEqual(got(), []);

    // The project's own failed run does, and is the only one counted.
    const own = await record();
    await alertChecks.check();
    assert.deepEqual(got(), [`Reincarn8: 1 run failed in the last hour, in the project bot. The last one:\n${url}/traces/${own}`]);
    const { alerts } = (await asha.send("GET", `${workspace}/alerts`)).body as unknown as { alerts: ListedAlert[] };
    assert.equal(alerts[0]?.problem, null);
  });
});
