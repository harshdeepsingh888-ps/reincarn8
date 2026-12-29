import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test, type TestContext } from "node:test";

import { MAX_SHARED_RUNS, type ListedSharedRun, type SharedRun } from "../src/modules/accounts/shared-runs.service";
import { pruneTraces } from "../src/modules/retention/retention";
import { start, TEST_DATABASE_URL, type Browser, type Harness } from "./helpers/account-server";

/** A run that someone without an account can read, on PostgreSQL: that one, all of it, and nothing else. */

const newTrace = () => randomBytes(16).toString("hex");
const ROOT = "0".repeat(15) + "1";
const STEP = "0".repeat(15) + "2";

const span = (traceId: string, spanId: string, more: object = {}) => ({
  traceId,
  spanId,
  parentSpanId: spanId === ROOT ? null : ROOT,
  name: spanId === ROOT ? "trip planner" : "get_weather",
  kind: spanId === ROOT ? "agent" : "tool",
  status: "ok",
  startTime: new Date().toISOString(),
  endTime: new Date(Date.now() + 5).toISOString(),
  input: { city: "Pune" },
  output: { sky: "clear" },
  ...more,
});

interface Site extends Harness {
  asha: Browser;
  workspace: string;
  projectId: string;
  record: (traceId: string, more?: object) => Promise<void>;
  /** The route of a run's link. */
  linkOf: (traceId: string) => string;
  share: (traceId: string, who?: Browser) => Promise<SharedRun>;
  shared: () => Promise<ListedSharedRun[]>;
}

async function site(t: TestContext): Promise<Site> {
  const harness = await start(t);
  const asha = await harness.owner();
  const workspace = await asha.workspace();
  const { project } = (await asha.send("POST", `${workspace}/projects`, { name: "bot" })).body as unknown as { project: { id: string } };
  const { key } = (await asha.send("POST", `/api/projects/${project.id}/keys`, { name: "ci" })).body as unknown as { key: string };
  const linkOf = (traceId: string) => `/api/projects/${project.id}/traces/${traceId}/link`;
  return {
    ...harness,
    asha,
    workspace,
    projectId: project.id,
    linkOf,
    record: async (traceId, more) => {
      const spans = [span(traceId, ROOT, more), span(traceId, STEP)];
      const { status } = await harness.browser().send("POST", "/v1/spans", { spans }, { authorization: `Bearer ${key}` });
      assert.equal(status, 200);
    },
    share: async (traceId, who = asha) => {
      const made = await who.send("POST", linkOf(traceId));
      assert.equal(made.status, 200, JSON.stringify(made.body));
      return made.body.link as SharedRun;
    },
    shared: async () => (await asha.send("GET", `${workspace}/shared-runs`)).body.sharedRuns as ListedSharedRun[],
  };
}

describe(
  "shared runs, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL tests of shared runs" : false },
  () => {
    test("whoever has the link reads the run and its steps, without an account", async (t) => {
      const { asha, browser, record, linkOf, share, projectId } = await site(t);
      const [run, other] = [newTrace(), newTrace()];
      await record(run);
      await record(other);
      assert.deepEqual((await asha.send("GET", linkOf(run))).body, { link: null });

      const link = await share(run);
      assert.match(link.token, /^[A-Za-z0-9_-]{22}$/);
      assert.equal(link.sharedBy, "Asha");
      assert.deepEqual((await asha.send("GET", linkOf(run))).body, { link });
      assert.deepEqual(await share(run), link, "one link for a run, however often it is shared");

      const visitor = browser();
      const read = await visitor.send("GET", `/api/shared/${link.token}`);
      assert.equal(read.status, 200);
      const { trace, spans } = read.body as unknown as { trace: { traceId: string; name: string; spanCount: number }; spans: Array<{ children: unknown[] }> };
      assert.deepEqual([trace.traceId, trace.name, trace.spanCount], [run, "trip planner", 2]);
      assert.equal(spans[0]?.children.length, 1);
      assert.ok(!JSON.stringify(read.body).includes(projectId), "nor is it said where it is from");
      assert.ok(!JSON.stringify(read.body).includes("Asha"));
      const step = await visitor.send("GET", `/api/shared/${link.token}/spans/${STEP}`);
      assert.deepEqual([step.status, (step.body.span as { output: unknown }).output], [200, { sky: "clear" }]);
      assert.equal(visitor.cookie, undefined);

      // It opens that run and nothing else.
      for (const route of [
        `/api/shared/${link.token}/spans/${"f".repeat(16)}`,
        `/api/shared/${link.token}/spans/x`,
        `/api/shared/${link.token.slice(0, -1)}`,
        `/api/shared/${link.token.slice(0, -1)}${link.token.endsWith("A") ? "B" : "A"}`,
        `/api/shared/${link.token}/traces/${other}`,
        "/api/shared/%00",
        `/api/shared/${run}`,
      ]) {
        const refused = await visitor.send("GET", route);
        assert.deepEqual([refused.status, refused.body.error?.code], [404, "NOT_FOUND"], route);
      }
      for (const route of ["/v1/traces", `/v1/traces/${run}`, `/v1/traces/${run}/cassette`]) {
        assert.equal((await visitor.send("GET", route, undefined, { authorization: `Bearer ${link.token}` })).status, 401, route);
      }
      for (const [method, route] of [["GET", linkOf(run)], ["POST", linkOf(other)], ["DELETE", linkOf(run)]] as const) {
        assert.equal((await visitor.send(method, route)).status, 401, `${method} ${route}`);
      }
      assert.equal((await visitor.send("DELETE", `/api/shared/${link.token}`)).status, 404);
      assert.equal((await visitor.send("GET", `/api/shared/${link.token}`)).status, 200);
    });

    test("no page of another site shares a run for someone, nor reads one", async (t) => {
      const { asha, url, record, linkOf, share } = await site(t);
      const run = newTrace();
      await record(run);
      assert.equal((await asha.send("POST", linkOf(run), undefined, { origin: "https://evil.example" })).status, 403);
      assert.deepEqual((await asha.send("GET", linkOf(run))).body, { link: null });
      const { token } = await share(run);
      const answer = await fetch(`${url}/api/shared/${token}`, { headers: { origin: "https://evil.example" } });
      assert.equal(answer.headers.get("access-control-allow-origin"), null);
      assert.equal(answer.headers.get("cache-control"), "no-store");
    });

    test("anyone in the workspace shares a run and stops any link, at once and for good", async (t) => {
      const { asha, member, browser, record, linkOf, share, shared } = await site(t);
      const dev = await member(asha, "Dev");
      const [first, second] = [newTrace(), newTrace()];
      await record(first);
      await record(second, { name: "refund bot" });
      const byDev = await share(first, dev);
      assert.equal(byDev.sharedBy, "Dev");
      const byAsha = await share(second);
      assert.deepEqual(
        (await shared()).map(({ name, project, traceId, token, sharedBy }) => [name, project, traceId, token, sharedBy]),
        [
          ["refund bot", "bot", second, byAsha.token, "Asha"],
          ["trip planner", "bot", first, byDev.token, "Dev"],
        ],
      );

      assert.equal((await dev.send("DELETE", linkOf(second))).status, 204);
      assert.equal((await dev.send("DELETE", linkOf(second))).status, 204, "and again changes nothing");
      const visitor = browser();
      const gone = await visitor.send("GET", `/api/shared/${byAsha.token}`);
      assert.deepEqual([gone.status, gone.body.error?.code], [404, "NOT_FOUND"]);
      assert.equal((await visitor.send("GET", `/api/shared/${byAsha.token}/spans/${STEP}`)).status, 404);
      const again = await share(second);
      assert.notEqual(again.token, byAsha.token);
      assert.equal((await visitor.send("GET", `/api/shared/${byAsha.token}`)).status, 404);
      assert.equal((await visitor.send("GET", `/api/shared/${again.token}`)).status, 200);
    });

    test("two people who share a run at once get the same link", async (t) => {
      const { asha, member, record, linkOf } = await site(t);
      const dev = await member(asha, "Dev");
      const run = newTrace();
      await record(run);
      const made = await Promise.all(Array.from({ length: 8 }, (_, index) => (index % 2 === 0 ? asha : dev).send("POST", linkOf(run))));
      assert.deepEqual(made.map(({ status }) => status), Array(8).fill(200));
      assert.equal(new Set(made.map(({ body }) => (body.link as SharedRun).token)).size, 1);
    });

    test("the link goes with the run: deleted by hand, by its age, or with its project's workspace", async (t) => {
      const { asha, pool, browser, projectId, record, share, shared, linkOf } = await site(t);
      const [byHand, byAge, last] = [newTrace(), newTrace(), newTrace()];
      const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
      await record(byHand);
      await record(byAge, { startTime: old, endTime: old });
      await record(last);
      const links = { byHand: await share(byHand), byAge: await share(byAge), last: await share(last) };
      const visitor = browser();
      const opens = async ({ token }: SharedRun) => (await visitor.send("GET", `/api/shared/${token}`)).status;

      assert.equal((await asha.send("DELETE", `/api/projects/${projectId}/traces/${byHand}`)).status, 204);
      assert.deepEqual([await opens(links.byHand), await opens(links.byAge)], [404, 200]);
      assert.equal((await asha.send("GET", linkOf(byHand))).status, 404);
      assert.equal((await asha.send("POST", linkOf(byHand))).status, 404);
      await record(byHand);
      assert.equal(await opens(links.byHand), 404, "not even when the run starts again");

      await pruneTraces(pool, { cutoff: new Date(Date.now() - 14 * 86_400_000) });
      assert.deepEqual([await opens(links.byAge), await opens(links.last)], [404, 200]);
      assert.deepEqual((await shared()).map(({ traceId }) => traceId), [last]);

      // An account's end is not the run's: it belongs to the workspace.
      await pool.query("UPDATE shared_runs SET shared_by = NULL");
      assert.deepEqual([await opens(links.last), (await shared())[0]?.sharedBy], [200, null]);
      await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
      assert.equal(await opens(links.last), 404);
    });

    test(`a workspace shares ${MAX_SHARED_RUNS} runs at most`, async (t) => {
      const { asha, pool, projectId, record, linkOf } = await site(t);
      const run = newTrace();
      await record(run);
      await pool.query(
        `WITH more AS (
           INSERT INTO traces (project_id, trace_id, status, started_at, ended_at, span_count, error_count)
           SELECT $1, lpad(to_hex(n), 32, '0'), 'ok', now(), now(), 1, 0 FROM generate_series(1, $2) AS n
           RETURNING trace_id
         )
         SELECT count(*) FROM more`,
        [projectId, MAX_SHARED_RUNS],
      );
      await pool.query(
        `INSERT INTO shared_runs (project_id, trace_id, token)
         SELECT $1, lpad(to_hex(n), 32, '0'), lpad(n::text, 22, 'x') FROM generate_series(1, $2) AS n`,
        [projectId, MAX_SHARED_RUNS],
      );
      const refused = await asha.send("POST", linkOf(run));
      assert.deepEqual([refused.status, refused.body.error?.code], [409, "TOO_MANY_SHARED_RUNS"]);
      assert.equal((await asha.send("POST", linkOf("1".padStart(32, "0")))).status, 200, "one that is shared already is no more");
      await asha.send("DELETE", linkOf("1".padStart(32, "0")));
      assert.equal((await asha.send("POST", linkOf(run))).status, 200);
    });
  },
);
