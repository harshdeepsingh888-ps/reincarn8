import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

import { Client, Pool } from "pg";

import { TRANSACTION_SETTINGS } from "../src/config/connection-settings";
import { runMigrations } from "../src/config/migrate";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import { createTracingRepository, UPSERT_TRACE_SUMMARIES_SQL } from "../src/modules/tracing/tracing.repo";
import { STRICT_PERF } from "./helpers/scaling";

/**
 * Ingesting a batch recomputes the summaries of the traces it touched, and
 * only those: its cost must not grow with the rest of the spans table.
 * Before, the recursive step of `below` (the walk up from spans with usage)
 * was a join, and PostgreSQL planned it as a hash join over a sequential scan
 * of every stored span, of every project, whenever the statistics were from
 * a smaller table (as between autoanalyze runs on a growing one). Its cost
 * estimate (thousands of rows guessed for a walk of a few dozen) is also far
 * above jit_above_cost, so on a connection with JIT on (behind PgBouncer in
 * transaction mode, or where the server's per-connection SET failed) it
 * would be JIT-compiled on every batch; ingest's SET LOCAL covers that.
 * These tests seed unrelated spans, ANALYZE, and check the plan, that ingest
 * turns JIT off, the result and (REINCARN8_PERF=1) the time.
 */

const SKIP = process.env.TEST_DATABASE_URL?.trim() ? false : "TEST_DATABASE_URL is not set";

/** The recursive step as it was: the oracle for the results, and the plan that scanned the table. */
const OLD_STEP = `    SELECT p.project_id, p.trace_id, p.parent_span_id, b.what
    FROM below AS b
    JOIN spans AS p ON p.project_id = b.project_id AND p.trace_id = b.trace_id AND p.span_id = b.span_id
    WHERE p.parent_span_id IS NOT NULL`;
const NEW_STEP = `    SELECT b.project_id, b.trace_id, up.parent_span_id, b.what
    FROM below AS b
    CROSS JOIN LATERAL (
      SELECT p.parent_span_id
      FROM spans AS p
      WHERE p.project_id = $1::uuid AND p.trace_id = b.trace_id AND p.span_id = b.span_id
      LIMIT 1
    ) AS up
    WHERE up.parent_span_id IS NOT NULL`;

/**
 * `count` traces of 20 spans for `projectId`, in one statement: a chain (each
 * span the child of the one before), every other span an LLM call with
 * tokens, so the walk up has work to do. Trace ids start at `first`.
 */
const SEED_SQL = `
  INSERT INTO spans (project_id, trace_id, span_id, parent_span_id, name, kind, status,
                     started_at, ended_at, sequence, input_tokens, output_tokens, cost_usd)
  SELECT $1::uuid,
         lpad(to_hex($2::int + t), 32, '0'),
         lpad(to_hex(i + 1), 16, '0'),
         CASE WHEN i = 0 THEN NULL ELSE lpad(to_hex(i), 16, '0') END,
         CASE WHEN i % 2 = 1 THEN 'chat' ELSE 'step' END,
         CASE WHEN i % 2 = 1 THEN 'llm' ELSE 'function' END,
         'ok',
         timestamptz '2026-01-01' + t * interval '1 second',
         timestamptz '2026-01-01' + t * interval '1 second' + interval '1 millisecond',
         i,
         CASE WHEN i % 2 = 1 THEN 10 END,
         CASE WHEN i % 2 = 1 THEN 5 END,
         CASE WHEN i % 4 = 1 THEN 0.001 END
  FROM generate_series(0, $3::int - 1) AS t, generate_series(0, 19) AS i`;

/** A fresh database with the migrations applied, dropped after the test. */
async function freshDatabase(t: { after: (fn: () => Promise<void>) => void }): Promise<Pool> {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const database = `reincarn8_scope_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${database}`);
  const url = new URL(process.env.TEST_DATABASE_URL ?? "");
  url.pathname = `/${database}`;
  await runMigrations(url.href);
  const pool = new Pool({ connectionString: url.href });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  });
  return pool;
}

async function newProject(pool: Pool, name: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>("INSERT INTO projects (workspace_id, name) SELECT id, $1 FROM workspaces WHERE is_default RETURNING id", [name]);
  return (rows[0] as { id: string }).id;
}

/** Two traces, sent through the server's ingest: a root, a step, and LLM calls with tokens and costs under it. */
function batch(): { traceIds: string[]; spans: unknown[] } {
  const traceIds = [randomUUID().replaceAll("-", ""), randomUUID().replaceAll("-", "")];
  const spans = traceIds.flatMap((traceId) =>
    Array.from({ length: 20 }, (_, index) => ({
      traceId,
      spanId: (index + 1).toString(16).padStart(16, "0"),
      parentSpanId: index === 0 ? null : index === 1 ? "0000000000000001" : "0000000000000002",
      name: index === 0 ? "agent" : index === 1 ? "step" : "chat",
      kind: index === 0 ? "agent" : index === 1 ? "function" : "llm",
      status: "ok",
      startTime: new Date(Date.UTC(2026, 1, 1) + index).toISOString(),
      endTime: new Date(Date.UTC(2026, 1, 1) + index + 1).toISOString(),
      sequence: index,
      // The root also reports the total, as an SDK that sums usage on the agent does: counted once.
      ...(index === 0 ? { inputTokens: 180, outputTokens: 90 } : index > 1 ? { inputTokens: 10, outputTokens: 5, costUsd: 0.001 } : {}),
    })),
  );
  return { traceIds, spans };
}

/** Every node of an EXPLAIN (FORMAT JSON) plan, flattened. */
function planNodes(plan: unknown): Array<Record<string, unknown>> {
  const nodes: Array<Record<string, unknown>> = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const record = node as Record<string, unknown>;
    if (typeof record["Node Type"] === "string") nodes.push(record);
    for (const child of (record.Plans as unknown[] | undefined) ?? []) visit(child);
    if (record.Plan !== undefined) visit(record.Plan);
  };
  for (const entry of plan as unknown[]) visit(entry);
  return nodes;
}

async function seqScansOnSpans(pool: Pool, sql: string, params: unknown[]): Promise<number> {
  const { rows } = await pool.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (FORMAT JSON) ${sql}`, params);
  return planNodes(rows[0]?.["QUERY PLAN"]).filter((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "spans")
    .length;
}

test("the summary query reads only the batch's traces: no sequential scan of spans, with 50,000 unrelated spans stored", { skip: SKIP }, async (t) => {
  const pool = await freshDatabase(t);
  const other = await newProject(pool, "unrelated");
  await pool.query(SEED_SQL, [other, 1, 2_500]);
  const projectId = await newProject(pool, "batch");
  const { traceIds, spans } = batch();
  const validated = validateSpanBatch({ spans });
  assert.ok(validated.ok, validated.ok ? "" : JSON.stringify(validated.issues));
  await createTracingRepository(pool).ingestSpans(projectId, validated.spans);
  await pool.query("ANALYZE spans");

  assert.ok(UPSERT_TRACE_SUMMARIES_SQL.includes(NEW_STEP), "the test's NEW_STEP is the query's step");
  assert.equal(await seqScansOnSpans(pool, UPSERT_TRACE_SUMMARIES_SQL, [projectId, traceIds]), 0);
  // How the old step was planned here, for the record: the bug needs statistics like these to show.
  const old = await seqScansOnSpans(pool, UPSERT_TRACE_SUMMARIES_SQL.replace(NEW_STEP, OLD_STEP), [projectId, traceIds]);
  t.diagnostic(`the old step's plan has ${old} sequential scan(s) of spans`);

  // Run as ingest runs it, in a transaction that starts with TRANSACTION_SETTINGS, after
  // settings that make JIT certain without it (the test pool has no onConnect, so its
  // connections have the database's default). A PostgreSQL built without LLVM never
  // JIT-compiles, and there the "no JIT" check holds trivially: the diagnostic says which.
  const jitIn = async (settings: string[]) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL jit = on");
      await client.query("SET LOCAL jit_above_cost = 0");
      for (const setting of settings) await client.query(setting);
      const { rows } = await client.query<{ "QUERY PLAN": Array<Record<string, unknown>> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${UPSERT_TRACE_SUMMARIES_SQL}`,
        [projectId, traceIds],
      );
      return rows[0]?.["QUERY PLAN"]?.[0]?.JIT !== undefined;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };
  assert.equal(await jitIn([TRANSACTION_SETTINGS]), false, "JIT with ingest's transaction settings");
  t.diagnostic(`without them, this PostgreSQL ${(await jitIn([])) ? "JIT-compiles the query" : "does not JIT-compile (built without LLVM?)"}`);
});

test("ingest sends TRANSACTION_SETTINGS first in its transaction", { skip: SKIP }, async (t) => {
  const pool = await freshDatabase(t);
  const projectId = await newProject(pool, "batch");
  const validated = validateSpanBatch({ spans: batch().spans });
  assert.ok(validated.ok);
  const query = t.mock.method(Client.prototype, "query");
  await createTracingRepository(pool).ingestSpans(projectId, validated.spans);
  const sent = query.mock.calls.map((call) => call.arguments[0]).filter((text): text is string => typeof text === "string");
  const begin = sent.indexOf("BEGIN");
  assert.ok(begin >= 0, JSON.stringify(sent.map((text) => text.slice(0, 40))));
  assert.equal(sent[begin + 1], TRANSACTION_SETTINGS);
});

test("the summaries are the same as the old step's, for the batch's traces and the seeded ones", { skip: SKIP }, async (t) => {
  const pool = await freshDatabase(t);
  const seeded = await newProject(pool, "seeded");
  await pool.query(SEED_SQL, [seeded, 1, 50]);
  const projectId = await newProject(pool, "batch");
  const { traceIds, spans } = batch();
  const validated = validateSpanBatch({ spans });
  assert.ok(validated.ok, validated.ok ? "" : JSON.stringify(validated.issues));
  await createTracingRepository(pool).ingestSpans(projectId, validated.spans);
  const seededIds = Array.from({ length: 50 }, (_, index) => (index + 1).toString(16).padStart(32, "0"));

  // Each query in a transaction that is rolled back, so both start from the same rows.
  const summaries = async (sql: string, project: string, ids: string[]) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql, [project, ids]);
      const { rows } = await client.query(
        `SELECT trace_id, name, root_span_id, status, started_at, ended_at, span_count, error_count,
                input_tokens, output_tokens, cost_usd, cost_source, source_trace_id, replayed_from_span_id
         FROM traces WHERE project_id = $1 AND trace_id = ANY ($2::text[]) ORDER BY trace_id`,
        [project, ids],
      );
      return rows;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };
  const oldSql = UPSERT_TRACE_SUMMARIES_SQL.replace(NEW_STEP, OLD_STEP);
  assert.notEqual(oldSql, UPSERT_TRACE_SUMMARIES_SQL);
  for (const [project, ids, label] of [
    [projectId, traceIds, "the batch"],
    [seeded, seededIds, "the seeded traces"],
  ] as const) {
    const now = await summaries(UPSERT_TRACE_SUMMARIES_SQL, project, [...ids]);
    assert.equal(now.length, ids.length, label);
    assert.deepEqual(now, await summaries(oldSql, project, [...ids]), label);
  }
  // The batch's root reports the total of the calls below it: counted once, not twice.
  // The token totals are BIGINT, which node-pg returns as strings: Number() them.
  const [first] = await summaries(UPSERT_TRACE_SUMMARIES_SQL, projectId, [traceIds[0] as string]);
  assert.deepEqual([first?.span_count, Number(first?.input_tokens), Number(first?.output_tokens)], [20, 180, 90]);
});

test(
  "one batch's ingest takes about as long with 200,000 unrelated spans stored as with none (REINCARN8_PERF=1)",
  { skip: SKIP || (STRICT_PERF ? false : "set REINCARN8_PERF=1 to run") },
  async (t) => {
    const pool = await freshDatabase(t);
    const projectId = await newProject(pool, "batch");
    const repository = createTracingRepository(pool);
    // Best of `rounds` fresh batches, so a pause in one does not decide it.
    const bestIngest = async (rounds: number) => {
      let best = Number.POSITIVE_INFINITY;
      for (let round = 0; round < rounds; round += 1) {
        const validated = validateSpanBatch({ spans: batch().spans });
        assert.ok(validated.ok);
        const started = performance.now();
        await repository.ingestSpans(projectId, validated.spans);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    await bestIngest(2); // warm up
    const empty = await bestIngest(7);
    await pool.query(SEED_SQL, [await newProject(pool, "unrelated"), 1, 10_000]);
    await pool.query("ANALYZE spans");
    const full = await bestIngest(7);
    const ratio = full / empty;
    const text = `best ingest ${empty.toFixed(1)} ms with none stored, ${full.toFixed(1)} ms with 200,000: ratio ${ratio.toFixed(2)} (at most 3)`;
    t.diagnostic(text);
    // Reading the table would make this tens of times slower; a lookup per step stays flat.
    assert.ok(ratio <= 3, text);
  },
);
