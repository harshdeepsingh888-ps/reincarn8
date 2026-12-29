import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

import type { Pool } from "pg";

import type { WorkspaceLimits } from "../src/config/limits";
import { MAX_PROJECTS } from "../src/modules/accounts/accounts.service";
import { MAX_KEYS } from "../src/modules/accounts/keys.service";
import { pruneTraces } from "../src/modules/retention/retention";
import { createUsageRepository } from "../src/modules/usage/usage.repo";
import { createUsageService, type WorkspaceUsage } from "../src/modules/usage/usage.service";
import { start, TEST_DATABASE_URL, type Browser } from "./helpers/account-server";

/**
 * What a workspace records and keeps, on PostgreSQL: that the counts are
 * what `spans` holds, whichever way spans come and go, and that a workspace
 * at its limit records no more.
 */

const HOUR = 3_600_000;
const newTrace = () => randomBytes(16).toString("hex");
const spanId = (index: number) => (index + 1).toString(16).padStart(16, "0");

function span(traceId: string, index = 0, { hoursAgo = 0, input = { question: "?" } as unknown, error = null as unknown } = {}) {
  const at = Date.now() - hoursAgo * HOUR;
  return {
    traceId,
    spanId: spanId(index),
    ...(index === 0 ? {} : { parentSpanId: spanId(0) }),
    name: `step ${index}`,
    kind: index === 0 ? "agent" : "tool",
    status: error === null ? "ok" : "error",
    startTime: new Date(at).toISOString(),
    endTime: new Date(at + 5).toISOString(),
    input,
    ...(error === null ? {} : { error }),
  };
}

const run = (traceId: string, steps: number, options = {}) => Array.from({ length: steps }, (_, index) => span(traceId, index, options));

/** What the counts have to add up to, from the spans themselves. */
async function kept(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ bytes: string }>(
    "SELECT COALESCE(sum(payload_bytes + COALESCE(octet_length(error::text), 0) + 400), 0) AS bytes FROM spans",
  );
  return Number(rows[0]?.bytes);
}

interface Site {
  url: string;
  key: string;
  pool: Pool;
  owner: Browser;
  workspace: string;
  projectId: string;
  send: (spans: unknown[]) => Promise<{ status: number; error?: { code: string; message: string } }>;
  usage: () => Promise<WorkspaceUsage>;
  member: () => Promise<Browser>;
  browser: () => Browser;
}

async function site(t: TestContext, options: { limits?: WorkspaceLimits; serverBytes?: number; keptDays?: number } = {}): Promise<Site> {
  const { url, pool, owner: makeOwner, member, browser } = await start(t, options);
  const owner = await makeOwner();
  const workspace = await owner.workspace();
  const { project } = (await owner.send("POST", `${workspace}/projects`, { name: "bot" })).body as unknown as { project: { id: string } };
  const { key } = (await owner.send("POST", `/api/projects/${project.id}/keys`, { name: "ci" })).body as unknown as { key: string };
  const agent = browser();
  return {
    url,
    key,
    pool,
    owner,
    workspace,
    projectId: project.id,
    send: async (spans) => {
      const { status, body } = await agent.send("POST", "/v1/spans", { spans }, { authorization: `Bearer ${key}` });
      return { status, ...(body.error === undefined ? {} : { error: body.error }) };
    },
    usage: async () => (await owner.send("GET", `${workspace}/usage`)).body as unknown as WorkspaceUsage,
    member: () => member(owner, "Dev"),
    browser,
  };
}

const ofBot = ({ projects }: WorkspaceUsage) => projects.find(({ name }) => name === "bot");

describe(
  "usage, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL usage tests" : false },
  () => {
    test("counts each span once, whatever batches it comes in, and a run once", async (t) => {
      const { pool, send, usage } = await site(t, { keptDays: 14 });
      assert.deepEqual(await usage(), {
        month: new Date().toISOString().slice(0, 7),
        steps: 0,
        bytes: 0,
        limits: { steps: null, bytes: null },
        paid: null,
        keptDays: 14,
        serverFull: false,
        projects: (await usage()).projects.map((project) => ({ ...project, runs: 0, steps: 0, bytes: 0 })),
      });

      const [first, second] = [newTrace(), newTrace()];
      const spans = run(first, 5);
      await send(spans.slice(0, 3));
      await send(spans.slice(0, 3)); // sent again, as after a lost answer
      await send([...spans.slice(2), ...run(second, 2, { error: { message: "x".repeat(5000) } })]);
      const now = await usage();
      assert.deepEqual([now.steps, ofBot(now)?.steps, ofBot(now)?.runs], [7, 7, 2]);
      assert.equal(now.bytes, await kept(pool));
      assert.ok(now.bytes > 10_000, "an error's text takes room too");
      // The project's name comes with what it used, those that used most first.
      assert.equal(now.projects[0]?.name, "bot");
    });

    test("many batches of one project at once lose none", async (t) => {
      const { pool, send, usage } = await site(t);
      const shared = newTrace();
      const answers = await Promise.all(
        Array.from({ length: 24 }, (_, index) => send([span(shared, index), ...run(newTrace(), 3)])),
      );
      assert.ok(answers.every(({ status }) => status === 200 || status === 202), JSON.stringify(answers[0]));
      const now = await usage();
      assert.deepEqual([now.steps, ofBot(now)?.runs], [24 * 4, 25]);
      assert.equal(now.bytes, await kept(pool));
    });

    test("what is deleted, by the owner or for its age, is kept no more, but was recorded", async (t) => {
      const { pool, owner, projectId, send, usage } = await site(t);
      const [old, recent, last] = [newTrace(), newTrace(), newTrace()];
      await send([...run(old, 4, { hoursAgo: 72 }), ...run(recent, 3, { hoursAgo: 30 }), ...run(last, 2)]);

      await pruneTraces(pool, { cutoff: new Date(Date.now() - 48 * HOUR), restRatio: 0 });
      assert.equal((await usage()).bytes, await kept(pool));

      assert.equal((await owner.send("DELETE", `/api/projects/${projectId}/traces/${last}`)).status, 204);
      assert.equal((await owner.send("DELETE", `/api/projects/${projectId}/traces/${last}`)).status, 404, "it is gone already");
      const { rows } = await pool.query("SELECT DISTINCT trace_id FROM spans");
      assert.deepEqual(rows, [{ trace_id: recent }]);

      const older = await owner.send("DELETE", `/api/projects/${projectId}/traces?olderThanDays=2`);
      assert.deepEqual([older.status, older.body], [200, { runs: 0, more: false }]);
      const all = await owner.send("DELETE", `/api/projects/${projectId}/traces?olderThanDays=0`);
      assert.deepEqual([all.status, all.body], [200, { runs: 1, more: false }]);
      const now = await usage();
      assert.deepEqual([now.bytes, now.steps, ofBot(now)?.runs], [0, 9, 3]);
    });

    test("a long deletion stops in between, and says there is more", async (t) => {
      const { pool, send, usage } = await site(t);
      for (let index = 0; index < 5; index += 1) {
        await send(run(newTrace(), 2));
      }
      const some = await pruneTraces(pool, { cutoff: new Date(Date.now() + HOUR), batchSize: 2, restRatio: 0, forMs: 0 });
      assert.deepEqual([some.traces, some.more], [2, true]);
      const rest = await pruneTraces(pool, { cutoff: new Date(Date.now() + HOUR), batchSize: 2, restRatio: 0, forMs: 60_000 });
      assert.deepEqual([rest.traces, rest.more], [3, false]);
      assert.equal((await usage()).bytes, 0);
    });

    test("all means runs with a clock ahead of the server's too", async (t) => {
      const { owner, pool, projectId, send } = await site(t);
      await send(run(newTrace(), 1, { hoursAgo: -24 * 400 }));
      assert.deepEqual((await owner.send("DELETE", `/api/projects/${projectId}/traces?olderThanDays=0`)).body, { runs: 1, more: false });
      assert.equal(await kept(pool), 0);
    });

    test("only the owner deletes runs, and says how old", async (t) => {
      const { pool, owner, projectId, send, member } = await site(t);
      const trace = newTrace();
      await send(run(trace, 2));
      const dev = await member();
      for (const route of [`traces/${trace}`, "traces?olderThanDays=0"]) {
        const refused = await dev.send("DELETE", `/api/projects/${projectId}/${route}`);
        assert.deepEqual([refused.status, refused.body.error?.code], [403, "FORBIDDEN"], route);
      }
      for (const query of ["", "?olderThanDays=", "?olderThanDays=-1", "?olderThanDays=1.5", "?olderThanDays=99999", "?olderThanDays=1&olderThanDays=0"]) {
        assert.equal((await owner.send("DELETE", `/api/projects/${projectId}/traces${query}`)).status, 400, query);
      }
      assert.equal((await owner.send("DELETE", `/api/projects/${projectId}/traces/none`)).status, 404);
      assert.equal((await pool.query("SELECT 1 FROM spans")).rowCount, 2);
    });

    test("a workspace that recorded its month's steps records again next month", async (t) => {
      const { url, key, pool, owner, workspace, projectId, send, usage } = await site(t, { limits: { steps: 5, bytes: null } });
      assert.ok((await send(run(newTrace(), 4))).status < 300);
      assert.ok((await send(run(newTrace(), 3))).status < 300, "the batch that passes the limit is stored whole");
      const refused = await send(run(newTrace(), 1));
      assert.deepEqual([refused.status, refused.error?.code], [403, "STEPS_USED_UP"]);
      assert.match(refused.error?.message ?? "", /recorded the 5 steps it can in a month\. It records again from 1 [A-Z][a-z]+, UTC\.$/);
      assert.deepEqual([(await usage()).steps, (await usage()).limits], [7, { steps: 5, bytes: null }]);

      // An exporter is told so in its own protocol, and with no Retry-After: it must not hold its spans for a month.
      const exporter = await fetch(`${url}/otlp/v1/traces`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ resourceSpans: [] }),
      });
      assert.deepEqual([exporter.status, exporter.headers.get("retry-after")], [403, null]);
      assert.deepEqual(await exporter.json(), { code: 8, message: refused.error?.message });

      // Another project of the workspace shares the limit, and deleting runs gives no steps back.
      const { project } = (await owner.send("POST", `${workspace}/projects`, { name: "other" })).body as unknown as { project: { id: string } };
      const { checkRoom } = createUsageService(createUsageRepository(pool), { limits: { steps: 5, bytes: null }, keptDays: null });
      await assert.rejects(async () => checkRoom?.(project.id), { code: "STEPS_USED_UP" });
      await owner.send("DELETE", `/api/projects/${projectId}/traces?olderThanDays=0`);
      assert.equal((await send(run(newTrace(), 1))).status, 403);

      await pool.query("UPDATE project_usage SET month = (month - interval '1 month')::date");
      assert.ok((await send(run(newTrace(), 1))).status < 300);
      assert.deepEqual([(await usage()).steps, (await usage()).bytes], [1, await kept(pool)]);
    });

    test("a full workspace records again once runs are deleted", async (t) => {
      const { owner, projectId, send } = await site(t, { limits: { steps: null, bytes: 3000 } });
      const big = newTrace();
      assert.ok((await send(run(big, 1, { input: "x".repeat(3000) }))).status < 300);
      const refused = await send(run(newTrace(), 1));
      assert.deepEqual([refused.status, refused.error?.code], [403, "STORAGE_FULL"]);
      await owner.send("DELETE", `/api/projects/${projectId}/traces/${big}`);
      assert.ok((await send(run(newTrace(), 1))).status < 300);
    });

    test("another workspace on the server has room of its own", async (t) => {
      const { pool, send } = await site(t, { limits: { steps: 2, bytes: null } });
      await send(run(newTrace(), 3));
      const { rows } = await pool.query<{ id: string }>(
        `WITH w AS (INSERT INTO workspaces (name) VALUES ('Ravi and co') RETURNING id)
         INSERT INTO projects (workspace_id, name) SELECT id, 'default' FROM w RETURNING id`,
      );
      assert.deepEqual(await createUsageRepository(pool).ofWorkspaceWith(rows[0]?.id ?? ""), { steps: 0, bytes: 0, paid: false });
    });

    test("the migration counts the runs a server had before it", async (t) => {
      const { pool, send, usage } = await site(t);
      await send([...run(newTrace(), 3), ...run(newTrace(), 2, { error: { message: "no" } })]);
      const counted = await usage();
      await pool.query("DROP TABLE project_usage");
      await pool.query(readFileSync(path.join(__dirname, "..", "migrations", "017_add_project_usage.sql"), "utf8"));
      assert.deepEqual(await usage(), counted);
    });

    test("what every workspace keeps together has a limit too", async (t) => {
      t.mock.method(console, "warn", () => undefined);
      const { pool, projectId, send, usage } = await site(t, { serverBytes: 5_000 });
      await pool.query("INSERT INTO project_usage (project_id, month, runs, steps, bytes) VALUES ($1, '2026-10-01', 1, 1, 5000)", [projectId]);
      const refused = await send(run(newTrace(), 1));
      assert.deepEqual([refused.status, refused.error?.code], [403, "SERVER_FULL"]);
      assert.equal((await usage()).serverFull, true);
    });

    test("a workspace has so many projects, and a project so many keys that work", async (t) => {
      const { pool, owner, workspace, projectId } = await site(t);
      await pool.query(
        `INSERT INTO projects (workspace_id, name) SELECT p.workspace_id, 'p' || n
         FROM projects AS p, generate_series(1, $2::int - (SELECT count(*)::int FROM projects) - 1) AS n WHERE p.id = $1`,
        [projectId, MAX_PROJECTS],
      );
      assert.equal((await owner.send("POST", `${workspace}/projects`, { name: "the last" })).status, 201);
      const project = await owner.send("POST", `${workspace}/projects`, { name: "one more" });
      assert.deepEqual([project.status, project.body.error?.code], [409, "TOO_MANY_PROJECTS"]);

      await pool.query(
        "INSERT INTO api_keys (project_id, key_hash, key_prefix) SELECT $1, md5(n::text) || md5('x' || n), 'at_test' FROM generate_series(1, $2::int - 2) AS n",
        [projectId, MAX_KEYS],
      );
      const make = () => owner.send("POST", `/api/projects/${projectId}/keys`, { name: "ci" });
      const last = await make();
      assert.equal(last.status, 201);
      const key = await make();
      assert.deepEqual([key.status, key.body.error?.code], [409, "TOO_MANY_KEYS"]);
      await owner.send("DELETE", `/api/keys/${(last.body as unknown as { listed: { id: string } }).listed.id}`);
      assert.equal((await make()).status, 201, "a revoked one does not count");
    });

    test("a workspace is deleted with its counts", async (t) => {
      const { pool, send } = await site(t);
      await send(run(newTrace(), 1));
      await pool.query("DELETE FROM projects");
      assert.equal((await pool.query("SELECT 1 FROM project_usage")).rowCount, 0);
    });
  },
);
