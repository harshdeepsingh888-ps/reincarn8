import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { get, type IncomingMessage } from "node:http";
import { describe, test, type TestContext } from "node:test";

import { start, TEST_DATABASE_URL, type Browser } from "./helpers/account-server";

/** Downloading a workspace's runs, on PostgreSQL: that the file holds all of them, as another server can record them again. */

const newTrace = () => randomBytes(16).toString("hex");
const spanId = (index: number) => (index + 1).toString(16).padStart(16, "0");

interface SentSpan extends Record<string, unknown> {
  traceId: string;
  spanId: string;
}

function span(traceId: string, index: number, more: Record<string, unknown> = {}): SentSpan {
  const at = Date.UTC(2026, 10, 1, 12) + index;
  return {
    traceId,
    spanId: spanId(index),
    parentSpanId: index === 0 ? null : spanId(0),
    name: `step ${index}`,
    kind: index === 0 ? "agent" : "tool",
    status: "ok",
    startTime: new Date(at).toISOString(),
    endTime: new Date(at + 5).toISOString(),
    sequence: index,
    error: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    attributes: {},
    ...more,
  };
}

interface Line {
  project: string;
  spans: SentSpan[];
  scores?: Array<Record<string, unknown>>;
}

async function site(t: TestContext) {
  const server = await start(t);
  const owner = await server.owner();
  const workspace = await owner.workspace();
  const agent = server.browser();
  return {
    ...server,
    owner,
    workspace,
    /** Records in a project of that name, which it makes. */
    project: async (name: string) => {
      const { project } = (await owner.send("POST", `${workspace}/projects`, { name })).body as unknown as { project: { id: string } };
      const { key } = (await owner.send("POST", `/api/projects/${project.id}/keys`, { name: "ci" })).body as unknown as { key: string };
      const send = async (path: string, body: object) => {
        const { status, body: answer } = await agent.send("POST", path, body, { authorization: `Bearer ${key}` });
        assert.equal(status, 200, JSON.stringify(answer));
      };
      return Object.assign((body: { spans: unknown[] }) => send("/v1/spans", body), {
        id: project.id,
        score: (traceId: string, score: object) => send(`/v1/traces/${traceId}/scores`, score),
      });
    },
    download: async (who: Browser, headers: Record<string, string> = {}) => {
      const response = await fetch(`${server.url}${workspace}/runs.jsonl`, { headers: { cookie: who.cookie ?? "", ...headers } });
      const text = await response.text();
      return { response, text, lines: response.ok ? text.split("\n").slice(0, -1).map((line) => JSON.parse(line) as Line) : [] };
    },
  };
}

describe(
  "downloading runs, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL download tests" : false },
  () => {
    test("the file holds every run, and another project records the same from it", async (t) => {
      const { owner, project, download } = await site(t);
      const bot = await project("bot");
      const first = newTrace();
      const recorded = [
        span(first, 0, { input: { b: 1, a: [null, "ü\n"] }, output: null, attributes: { "app.version": "3", nested: { deep: [1.5] } } }),
        span(first, 1, { status: "error", error: { type: "Timeout", message: "too slow", stack: "at x" } }),
        span(first, 2, { kind: "llm", model: "gpt-5", provider: "openai", inputTokens: 10, outputTokens: 2, costUsd: 0.25 }),
        // The server works its cost out, and so does the next one.
        span(first, 3, { kind: "llm", model: "gpt-4o", provider: "openai", inputTokens: 1000, outputTokens: 20 }),
      ];
      await bot({ spans: recorded });
      const later = span(newTrace(), 0, { startTime: "2026-11-02T00:00:00.000Z", endTime: "2026-11-02T00:00:01.000Z" });
      await (await project("a second one"))({ spans: [later] });

      const { response, lines } = await download(owner);
      assert.equal(response.headers.get("content-type"), "application/x-ndjson");
      assert.match(response.headers.get("content-disposition") ?? "", /^attachment; filename="Main runs \d{4}-\d\d-\d\d\.jsonl"$/);
      assert.deepEqual(lines, [
        { project: "a second one", spans: [later] },
        { project: "bot", spans: recorded },
      ]);

      const copy = await project("copy");
      for (const line of lines) {
        await copy(line);
      }
      const again = await download(owner);
      assert.deepEqual(
        again.lines.filter((line) => line.project === "copy").flatMap(({ spans }) => spans),
        [...recorded, later],
      );
    });

    test("many runs, long ones and large steps come whole, in lines that POST /v1/spans takes", async (t) => {
      const { owner, project, download } = await site(t);
      const bot = await project("bot");
      const [long, large] = [newTrace(), newTrace()];
      const steps = Array.from({ length: 2300 }, (_, index) => span(long, index));
      for (let from = 0; from < steps.length; from += 1000) {
        await bot({ spans: steps.slice(from, from + 1000) });
      }
      const text = "x".repeat(700_000);
      await bot({ spans: [0, 1, 2].map((index) => span(large, index, { input: text })) });
      // More than are listed at a time, all begun at the same moment.
      const short = Array.from({ length: 250 }, newTrace);
      await bot({ spans: short.map((traceId) => span(traceId, 0)) });

      const { lines } = await download(owner);
      const linesOf = (traceId: string) => lines.filter(({ spans }) => spans[0]?.traceId === traceId).map(({ spans }) => spans.length);
      assert.deepEqual(linesOf(long), [1000, 1000, 300]);
      assert.deepEqual(linesOf(large), [1, 1, 1]);
      assert.deepEqual(new Set(short.flatMap(linesOf)), new Set([1]));
      const ids = lines.flatMap(({ spans }) => spans.map((one) => `${one.traceId} ${one.spanId}`));
      assert.equal(ids.length, 2300 + 3 + 250);
      assert.equal(new Set(ids).size, ids.length, "each step once");
    });

    test("a run's scores are in its last line, and only there", async (t) => {
      const { owner, project, download } = await site(t);
      const bot = await project("bot");
      const [long, short, unscored] = [newTrace(), newTrace(), newTrace()];
      await bot({ spans: Array.from({ length: 1000 }, (_, index) => span(long, index)) });
      await bot({ spans: [span(long, 1000), span(short, 0), span(unscored, 0)] });
      await bot.score(long, { name: "right city", good: false, value: 0.2, note: "Lyon,\nnot Paris" });
      await owner.send("PUT", `/api/projects/${bot.id}/traces/${long}/review`, { good: true });
      await bot.score(short, { name: "polite", good: true });

      const { lines } = await download(owner);
      const scoresOf = (traceId: string) => lines.filter(({ spans }) => spans[0]?.traceId === traceId).map(({ scores }) => scores?.map(({ at, ...score }) => ({ ...score, at: typeof at })));
      const at = "string";
      const { user } = (await owner.send("GET", "/api/account")).body as unknown as { user: { name: string } };
      assert.deepEqual(scoresOf(long), [
        undefined,
        [
          { name: "review", good: true, value: null, note: null, by: user.name, at },
          { name: "right city", good: false, value: 0.2, note: "Lyon,\nnot Paris", by: null, at },
        ],
      ]);
      assert.deepEqual(scoresOf(short), [[{ name: "polite", good: true, value: null, note: null, by: null, at }]]);
      assert.deepEqual(scoresOf(unscored), [undefined]);
    });

    test("a member downloads too; nobody else does", async (t) => {
      const { owner, member, browser, project, download } = await site(t);
      await (await project("bot"))({ spans: [span(newTrace(), 0)] });
      assert.equal((await download(await member(owner, "Dev"))).lines.length, 1);
      assert.equal((await download(browser())).response.status, 401);
      const elsewhere = await owner.send("GET", "/api/workspaces/00000000-0000-4000-8000-000000000000/runs.jsonl");
      assert.equal(elsewhere.status, 404);
    });

    test("with nothing recorded, the file is empty", async (t) => {
      const { owner, download } = await site(t);
      const { response, text } = await download(owner);
      assert.deepEqual([response.status, text], [200, ""]);
    });

    test("one at a time for each person, and a cancelled one makes room for the next", async (t) => {
      const { url, owner, member, workspace, project, download } = await site(t);
      const bot = await project("bot");
      // Random, so that gzip can't make it small enough for the network's buffers.
      for (let index = 0; index < 8; index += 1) {
        await bot({ spans: [span(newTrace(), 0, { input: randomBytes(1_600_000).toString("hex") })] });
      }
      const begun = await new Promise<IncomingMessage>((resolve, reject) => {
        get(`${url}${workspace}/runs.jsonl`, { headers: { cookie: owner.cookie } }, resolve).on("error", reject);
      });
      begun.on("error", () => undefined);
      assert.equal(begun.statusCode, 200);

      const { response, text } = await download(owner);
      assert.deepEqual([response.status, response.headers.get("retry-after")], [429, "10"]);
      assert.match(text, /Your last download is still on its way/);
      assert.equal((await download(await member(owner, "Dev"))).lines.length, 8, "another person's is their own");

      begun.destroy();
      const deadline = Date.now() + 5_000;
      let next = await download(owner);
      while (next.response.status === 429 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        next = await download(owner);
      }
      assert.equal(next.lines.length, 8);
    });
  },
);
