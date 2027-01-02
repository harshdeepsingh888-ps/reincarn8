import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test, type TestContext } from "node:test";

import type { WorkspaceLimits } from "../src/config/limits";
import { pruneTraces } from "../src/modules/retention/retention";
import { MAX_SCORES, type Score } from "../src/modules/scores/scores.service";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { listTraces } from "../src/modules/tracing/tracing.service";
import { createRunSearch } from "../src/modules/tracing/run-search";
import { NO_TRACE_FILTER, type TraceFilter } from "../src/modules/tracing/types";
import { createTrends } from "../src/modules/tracing/trends";
import { start, TEST_DATABASE_URL, type Browser } from "./helpers/account-server";

/** How good the runs were, on PostgreSQL: who says it, what it comes to, and where it shows. */

const newTrace = () => randomBytes(16).toString("hex");
const ROOT = "0".repeat(15) + "1";

const span = (traceId: string, more: object = {}) => ({
  traceId,
  spanId: ROOT,
  parentSpanId: null,
  name: "trip planner",
  kind: "agent",
  status: "ok",
  startTime: new Date().toISOString(),
  endTime: new Date(Date.now() + 5).toISOString(),
  input: { city: "Pune" },
  ...more,
});

async function site(t: TestContext, limits?: WorkspaceLimits) {
  const harness = await start(t, limits === undefined ? {} : { limits });
  const asha = await harness.owner();
  const workspace = await asha.workspace();
  const projectOf = async (name: string) => {
    const { project } = (await asha.send("POST", `${workspace}/projects`, { name })).body as unknown as { project: { id: string } };
    const { key } = (await asha.send("POST", `/api/projects/${project.id}/keys`, { name: "ci" })).body as unknown as { key: string };
    return { projectId: project.id, headers: { authorization: `Bearer ${key}` } };
  };
  const { projectId, headers } = await projectOf("bot");
  const agent = harness.browser();
  const read = ({ status, body }: { status: number; body: unknown }) => {
    assert.equal(status, 200, JSON.stringify(body));
    return (body as { scores: Score[] }).scores;
  };
  const repository = createTracingRepository(harness.pool);
  return {
    ...harness,
    asha,
    workspace,
    projectId,
    projectOf,
    record: async (more?: object) => {
      const traceId = newTrace();
      assert.equal((await agent.send("POST", "/v1/spans", { spans: [span(traceId, more)] }, headers)).status, 200);
      return traceId;
    },
    /** As a program does it, with the project's key. */
    send: (method: string, route: string, body?: unknown) => agent.send(method, `/v1/traces/${route}`, body, headers),
    score: async (traceId: string, score: object) => read(await agent.send("POST", `/v1/traces/${traceId}/scores`, score, headers)),
    scoresOf: async (traceId: string) => read(await agent.send("GET", `/v1/traces/${traceId}/scores`, undefined, headers)),
    /** As a person does it in the viewer. */
    reviewOf: (traceId: string) => `/api/projects/${projectId}/traces/${traceId}/review`,
    review: async (traceId: string, score: object, who: Browser = asha) => read(await who.send("PUT", `/api/projects/${projectId}/traces/${traceId}/review`, score)),
    list: async (score: TraceFilter["score"]) =>
      (await listTraces(projectId, { limit: 20, after: null, filter: { ...NO_TRACE_FILTER, score } }, { repository })).traces,
    /** What the run is, by its scores. */
    is: async (traceId: string) => (await repository.getTrace(projectId, traceId))?.trace.score,
    bytes: async () => Number((await harness.pool.query<{ bytes: string }>("SELECT COALESCE(sum(bytes), 0) AS bytes FROM project_usage")).rows[0].bytes),
  };
}

describe(
  "scores, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL tests of scores" : false },
  () => {
    test("a program scores a run: one score of a name, which it can change and take back", async (t) => {
      const { record, score, scoresOf, send, is } = await site(t);
      const run = await record();
      assert.deepEqual([await scoresOf(run), await is(run)], [[], null]);

      const [first] = await score(run, { name: "right city", good: true, value: 0.9 });
      const { at, ...rest } = first;
      assert.deepEqual(rest, { name: "right city", good: true, value: 0.9, note: null, by: null });
      assert.ok(Math.abs(Date.parse(String(at)) - Date.now()) < 60_000);
      assert.equal(await is(run), "good");

      // One bad score makes the run bad.
      assert.deepEqual((await score(run, { name: "polite/short", good: false, note: "It swore." })).map(({ name, good }) => [name, good]), [["polite/short", false], ["right city", true]]);
      assert.equal(await is(run), "bad");
      await score(run, { name: "polite/short", good: true });
      assert.equal(await is(run), "good");
      assert.deepEqual((await scoresOf(run)).map(({ name, good, value, note }) => [name, good, value, note]), [["polite/short", true, null, null], ["right city", true, 0.9, null]]);

      const removed = await send("DELETE", `${run}/scores/${encodeURIComponent("polite/short")}`);
      assert.deepEqual([removed.status, (removed.body as unknown as { scores: Score[] }).scores.map(({ name }) => name)], [200, ["right city"]]);
      assert.equal((await send("DELETE", `${run}/scores/polite`)).status, 200, "one it does not have");
      await send("DELETE", `${run}/scores/right%20city`);
      assert.deepEqual([await scoresOf(run), await is(run)], [[], null]);
    });

    test("more of the run's steps, and the same ones again, leave its scores as they are", async (t) => {
      const { record, score, send, is, browser, asha, projectId } = await site(t);
      const run = await record();
      await score(run, { name: "right city", good: false });
      const { key } = (await asha.send("POST", `/api/projects/${projectId}/keys`, { name: "late" })).body as unknown as { key: string };
      const spans = [span(run), { ...span(run), spanId: "0".repeat(15) + "2", parentSpanId: ROOT }];
      assert.equal((await browser().send("POST", "/v1/spans", { spans }, { authorization: `Bearer ${key}` })).status, 200);
      assert.equal(await is(run), "bad");
      const detail = (await send("GET", `${run}/scores`)).body as unknown as { scores: Score[] };
      assert.equal(detail.scores.length, 1);
    });

    test("a person's word decides, and the last one counts", async (t) => {
      const { asha, member, record, score, review, reviewOf, is } = await site(t);
      const dev = await member(asha, "Dev");
      const run = await record();
      await score(run, { name: "a check", good: false });
      const [byAsha] = await review(run, { good: true, note: "The check is wrong." });
      assert.deepEqual([byAsha.name, byAsha.good, byAsha.note, byAsha.by], ["review", true, "The check is wrong.", "Asha"]);
      assert.equal(await is(run), "good");

      const scores = await review(run, { good: false }, dev);
      assert.deepEqual(scores.map(({ name, good, note, by }) => [name, good, note, by]), [["review", false, null, "Dev"], ["a check", false, null, null]]);
      assert.equal(await is(run), "bad");
      // Its name is always "review": the page can't write a program's score.
      assert.deepEqual((await review(run, { name: "a check", good: true })).map(({ name, good }) => [name, good]), [["review", true], ["a check", false]]);

      assert.equal((await asha.send("DELETE", reviewOf(run))).status, 200);
      assert.equal(await is(run), "bad");
      const wrong = await asha.send("PUT", reviewOf(run), { good: "yes" });
      assert.deepEqual([wrong.status, wrong.body.error?.message], [400, "good is required: true or false"]);
      assert.equal((await asha.send("PUT", reviewOf(run), ["good"])).status, 400);
    });

    test("a review stays when the account of who gave it is deleted", async (t) => {
      const { asha, pool, member, record, review, scoresOf, is } = await site(t);
      const run = await record();
      await review(run, { good: false, note: "Wrong city" }, await member(asha, "Dev"));
      await pool.query("DELETE FROM users WHERE name = 'Dev'");
      assert.deepEqual((await scoresOf(run)).map(({ by, note }) => [by, note]), [[null, "Wrong city"]]);
      assert.equal(await is(run), "bad");
    });

    test("nobody else scores a run or reads its scores", async (t) => {
      const { asha, browser, record, score, reviewOf, projectOf, send, scoresOf } = await site(t);
      const run = await record();
      await score(run, { name: "a check", good: true, note: "secret" });
      const other = await projectOf("another");
      const visitor = browser();
      for (const [method, route, body] of [["GET", "scores", undefined], ["POST", "scores", { name: "x", good: false }], ["DELETE", "scores/a%20check", undefined]] as const) {
        const notTheirs = await visitor.send(method, `/v1/traces/${run}/${route}`, body, other.headers);
        assert.deepEqual([notTheirs.status, notTheirs.body.error?.code], [404, "NOT_FOUND"], method);
        assert.equal((await visitor.send(method, `/v1/traces/${run}/${route}`, body)).status, 401, method);
        assert.equal((await send(method, `${newTrace()}/${route}`, body)).status, 404, method);
        assert.equal((await send(method, `not-a-trace/${route}`, body)).status, 404, method);
      }
      // A session reads under /v1, and changes nothing there.
      const session = { "x-reincarn8-project": reviewOf(run).split("/")[3] ?? "" };
      assert.equal((await asha.send("GET", `/v1/traces/${run}/scores`, undefined, session)).status, 200);
      assert.equal((await asha.send("POST", `/v1/traces/${run}/scores`, { name: "x", good: false }, session)).status, 401);
      // Nor does a page of another site, in the name of whoever opens it.
      for (const method of ["PUT", "DELETE"]) {
        assert.equal((await visitor.send(method, reviewOf(run), { good: false })).status, 401);
        assert.equal((await asha.send(method, reviewOf(run), { good: false }, { origin: "https://evil.example" })).status, 403);
        assert.equal((await asha.send(method, reviewOf(newTrace()), { good: false })).status, 404);
      }
      assert.deepEqual((await scoresOf(run)).map(({ name, good }) => [name, good]), [["a check", true]]);
    });

    test("the list shows what each run is, and shows only the good, the bad, or those without a score", async (t) => {
      const { projectId, pool, record, score, review, list } = await site(t);
      const at = (minute: number) => ({ startTime: `2026-12-20T10:0${minute}:00.000Z`, endTime: `2026-12-20T10:0${minute}:01.000Z` });
      const [good, bad, plain, worse] = [await record(at(1)), await record(at(2)), await record(at(3)), await record({ ...at(4), name: "refund bot" })];
      await score(good, { name: "a check", good: true });
      await score(bad, { name: "a check", good: false });
      await review(worse, { good: false });

      assert.deepEqual((await list(null)).map((trace) => [trace.traceId, trace.score]), [[worse, "bad"], [plain, null], [bad, "bad"], [good, "good"]]);
      assert.deepEqual((await list("good")).map(({ traceId }) => traceId), [good]);
      assert.deepEqual((await list("bad")).map(({ traceId }) => traceId), [worse, bad]);
      assert.deepEqual((await list("none")).map(({ traceId }) => traceId), [plain]);

      // With the other filters, and in a search through the steps.
      const found = await createRunSearch(pool)(projectId, { limit: 20, after: null, filter: { ...NO_TRACE_FILTER, nameContains: "trip", contains: "pune", score: "bad" } });
      assert.deepEqual(found.traces.map(({ traceId, score: is }) => [traceId, is]), [[bad, "bad"]]);

      const { total, buckets, names } = await createTrends(pool)(projectId, { from: "2026-12-20T00:00:00.000Z", to: "2026-12-21T00:00:00.000Z", by: "day", timeZone: "UTC", name: null });
      assert.deepEqual([total.runs, total.good, total.bad], [4, 1, 2]);
      assert.deepEqual(buckets.map((bucket) => [bucket.good, bucket.bad]), [[1, 2]]);
      assert.deepEqual(names.map((each) => [each.name, each.good, each.bad]), [["trip planner", 1, 1], ["refund bot", 0, 1]]);

      // Few among many, and still in the order of an index.
      const client = await pool.connect();
      try {
        await client.query("SET enable_seqscan = off; SET enable_bitmapscan = off");
        for (const is of ["true", "false"]) {
          const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN SELECT 1 FROM traces AS t WHERE t.project_id = '${projectId}' AND t.good IS NOT NULL AND t.good = ${is} ORDER BY t.started_at DESC, t.trace_id DESC LIMIT 20`);
          const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
          assert.match(plan, /traces_project_good_started_idx/, is);
          assert.doesNotMatch(plan, /Sort/, is);
        }
      } finally {
        client.release(true);
      }
    });

    test("whoever reads a shared run is not told what its workspace thinks of it", async (t) => {
      const { asha, projectId, browser, record, review } = await site(t);
      const run = await record();
      await review(run, { good: false, note: "Embarrassing" });
      const { link } = (await asha.send("POST", `/api/projects/${projectId}/traces/${run}/link`)).body as unknown as { link: { token: string } };
      const { status, body } = await browser().send("GET", `/api/shared/${link.token}`);
      assert.deepEqual([status, (body as unknown as { trace: { score: unknown } }).trace.score], [200, null]);
      assert.ok(!JSON.stringify(body).includes("Embarrassing"));
      assert.equal((await browser().send("GET", `/api/shared/${link.token}/scores`)).status, 404);
    });

    test("a run has so many scores, and always room for a person's", async (t) => {
      const { record, score, send, review, is } = await site(t);
      const run = await record();
      for (let index = 0; index < MAX_SCORES; index += 1) {
        await score(run, { name: `check ${index}`, good: true });
      }
      const refused = await send("POST", `${run}/scores`, { name: "one more", good: false });
      assert.deepEqual([refused.status, refused.body.error?.code], [409, "TOO_MANY_SCORES"]);
      assert.equal(await is(run), "good");
      assert.equal((await score(run, { name: "check 3", good: false })).length, MAX_SCORES, "one it has can change");
      assert.equal((await review(run, { good: true })).length, MAX_SCORES + 1);
    });

    test("scores sent at the same moment all count", async (t) => {
      const { record, score, scoresOf, is } = await site(t);
      const run = await record();
      await Promise.all(Array.from({ length: 12 }, (_, index) => score(run, { name: `check ${index}`, good: index !== 7 })));
      assert.deepEqual([(await scoresOf(run)).length, await is(run)], [12, "bad"]);
    });

    test("they count in what the workspace keeps, and go with their run", async (t) => {
      const { asha, pool, projectId, record, score, send, bytes } = await site(t);
      const [run, old] = [await record(), await record({ startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-01-01T00:00:01.000Z" })];
      const before = await bytes();
      await score(run, { name: "check", good: true, note: "ü".repeat(100) });
      assert.equal(await bytes(), before + 5 + 200 + 200);
      await score(run, { name: "check", good: true });
      assert.equal(await bytes(), before + 5 + 200);
      await send("DELETE", `${run}/scores/check`);
      assert.equal(await bytes(), before);

      await score(run, { name: "check", good: true });
      await score(old, { name: "check", good: false });
      await pruneTraces(pool, { cutoff: new Date("2026-06-01T00:00:00.000Z") });
      assert.equal((await asha.send("DELETE", `/api/projects/${projectId}/traces/${run}`)).status, 204);
      assert.equal(await bytes(), 0);
      assert.equal((await pool.query("SELECT 1 FROM scores")).rowCount, 0);
    });

    test("a full workspace takes no more scores from programs; one that used up its month's steps does", async (t) => {
      const full = await site(t, { steps: null, bytes: 1 });
      const run = await full.record();
      const refused = await full.send("POST", `${run}/scores`, { name: "check", good: true });
      assert.deepEqual([refused.status, refused.body.error?.code], [403, "STORAGE_FULL"]);
      assert.equal((await full.review(run, { good: false })).length, 1, "a person's always fits");

      const used = await site(t, { steps: 1, bytes: null });
      assert.equal((await used.score(await used.record(), { name: "check", good: true })).length, 1);
    });
  },
);
