import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test, type TestContext } from "node:test";

import { startRetention } from "../src/modules/retention/retention";
import { MAX_TESTS, readTestRun } from "../src/modules/test-runs/test-run-validation";
import { createTestRunsService, type TestRun, type TestRunSummary } from "../src/modules/test-runs/test-runs.service";
import { start, TEST_DATABASE_URL, type Browser, type Harness } from "./helpers/account-server";

const PASSED = { name: "weather", status: "passed", durationMs: 41.4, calls: { cached: 3, live: 1, blocked: 0 }, divergenceCount: 0, failure: null };
const FAILED = { name: "refund", status: "failed", durationMs: 38, calls: { cached: 2, live: 1, blocked: 0 }, divergenceCount: 1, failure: "input of refund: amount 10 became 12" };

const issuesOf = (body: unknown): unknown[] => {
  try {
    readTestRun(body);
  } catch (error) {
    return ((error as { details?: Array<{ field?: unknown }> }).details ?? []).map(({ field }) => field);
  }
  return ["none"];
};

test("a test run as it is sent: what failed comes first, unknown fields go, and long texts are cut", () => {
  const run = readTestRun({ branch: "main", commit: "abc", url: "https://github.com/a/b/actions/runs/1", title: "", tests: [PASSED, { ...FAILED, cassette: "/home/me/x.json" }, { ...PASSED, name: "a", failure: "not failed" }] });
  assert.deepEqual(run, {
    branch: "main",
    commit: "abc",
    title: null,
    url: "https://github.com/a/b/actions/runs/1",
    tests: [FAILED, { ...PASSED, name: "a", durationMs: 41 }, { ...PASSED, durationMs: 41 }],
  });
  const long = readTestRun({ tests: Array.from({ length: 100 }, (_, i) => ({ ...FAILED, name: `${i}\u0000`, failure: "😀".repeat(5000) })) });
  assert.ok(JSON.stringify(long).length < 90_000);
  assert.equal(long.tests[0]?.failure?.length, 4000);
  assert.ok(long.tests.every(({ failure, name }) => !/\p{Surrogate}/u.test(failure ?? "") && !name.includes("\u0000")));
});

test("what is not a test run is refused, saying where", () => {
  assert.throws(() => readTestRun([]), { message: "The body must be a JSON object with tests" });
  assert.deepEqual(issuesOf({}), ["tests"]);
  assert.deepEqual(issuesOf({ tests: [] }), ["tests"]);
  assert.deepEqual(issuesOf({ tests: Array(MAX_TESTS + 1).fill(PASSED) }), ["tests"]);
  assert.deepEqual(issuesOf({ branch: 1, url: "javascript:alert(1)", tests: [PASSED, 1, { status: "passed" }, { name: "a", status: "ok" }] }), ["branch", "url", "tests[1]", "tests[2].name", "tests[3].status"]);
});

interface Site extends Harness {
  asha: Browser;
  projectId: string;
  /** As CI does, with the project's key; the new run's id. */
  send: (body: object) => Promise<string>;
  read: (path: string) => Promise<{ status: number; body: Record<string, unknown> }>;
}

async function site(t: TestContext): Promise<Site> {
  const harness = await start(t);
  const asha = await harness.owner();
  const { project } = (await asha.send("POST", `${await asha.workspace()}/projects`, { name: "bot" })).body as unknown as { project: { id: string } };
  const { key } = (await asha.send("POST", `/api/projects/${project.id}/keys`, { name: "ci" })).body as unknown as { key: string };
  const authorization = `Bearer ${key}`;
  return {
    ...harness,
    asha,
    projectId: project.id,
    send: async (body) => {
      const { status, body: made } = await harness.browser().send("POST", "/v1/test-runs", body, { authorization });
      assert.equal(status, 201, JSON.stringify(made));
      return String((made as { id?: unknown }).id);
    },
    read: async (path) => {
      const { status, body } = await harness.browser().send("GET", `/v1/test-runs${path}`, undefined, { authorization });
      return { status, body: body as Record<string, unknown> };
    },
  };
}

describe("the history of test runs, on PostgreSQL", { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set" : false }, () => {
  test("CI sends them with a key, and they are listed newest first, in pages", async (t) => {
    const { send, read } = await site(t);
    const ids = [];
    for (const branch of ["main", "fix", "main"]) {
      ids.unshift(await send({ branch, commit: "c".repeat(40), url: "https://ci.example.com/1", tests: branch === "fix" ? [PASSED, FAILED] : [PASSED] }));
    }
    const first = (await read("?limit=2")).body as unknown as { testRuns: TestRunSummary[]; more: boolean };
    assert.deepEqual([first.testRuns.map(({ id }) => id), first.more], [ids.slice(0, 2), true]);
    const { id: _id, createdAt: _at, ...fix } = first.testRuns[1] as TestRunSummary;
    assert.deepEqual(fix, { branch: "fix", commit: "c".repeat(40), title: null, url: "https://ci.example.com/1", passed: 1, failed: 1 });
    const rest = (await read(`?limit=2&before=${ids[1]}`)).body as unknown as typeof first;
    assert.deepEqual([rest.testRuns.map(({ id }) => id), rest.more], [ids.slice(2), false]);
    assert.deepEqual((await read(`?before=${ids[2]}`)).body, { testRuns: [], more: false });
    assert.equal((await read(`?before=${randomUUID()}`)).status, 400);
    assert.equal((await read("?before=x")).status, 400);
    assert.equal((await read("?limit=0")).status, 400);
  });

  test("one of them, against the one before it on its branch, or else in the project", async (t) => {
    const { send, read } = await site(t);
    const get = async (id: string) => (await read(`/${id}`)).body as unknown as TestRun;
    const main = await send({ branch: "main", commit: "1", tests: [PASSED, FAILED] });
    const fix = await send({ branch: "fix", commit: "2", tests: [PASSED] });
    const later = await send({ branch: "main", commit: "3", tests: [{ ...PASSED, status: "failed", failure: "x" }, FAILED] });
    assert.equal((await get(main)).previous, null);
    assert.deepEqual([(await get(fix)).previous?.id, (await get(fix)).previous?.failed], [main, ["refund"]]);
    const run = await get(later);
    assert.deepEqual([run.previous?.id, run.previous?.commit, run.previous?.failed], [main, "1", ["refund"]]);
    assert.deepEqual(run.tests.map(({ name, failure }) => [name, failure]), [["refund", FAILED.failure], ["weather", "x"]]);
    assert.equal((await read(`/${randomUUID()}`)).status, 404);
    assert.equal((await read("/x")).status, 404);
  });

  test("a person reads those of their project alone, and sends none", async (t) => {
    const { send, asha, projectId, browser } = await site(t);
    const id = await send({ tests: [PASSED] });
    const mine = { "x-reincarn8-project": projectId };
    assert.equal((await asha.send("GET", `/v1/test-runs/${id}`, undefined, mine)).status, 200);
    assert.equal((await asha.send("POST", "/v1/test-runs", { tests: [PASSED] }, mine)).status, 401);
    const other = (await asha.send("POST", `${await asha.workspace()}/projects`, { name: "other" })).body as unknown as { project: { id: string } };
    const theirs = { "x-reincarn8-project": other.project.id };
    assert.equal((await asha.send("GET", `/v1/test-runs/${id}`, undefined, theirs)).status, 404);
    assert.deepEqual((await asha.send("GET", "/v1/test-runs", undefined, theirs)).body, { testRuns: [], more: false });
    assert.equal((await asha.send("GET", `/v1/test-runs?before=${id}`, undefined, theirs)).status, 400);
    assert.equal((await browser().send("GET", "/v1/test-runs")).status, 401);
  });

  test("the oldest go when a workspace has too much of them, and all of them with retention", async (t) => {
    const { pool, projectId, read } = await site(t);
    const small = createTestRunsService(pool, { maxBytes: 1500 });
    const run = readTestRun({ tests: [PASSED] });
    const ids = [];
    for (let i = 0; i < 6; i += 1) {
      ids.unshift((await small.add(projectId, run)).id);
    }
    const kept = async () => ((await read("")).body.testRuns as TestRunSummary[]).map(({ id }) => id);
    const left = await kept();
    assert.ok(left.length >= 3 && left.length < 6, String(left.length));
    assert.deepEqual(left, ids.slice(0, left.length));

    await pool.query("UPDATE test_runs SET created_at = now() - interval '15 days' WHERE id = $1", [left[1]]);
    const retention = startRetention({ pool, days: 14, firstSweepMs: 3_600_000, log: () => {} });
    await retention.sweep();
    retention.stop();
    assert.deepEqual(await kept(), left.filter((_, i) => i !== 1));
  });
});
