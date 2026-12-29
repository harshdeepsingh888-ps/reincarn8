import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { Pool } from "pg";

import { runMigrations } from "../src/config/migrate";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import {
  createTracingRepository,
  GET_DIFF_SPANS_SQL,
  GET_SPAN_OUTLINES_SQL,
} from "../src/modules/tracing/tracing.repo";

/**
 * Migration 011 stores what the outline and the diff read from payloads as
 * generated columns. These are the queries as they were before it, the
 * oracle: the new ones must return the same rows, for spans stored before
 * 011 (filled in by its ALTER), stored after it, and updated after that.
 */
const OLD_OUTLINE_SQL = `
  SELECT trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         input IS NOT NULL AS has_input, output IS NOT NULL AS has_output,
         COALESCE(octet_length(input::text), 0)::bigint
           + COALESCE(octet_length(output::text), 0)::bigint
           + octet_length(attributes::text)::bigint AS payload_bytes,
         error, model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note,
         CASE jsonb_typeof(attributes->'reincarn8.replay.mode')
           WHEN 'string' THEN attributes->>'reincarn8.replay.mode'
           ELSE (attributes->'reincarn8.replay.mode')::text
         END AS replay_mode,
         CASE WHEN kind IN ('llm', 'tool') AND input IS NOT NULL
                   AND NOT (json_typeof(input) = 'object' AND input::jsonb ? 'reincarn8.truncated' AND NOT input::jsonb ? 'sha256')
              THEN md5(input::jsonb::text)
         END AS input_hash,
         CASE WHEN kind = 'tool' AND json_typeof(input) = 'string' THEN input #>> '{}' END AS tool_input_text,
         CASE WHEN kind = 'llm' AND output::jsonb::text LIKE '%"arguments": "%' THEN output END AS llm_output_with_arguments,
         attributes->'claude_agent.result_subtype' AS result_subtype,
         jsonb_strip_nulls(jsonb_build_object(
           'reincarn8.output.source', attributes->'reincarn8.output.source',
           'reincarn8.stream.incomplete', attributes->'reincarn8.stream.incomplete',
           'reincarn8.truncated_fields', attributes->'reincarn8.truncated_fields'
         )) AS replay_attributes
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

const OLD_DIFF_SQL = `
  SELECT span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         error->>'type' AS error_type, error->>'message' AS error_message,
         model, provider, input_tokens, output_tokens, cost_usd, cost_source,
         md5(input::jsonb::text) AS input_hash, md5(output::jsonb::text) AS output_hash,
         attributes->>'reincarn8.replay.source_span_id' AS replay_source_span_id,
         attributes->>'reincarn8.replay.mode' AS replay_mode,
         CASE WHEN kind = 'llm' THEN output END AS llm_output
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

const MIGRATION = "011_add_payload_facts.sql";
const COLUMNS = [
  "payload_bytes",
  "input_md5",
  "output_md5",
  "input_truncated_unhashed",
  "input_is_text",
  "llm_output_text_arguments",
];

/**
 * Payload shapes, as the text a client sent (a json column keeps it):
 * [kind, input, output, attributes]. null is SQL NULL, "null" a JSON null.
 */
const SHAPES: ReadonlyArray<[string, string | null, string | null, string]> = [
  ["llm", `{"messages":[{"role":"user","content":"hi"}]}`, `{"tool_calls":[{"function":{"name":"f","arguments":"{\\"a\\": 1}"}}]}`, `{}`],
  ["llm", `{"b": 1,   "a" :[1,2]}`, `{"tool_calls":[{"function":{"name":"f","arguments":{"a":1}}}]}`, `{"reincarn8.replay.mode":"cached"}`],
  ["llm", `{"reincarn8.truncated":true,"limitBytes":10,"preview":"xx"}`, null, `{"reincarn8.replay.mode":null}`],
  ["llm", `null`, `null`, `{"reincarn8.replay.mode":5}`],
  ["llm", null, `"arguments are mentioned: \\"arguments\\": \\"x\\""`, `{"claude_agent.result_subtype":"error_max_turns"}`],
  ["tool", `{"reincarn8.truncated":true,"limitBytes":10,"sha256":"ab","preview":"x"}`, `"ok"`, `{}`],
  ["tool", `"a text input"`, null, `{}`],
  ["tool", `"${"long text ".repeat(2000)}"`, `{"result":[1,2,3]}`, `{"gen_ai.tool.name":"read"}`],
  ["tool", null, `null`, `{}`],
  ["tool", `{"reincarn8.truncated":true}`, `{}`, `{}`],
  ["tool", `["reincarn8.truncated"]`, `[]`, `{}`],
  ["agent", `{"question":"weather?"}`, `{"answer":"sunny"}`, `{}`],
  ["agent", `"text"`, `{"arguments": "x"}`, `{}`],
  ["retrieval", `{"query":"q"}`, `{"documents":["d"]}`, `{}`],
];

const spanId = (index: number) => `c${index.toString(16).padStart(15, "0")}`;
const at = (index: number) => new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();

test(
  "the outline and the diff read migration 011's columns, and return what the old expressions did",
  { skip: process.env.TEST_DATABASE_URL?.trim() ? false : "TEST_DATABASE_URL is not set" },
  async (t) => {
    // Its own database, so 011 can be taken back and applied to stored spans.
    const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const database = `reincarn8_facts_${randomUUID().replaceAll("-", "")}`;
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

    // Back to 010.
    await pool.query(`ALTER TABLE spans ${COLUMNS.map((column) => `DROP COLUMN ${column}`).join(", ")}`);
    await pool.query("DELETE FROM schema_migrations WHERE version = $1", [MIGRATION]);

    const { rows } = await pool.query<{ id: string }>("INSERT INTO projects (workspace_id, name) SELECT id, 'facts' FROM workspaces WHERE is_default RETURNING id");
    const projectId = (rows[0] as { id: string }).id;
    const before = randomUUID().replaceAll("-", "");
    const after = randomUUID().replaceAll("-", "");

    // Stored before 011, as a 010 server stored them: the text as sent.
    for (const [index, [kind, input, output, attributes]] of SHAPES.entries()) {
      await pool.query(
        `INSERT INTO spans (project_id, trace_id, span_id, name, kind, status, started_at, ended_at, sequence,
                            input, output, attributes)
         VALUES ($1, $2, $3, $4, $5, 'ok', $6, $6, $7, $8::json, $9::json, $10::jsonb)`,
        [projectId, before, spanId(index), `${kind}-${index}`, kind, at(index), index, input, output, attributes],
      );
    }
    assert.deepEqual(await runMigrations(url.href), [MIGRATION]);

    // Stored after 011, through the server's INSERT; then sent again (kept as first stored).
    const tracing = createTracingRepository(pool);
    const ingest = async (change: (value: unknown) => unknown) => {
      const raw = SHAPES.map(([kind, input, output, attributes], index) => ({
        traceId: after,
        spanId: spanId(index),
        name: `${kind}-${index}`,
        kind,
        status: "ok",
        startTime: at(index),
        endTime: at(index),
        sequence: index,
        ...(input === null ? {} : { input: change(JSON.parse(input)) }),
        ...(output === null ? {} : { output: change(JSON.parse(output)) }),
        attributes: JSON.parse(attributes),
      }));
      const validated = validateSpanBatch({ spans: raw });
      assert.ok(validated.ok, validated.ok ? "" : JSON.stringify(validated.issues));
      await tracing.ingestSpans(projectId, validated.spans);
    };
    await ingest((value) => value);
    await ingest(() => ({ resent: true }));

    const compare = async (traceId: string, label: string) => {
      for (const [oldSql, newSql, name] of [
        [OLD_OUTLINE_SQL, GET_SPAN_OUTLINES_SQL, "outline"],
        [OLD_DIFF_SQL, GET_DIFF_SPANS_SQL, "diff"],
      ] as const) {
        const old = await pool.query(oldSql, [projectId, traceId]);
        const now = await pool.query(newSql, [projectId, traceId]);
        assert.equal(old.rows.length, SHAPES.length, `${label} ${name}`);
        assert.deepEqual(now.rows, old.rows, `${label} ${name}`);
      }
    };
    await compare(before, "stored before 011");
    await compare(after, "stored after 011, and sent again");

    // Updated after 011: the columns follow (a later migration renaming keys, say).
    await pool.query(
      `UPDATE spans SET attributes = attributes || '{"added":"a longer value than before"}'::jsonb,
                        input = '{"reincarn8.truncated":true,"preview":"cut"}'::json
       WHERE project_id = $1 AND trace_id = $2 AND span_id = $3`,
      [projectId, before, spanId(0)],
    );
    await pool.query(
      `UPDATE spans SET input = '"now text"'::json, output = '{"arguments": "now text"}'::json
       WHERE project_id = $1 AND trace_id = $2 AND span_id IN ($3, $4)`,
      [projectId, before, spanId(11), spanId(1)],
    );
    await compare(before, "updated after 011");

    // Not vacuous: each fact is both set and unset somewhere.
    const facts = await pool.query<Record<string, unknown>>(
      `SELECT bool_or(input_truncated_unhashed) AS some_unhashed, bool_or(NOT input_truncated_unhashed) AS some_hashed,
              bool_or(input_is_text) AS some_text, bool_or(NOT input_is_text) AS some_not_text,
              bool_or(llm_output_text_arguments) AS some_arguments, bool_or(NOT llm_output_text_arguments) AS some_without,
              bool_or(input_md5 IS NULL) AS some_input_null, bool_or(output_md5 IS NULL) AS some_output_null
       FROM spans WHERE project_id = $1`,
      [projectId],
    );
    assert.deepEqual(Object.values(facts.rows[0] ?? {}), [true, true, true, true, true, true, true, true]);
  },
);
