import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";

import { Pool } from "pg";

import { createApp } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { ingestSpans } from "../src/modules/tracing/tracing.service";
import { createTrends, readTrendsQuery, type Trends } from "../src/modules/tracing/trends";
import type { IngestSpan } from "../src/modules/tracing/types";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

const FROM = "2026-12-20T00:00:00.000Z";
const TO = "2026-12-22T00:00:00.000Z";

test("what is asked for: from is required, the rest has defaults, and what makes no sense is refused", () => {
  const now = new Date("2026-12-21T10:00:00.000Z");
  assert.deepEqual(readTrendsQuery({}, FROM, null, now), { from: FROM, to: now.toISOString(), by: "day", timeZone: "UTC", name: null });
  assert.deepEqual(readTrendsQuery({ by: "hour", timeZone: "Asia/Kolkata", name: " a " }, FROM, TO), { from: FROM, to: TO, by: "hour", timeZone: "Asia/Kolkata", name: " a " });
  const refused: Array<[Record<string, unknown>, string | null, string | null, RegExp]> = [
    [{}, null, null, /^from is required/],
    [{}, TO, FROM, /^from must be before to$/],
    [{}, FROM, FROM, /^from must be before to$/],
    [{ by: "week" }, FROM, TO, /^by must be "hour" or "day"$/],
    [{ by: "hour" }, "2026-12-01T00:00:00.000Z", TO, /^by hour, from and to must be at most 8 days apart$/],
    [{}, "2025-01-01T00:00:00.000Z", TO, /^by day, from and to must be at most 400 days apart$/],
    [{ timeZone: "Mars/Olympus" }, FROM, TO, /^timeZone must be the name of a time zone/],
    [{ timeZone: ["UTC", "UTC"] }, FROM, TO, /^timeZone must be given at most once$/],
    [{ name: "a\u0000" }, FROM, TO, /^name must not contain a NUL character$/],
  ];
  for (const [query, from, to, message] of refused) {
    assert.throws(() => readTrendsQuery(query, from, to, now), { message });
  }
});

describe("how a project's runs went", { skip: TEST_DATABASE_URL === undefined && "TEST_DATABASE_URL is not set" }, () => {
  const pool = new Pool({ connectionString: TEST_DATABASE_URL });
  const repository = createTracingRepository(pool);
  const projects: string[] = [];

  async function newProject(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>("INSERT INTO projects (name, workspace_id) SELECT $1, id FROM workspaces WHERE is_default RETURNING id", [`trends ${randomUUID()}`]);
    const id = rows[0]?.id ?? "";
    projects.push(id);
    return id;
  }

  async function record(project: string, startTime: string, ms: number, more: Partial<IngestSpan> = {}): Promise<string> {
    const traceId = randomBytes(16).toString("hex");
    const span = {
      traceId,
      spanId: "0".repeat(15) + "1",
      parentSpanId: null,
      name: "support agent",
      kind: "llm",
      status: "ok",
      startTime,
      endTime: new Date(Date.parse(startTime) + ms).toISOString(),
      sequence: 0,
      error: null,
      model: null,
      provider: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      costSource: null,
      attributes: {},
      ...more,
    } as IngestSpan;
    await ingestSpans(project, [span], { repository });
    return traceId;
  }

  const trends = createTrends(pool);
  const query = { from: FROM, to: TO, by: "day" as const, timeZone: "UTC", name: null };
  const NOTHING = { runs: 0, failed: 0, good: 0, bad: 0, costUsd: null, runsWithoutCost: 0, inputTokens: null, outputTokens: null, medianMs: null, p95Ms: null };
  const failed = { status: "error" as const, error: { type: "Error", message: "no" } };
  const paid = { inputTokens: 100, outputTokens: 10, costUsd: 0.25, costSource: "reported" as const };

  before(async () => {
    await runMigrations(TEST_DATABASE_URL ?? "");
  });
  after(async () => {
    await pool.query("DELETE FROM projects WHERE id = ANY ($1::uuid[])", [projects]);
    await pool.end();
  });

  test("by day, in all, before that, and by name; another project's runs count nowhere", async () => {
    const [project, other] = [await newProject(), await newProject()];
    await record(project, "2026-12-20T09:00:00.000Z", 1000, paid);
    await record(project, "2026-12-20T10:00:00.000Z", 3000, { ...failed, inputTokens: 5, outputTokens: 5 });
    await record(project, "2026-12-21T23:59:59.999Z", 2000, { name: "trip planner", ...paid });
    // The first moment of the time is in it, the last is not.
    await record(project, FROM, 2000);
    await record(project, TO, 9000);
    await record(project, "2026-12-19T12:00:00.000Z", 500, failed);
    await record(project, "2026-12-17T23:59:59.999Z", 500);
    await record(other, "2026-12-20T09:00:00.000Z", 1000);

    const { total, before: earlier, buckets, names, nameCount, replays, ...asked } = await trends(project, query);
    assert.deepEqual(asked, query);
    assert.deepEqual(total, { runs: 4, failed: 1, good: 0, bad: 0, costUsd: 0.5, runsWithoutCost: 1, inputTokens: 205, outputTokens: 25, medianMs: 2000, p95Ms: 2850 });
    assert.deepEqual(earlier, { ...NOTHING, runs: 1, failed: 1, medianMs: 500, p95Ms: 500 });
    assert.deepEqual(buckets, [
      { start: FROM, runs: 3, failed: 1, good: 0, bad: 0, costUsd: 0.25, runsWithoutCost: 1, inputTokens: 105, outputTokens: 15, medianMs: 2000, p95Ms: 2900 },
      { start: "2026-12-21T00:00:00.000Z", runs: 1, failed: 0, good: 0, bad: 0, costUsd: 0.25, runsWithoutCost: 0, inputTokens: 100, outputTokens: 10, medianMs: 2000, p95Ms: 2000 },
    ]);
    assert.deepEqual(names.map(({ name, runs, costUsd }) => [name, runs, costUsd]), [["support agent", 3, 0.25], ["trip planner", 1, 0.25]]);
    assert.deepEqual([nameCount, replays], [2, 0]);

    // One name's numbers; the list of names stays, to choose another.
    const one = await trends(project, { ...query, name: "trip planner" });
    assert.deepEqual([one.total.runs, one.before.runs, one.buckets.length, one.names.length], [1, 0, 1, 2]);
  });

  test("days and hours are those of the time zone", async () => {
    const project = await newProject();
    // 23:45 on the 20th and 0:15 on the 21st in Kolkata.
    await record(project, "2026-12-20T18:15:00.000Z", 10);
    await record(project, "2026-12-20T18:45:00.000Z", 10);
    const starts = async (more: object) => (await trends(project, { ...query, ...more })).buckets.map(({ start }) => start);
    assert.deepEqual(await starts({}), [FROM]);
    assert.deepEqual(await starts({ timeZone: "Asia/Kolkata" }), ["2026-12-19T18:30:00.000Z", "2026-12-20T18:30:00.000Z"]);
    assert.deepEqual(await starts({ by: "hour" }), ["2026-12-20T18:00:00.000Z"]);
    assert.deepEqual(await starts({ by: "hour", timeZone: "Asia/Kolkata" }), ["2026-12-20T17:30:00.000Z", "2026-12-20T18:30:00.000Z"]);
  });

  test("a project without runs, runs without a name, and replays, which are only counted", async () => {
    const project = await newProject();
    assert.deepEqual(await trends(project, query), { ...query, total: NOTHING, before: NOTHING, buckets: [], names: [], nameCount: 0, replays: 0 });

    const source = await record(project, "2026-12-20T09:00:00.000Z", 1000, { parentSpanId: "0".repeat(15) + "9" });
    await record(project, "2026-12-20T10:00:00.000Z", 1000, {
      ...failed,
      attributes: { "reincarn8.replay.source_trace_id": source, "reincarn8.replay.from_span_id": "0".repeat(15) + "1" },
    });
    const { total, names, replays } = await trends(project, query);
    assert.deepEqual([total.runs, total.failed, replays], [1, 0, 1]);
    assert.deepEqual(names.map(({ name, runs }) => [name, runs]), [[null, 1]]);
  });

  test("over the API", async (t) => {
    const project = await newProject();
    await record(project, "2026-12-20T09:00:00.000Z", 1000);
    const notUsed = () => Promise.reject(new Error("not used"));
    const v1 = { findProjectIdByApiKey: async () => project, ingestSpans: notUsed, listTraces: notUsed, getTraceDetail: notUsed, getTraceOutline: notUsed, getSpan: notUsed, getCassette: notUsed, getDiff: notUsed, ingestMaxBodyBytes: 1000 };
    const server = createApp({ v1: { ...v1, getTrends: trends } }).listen(0, "127.0.0.1");
    t.after(() => server.close());
    await new Promise((listening) => server.once("listening", listening));
    const ask = async (search: string) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/trends?${search}`, { headers: { authorization: "Bearer at_x" } });
      return { status: response.status, body: (await response.json()) as Trends & { error?: { message: string } } };
    };
    const { status, body } = await ask(`from=${FROM}&to=${TO}&timeZone=Asia/Kolkata`);
    assert.equal(status, 200);
    assert.deepEqual([body.total.runs, body.buckets.map(({ start }) => start), body.timeZone], [1, ["2026-12-19T18:30:00.000Z"], "Asia/Kolkata"]);
    assert.equal((await ask(`to=${TO}`)).status, 400);
    assert.equal((await ask("from=yesterday")).body.error?.message, "from must be a time with a Z or ±hh:mm offset, such as 2026-01-01T12:00:00Z");
  });
});
