import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";

import { Pool } from "pg";

import { createApp } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { decodeCursor } from "../src/modules/tracing/cursor";
import { createRunSearch, needlesOf, readable, type RunSearch } from "../src/modules/tracing/run-search";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { getTraceOutline, ingestSpans, listTraces } from "../src/modules/tracing/tracing.service";
import type { IngestSpan, TracePage } from "../src/modules/tracing/types";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

test("a text is looked for as typed and as JSON writes it", () => {
  assert.deepEqual(needlesOf("Oslo"), ["Oslo"]);
  assert.deepEqual(needlesOf('"city": "Oslo"'), ['"city": "Oslo"', '\\"city\\": \\"Oslo\\"']);
  assert.deepEqual(needlesOf("C:\\temp"), ["C:\\temp", "C:\\\\temp"]);
});

test("what is shown of a match is one line, without JSON's backslashes", () => {
  assert.equal(readable('{"content": "Say \\"hi\\"\\nto\\tOslo"}'), '{"content": "Say "hi" to Oslo"}');
  assert.equal(readable('"arguments": "{\\\\\\"city\\\\\\": 1}'), '"arguments": "{"city": 1}');
  assert.equal(readable("cut in the middle of a break\\"), "cut in the middle of a break");
  // Whole words where it is cut, but not at the cost of a long one.
  const cut = { before: true, after: true };
  assert.equal(readable("ther in Oslo is clear tod", cut), "…in Oslo is clear…");
  assert.equal(readable("0af7651916cd43dd8448eb211c80319c in Oslo", cut), "…0af7651916cd43dd8448eb211c80319c in…");
  assert.equal(readable("Oslo", cut), "…Oslo…");
});

describe("finding a run by what one of its steps says", { skip: TEST_DATABASE_URL === undefined && "TEST_DATABASE_URL is not set" }, () => {
  const pool = new Pool({ connectionString: TEST_DATABASE_URL });
  const repository = createTracingRepository(pool);
  const projects: string[] = [];

  async function newProject(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>("INSERT INTO projects (name, workspace_id) SELECT $1, id FROM workspaces WHERE is_default RETURNING id", [`search ${randomUUID()}`]);
    const id = rows[0]?.id ?? "";
    projects.push(id);
    return id;
  }

  /** A run that starts at that minute of an hour: a root, and the steps given, one a second. */
  async function record(project: string, minute: number, steps: Array<Partial<IngestSpan>> = [], root: Partial<IngestSpan> = {}): Promise<string> {
    const traceId = randomBytes(16).toString("hex");
    const at = (second: number) => new Date(Date.UTC(2026, 11, 20, 10, minute, second)).toISOString();
    const span = (index: number, more: Partial<IngestSpan>) => ({
      traceId,
      spanId: (index + 1).toString(16).padStart(16, "0"),
      parentSpanId: index === 0 ? null : "0".repeat(15) + "1",
      name: "step",
      kind: "tool",
      status: "ok",
      startTime: at(index),
      endTime: at(index + 1),
      sequence: index,
      error: null,
      model: null,
      provider: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      attributes: {},
      ...more,
    }) as IngestSpan;
    await ingestSpans(project, [span(0, { name: "agent", kind: "agent", endTime: at(59), ...root }), ...steps.map((step, index) => span(index + 1, step))], { repository });
    return traceId;
  }

  const find = (search: RunSearch, project: string, contains: string, limit = 20, cursor: string | null = null, more = {}) =>
    search(project, { limit, after: decodeCursor(cursor ?? "")?.position ?? null, filter: { status: null, nameContains: null, contains, ...more } });
  const ids = ({ traces }: TracePage) => traces.map(({ traceId }) => traceId);

  before(async () => {
    await runMigrations(TEST_DATABASE_URL ?? "");
  });
  after(async () => {
    await pool.query("DELETE FROM projects WHERE id = ANY ($1::uuid[])", [projects]);
    await pool.end();
  });

  test("in any part of a step, whatever the case, and shows which step and what it says there", async () => {
    const project = await newProject();
    const search = createRunSearch(pool);
    const said = await record(project, 1, [{ name: "get_weather", input: { city: "Pune" }, output: { text: "A long day of rain over the hills.\nThen the sky over Mahabaleshwar is \"clear\", they say." } }]);
    const failed = await record(project, 2, [{ status: "error", error: { type: "TimeoutError", message: "gateway timed out" } }]);
    const user = await record(project, 3, [], { attributes: { "user.id": "customer-4711" } });
    const model = await record(project, 4, [{ kind: "llm", model: "claude-opus-5-5" }]);
    await record(project, 5);

    const page = await find(search, project, "mahabaleshwar IS");
    assert.deepEqual(ids(page), [said]);
    assert.equal(page.nextCursor, null);
    assert.equal(page.searchedBackTo, null);
    const [trace] = page.traces;
    assert.equal(trace?.name, "agent");
    assert.deepEqual(trace?.match, {
      spanId: "0".repeat(15) + "2",
      name: "get_weather",
      kind: "tool",
      in: "output",
      text: '…over the hills. Then the sky over Mahabaleshwar is "clear", they say."}',
    });

    const partOf = async (text: string) => (await find(search, project, text)).traces.map(({ traceId, match }) => [traceId, match?.in]);
    assert.deepEqual(await partOf("get_weather"), [[said, "name"]]);
    assert.deepEqual(await partOf("gateway TIMED"), [[failed, "error"]]);
    assert.deepEqual(await partOf("customer-4711"), [[user, "attributes"]]);
    assert.deepEqual(await partOf("opus-5"), [[model, "model"]]);
    // As it is written in JSON, and with LIKE's own characters as they are.
    assert.deepEqual(await partOf('is "clear"'), [[said, "output"]]);
    assert.deepEqual(await partOf("rain%hills"), []);
    assert.deepEqual(await partOf("nowhere"), []);
  });

  test("shows the step the text came up in, not the later ones that carry it along", async () => {
    const project = await newProject();
    const search = createRunSearch(pool);
    await record(
      project,
      1,
      [
        { name: "first call", kind: "llm", input: "What is the weather?" },
        { name: "look up", output: "Zugspitze: -4 °C" },
        { name: "second call", kind: "llm", input: ["What is the weather?", "Zugspitze: -4 °C"], output: "Cold on the Zugspitze" },
      ],
      { output: "Cold on the Zugspitze" },
    );
    assert.deepEqual((await find(search, project, "zugspitze")).traces[0]?.match, {
      spanId: "0".repeat(15) + "3",
      name: "look up",
      kind: "tool",
      in: "output",
      text: '"Zugspitze: -4 °C"',
    });
  });

  test("of steps that ended in the same millisecond, shows the inner one, and else the first", async () => {
    const project = await newProject();
    const search = createRunSearch(pool);
    const id = (index: number) => (index + 1).toString(16).padStart(16, "0");
    const now = "2026-12-20T10:00:00.000Z";
    const failed = { startTime: now, endTime: now, status: "error", error: { type: "Error", message: "timed out for Oslo" } } as const;
    const shown = async (steps: Array<Partial<IngestSpan>>, root: Partial<IngestSpan> = failed) => {
      const traceId = await record(project, 0, steps, root);
      const { traces } = await find(search, project, "oslo");
      return traces.find((trace) => trace.traceId === traceId)?.match?.name;
    };
    assert.equal(await shown([{ ...failed, name: "get_weather" }]), "get_weather");
    // Neither the sequence nor the id says which was inside, nor does a step between them that has not the text.
    const between = { startTime: now, endTime: now, parentSpanId: id(0), sequence: null };
    assert.equal(await shown([{ ...between, name: "between" }, { ...failed, name: "get_weather", parentSpanId: id(1), sequence: null }], { ...failed, sequence: null }), "get_weather");
    // Of two beside each other the first, though the second has a step inside it.
    const said = { startTime: now, endTime: now, output: "Oslo" };
    assert.equal(await shown([{ ...said, name: "plan" }, { ...said, name: "look up" }, { ...said, name: "ask", parentSpanId: id(2) }], { ...said }), "plan");
    // Each inside the other, as no SDK sends them: one of them all the same.
    assert.equal(await shown([{ ...said, name: "a", parentSpanId: id(2) }, { ...said, name: "b", parentSpanId: id(1) }], { endTime: now, startTime: now }), "a");
  });

  test("only the project's own runs, and with the other filters", async () => {
    const [project, other] = [await newProject(), await newProject()];
    const search = createRunSearch(pool);
    const step = { output: "the needle" };
    await record(other, 3, [step]);
    const old = await record(project, 1, [step]);
    const failed = await record(project, 2, [step], { status: "error", error: { type: "Error", message: "no" } });
    const recent = await record(project, 3, [step], { name: "billing agent" });
    assert.deepEqual(ids(await find(search, project, "needle")), [recent, failed, old]);
    assert.deepEqual(ids(await find(search, project, "needle", 20, null, { status: "error" })), [failed]);
    assert.deepEqual(ids(await find(search, project, "needle", 20, null, { nameContains: "Billing" })), [recent]);
    // From a time on, and before one.
    const between = { from: "2026-12-20T10:02:00.000Z", to: "2026-12-20T10:03:00.000Z" };
    assert.deepEqual(ids(await find(search, project, "needle", 20, null, between)), [failed]);
    const listed = await listTraces(project, { limit: 20, after: null, filter: { status: null, nameContains: null, ...between } }, { repository });
    assert.deepEqual(ids(listed), [failed]);
  });

  test("stops in time, says how far back it looked, and goes on from there", async () => {
    const project = await newProject();
    const wanted = await record(project, 1, [{ output: "the needle" }]);
    for (let minute = 2; minute <= 30; minute += 1) {
      await record(project, minute, Array.from({ length: 19 }, () => ({})));
    }
    // A clock on which every query takes a second and a half, and so one is all there is time for.
    let time = 0;
    const slow = createRunSearch(pool, { now: () => (time += 1500) });
    const first = await find(slow, project, "needle");
    assert.deepEqual(first.traces, []);
    // 13 runs of 20 steps: the last begins before the 250 steps of the first query are over.
    assert.equal(first.searchedBackTo, "2026-12-20T10:18:00.000Z");
    assert.notEqual(first.nextCursor, null);

    const second = await find(slow, project, "needle", 20, first.nextCursor);
    assert.deepEqual([second.traces, second.searchedBackTo], [[], "2026-12-20T10:05:00.000Z"]);
    const third = await find(slow, project, "needle", 20, second.nextCursor);
    assert.deepEqual(ids(third), [wanted]);
    // It had no time to see that this was the last; the next answer is the end.
    const last = await find(slow, project, "needle", 20, third.nextCursor);
    assert.deepEqual([last.traces, last.nextCursor, last.searchedBackTo], [[], null, null]);
    // With time enough, one request finds it.
    assert.deepEqual(ids(await find(createRunSearch(pool), project, "needle")), [wanted]);
  });

  test("a page holds as many as asked for, and stops when nobody waits any more", async () => {
    const project = await newProject();
    const search = createRunSearch(pool);
    const recorded = [];
    for (let minute = 1; minute <= 5; minute += 1) {
      recorded.unshift(await record(project, minute, [{ output: "the needle" }]));
    }
    const first = await find(search, project, "needle", 2);
    assert.deepEqual(ids(first), recorded.slice(0, 2));
    assert.notEqual(first.nextCursor, null);
    assert.equal(first.searchedBackTo, null);

    const left = AbortSignal.abort();
    const query = { limit: 5, after: null, filter: { status: null, nameContains: null, contains: "needle" } };
    assert.deepEqual(await search(project, query, left), { traces: [], nextCursor: null });
    // Those who wait in line get in when others are done.
    const many = await Promise.all(Array.from({ length: 12 }, () => search(project, query)));
    assert.ok(many.every((page) => page.traces.length === 5));
  });

  test("over the API: page by page, every run once", async (t) => {
    const project = await newProject();
    const recorded: string[] = [];
    for (let minute = 1; minute <= 7; minute += 1) {
      const traceId = await record(project, minute, minute === 4 ? [] : [{ output: "the needle" }]);
      if (minute !== 4) {
        recorded.unshift(traceId);
      }
    }
    const notUsed = () => Promise.reject(new Error("not used"));
    const server = createApp({
      v1: {
        findProjectIdByApiKey: async () => project,
        ingestSpans: notUsed,
        listTraces: (projectId, query) => listTraces(projectId, query, { repository }),
        searchTraces: createRunSearch(pool),
        getTraceDetail: notUsed,
        getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, { repository }),
        getSpan: notUsed,
        getCassette: notUsed,
        getDiff: notUsed,
        ingestMaxBodyBytes: 1000,
      },
    }).listen(0, "127.0.0.1");
    t.after(() => server.close());
    await new Promise((listening) => server.once("listening", listening));
    const ask = async (query: string) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/traces?${query}`, { headers: { authorization: "Bearer at_x" } });
      return { status: response.status, body: (await response.json()) as TracePage & { error?: { message: string } } };
    };

    const seen: string[] = [];
    let cursor: string | null = "";
    while (cursor !== null) {
      const { status, body } = await ask(`limit=2&contains=${encodeURIComponent(" Needle ")}&cursor=${cursor}`);
      assert.equal(status, 200);
      seen.push(...ids(body));
      cursor = body.nextCursor;
    }
    assert.deepEqual(seen, recorded);
    // A position in this list means nothing in another.
    const { nextCursor } = (await ask("limit=2&contains=needle")).body;
    assert.equal((await ask(`limit=2&cursor=${nextCursor}`)).status, 400);
    assert.equal((await ask(`limit=2&contains=need&cursor=${nextCursor}`)).status, 400);
    // An offset, which has to be written as %2B.
    assert.deepEqual(ids((await ask("from=2026-12-20T15:36:00%2B05:30")).body), recorded.slice(0, 2));
  });
});
