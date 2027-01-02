import type { Pool, PoolClient } from "pg";

import { TRANSACTION_SETTINGS } from "../../config/connection-settings";
import type { JsonObject, JsonValue } from "../../shared/json";
import { COUNT_STORED_SQL } from "../usage/usage.repo";
import { toolCallsOf } from "./divergence";
import { hasMalformedArguments, isTurnLimitSubtype, type SignalFacts } from "./signals";
import { COST_NOTES } from "./types";
import type {
  CostNote,
  CostSource,
  DiffSource,
  DiffSpan,
  IngestResult,
  IngestSpan,
  ProjectId,
  SpanError,
  SpanId,
  SpanKind,
  SpanOutline,
  SpanStatus,
  StoredSpan,
  TraceCursor,
  TraceFilter,
  TraceId,
  TraceListQuery,
  TraceSummary,
} from "./types";
import { REPLAY_ATTRIBUTES } from "./unservable";

export interface StoredTrace {
  trace: TraceSummary;
  spans: StoredSpan[];
}

/**
 * An outline span with what the failure signals need of its payloads, and
 * the attributes `unservable` is worked out from (REPLAY_ATTRIBUTES): that
 * depends on the whole trace, so the service adds it.
 */
export type StoredSpanOutline = Omit<SpanOutline, "unservable"> & {
  signalFacts: SignalFacts;
  replayAttributes: JsonObject;
};

export interface StoredTraceOutline {
  trace: TraceSummary;
  spans: StoredSpanOutline[];
}

/** Every method is scoped to one project: no query can read another's rows. */
export interface TracingRepository {
  ingestSpans(projectId: ProjectId, spans: readonly IngestSpan[]): Promise<IngestResult>;
  /**
   * Newest first: started_at DESC, then trace_id DESC. `query.limit` rows
   * at most, after `query.after`, matching `query.filter`.
   */
  listTraces(projectId: ProjectId, query: TraceListQuery): Promise<TraceSummary[]>;
  /** The trace and all its spans, or null if this project has no such trace. */
  getTrace(projectId: ProjectId, traceId: TraceId): Promise<StoredTrace | null>;
  /** Like getTrace, but the spans come without input, output and attributes. */
  getTraceOutline(projectId: ProjectId, traceId: TraceId): Promise<StoredTraceOutline | null>;
  /** One span with every field, or null if this project has no such span in that trace. */
  getSpan(projectId: ProjectId, traceId: TraceId, spanId: SpanId): Promise<StoredSpan | null>;
  /**
   * Two traces as GET /v1/diff compares them, read in one snapshot: their
   * summaries and spans, payloads replaced by hashes. Null for a trace this
   * project does not have.
   */
  getDiffSources(
    projectId: ProjectId,
    baseTraceId: TraceId,
    headTraceId: TraceId,
  ): Promise<{ base: DiffSource | null; head: DiffSource | null }>;
}

/**
 * Escapes LIKE's wildcards (`%`, `_`) and its escape character (`\`)
 * so user text matches literally. Used with `ESCAPE '\'`.
 */
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/**
 * First key of the two-int4 form of pg_advisory_xact_lock, used for
 * per-trace ingest locks. The two-int4 key space is separate from the
 * single-bigint one the migration runner locks in, so they cannot collide.
 */
export const TRACE_LOCK_NAMESPACE = 41_022;

/**
 * Serializes concurrent ingests of the same trace for the rest of the
 * transaction. Without it, under READ COMMITTED, two batches for one trace
 * could each recompute the summary without seeing the other's uncommitted
 * spans, and the last commit would leave an undercount.
 *
 * Locks are taken in ascending lock-key order, so two batches touching
 * overlapping traces queue on the same key first and cannot deadlock.
 * Sorting by the key, not the trace id, keeps that true when two trace
 * ids hash to the same key: the collision then only serializes two
 * unrelated traces, and taking one key twice in a transaction is allowed.
 *
 * The ORDER BY decides the order the locks are taken in because Postgres
 * evaluates volatile functions in the select list after sorting (in
 * EXPLAIN VERBOSE the lock call sits above the Sort). The integration suite
 * checks the order through pg_locks.
 */
const LOCK_TRACES_SQL = `
  SELECT pg_advisory_xact_lock($1::int4, k.lock_key)
  FROM (
    SELECT hashtext($2::text || '/' || trace_id) AS lock_key
    FROM unnest($3::text[]) AS trace_id
  ) AS k
  ORDER BY k.lock_key`;

/** Takes the per-trace ingest locks; exported so tests can check their order. */
export async function lockTraces(
  client: Pick<PoolClient, "query">,
  projectId: ProjectId,
  traceIds: readonly TraceId[],
): Promise<void> {
  await client.query(LOCK_TRACES_SQL, [TRACE_LOCK_NAMESPACE, projectId, traceIds]);
}

/**
 * All spans arrive as one JSON array parameter, which keeps a 1000-span
 * batch far below Postgres's 65,535 bind-parameter limit.
 *
 * JSON, not JSONB: input and output are stored as the text they were sent
 * with, so a replay serves objects back with their keys in the order the
 * program made them (see migration 006). error and attributes are JSONB.
 *
 * json_array_elements plus `->` is used instead of json_to_recordset
 * because the latter turns a JSON null into SQL NULL: `s->'input'` is SQL
 * NULL when the key is absent ("not recorded") and a JSON null when it
 * was sent as null ("recorded as null"). `error` carries no such
 * distinction, so its JSON null becomes SQL NULL to satisfy
 * spans_status_error_chk.
 *
 * RETURNING lists only the spans actually inserted, which tells the
 * caller which traces changed.
 *
 * ON CONFLICT DO NOTHING makes retries safe: a span already stored keeps
 * its first-written content.
 */
const INSERT_SPANS_SQL = `
  INSERT INTO spans (
    project_id, trace_id, span_id, parent_span_id, name, kind, status,
    started_at, ended_at, sequence, input, output, error,
    model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note, attributes
  )
  SELECT
    $1::uuid,
    s->>'traceId',
    s->>'spanId',
    s->>'parentSpanId',
    s->>'name',
    s->>'kind',
    s->>'status',
    (s->>'startTime')::timestamptz,
    (s->>'endTime')::timestamptz,
    (s->>'sequence')::integer,
    s->'input',
    s->'output',
    NULLIF((s->'error')::jsonb, 'null'::jsonb),
    s->>'model',
    s->>'provider',
    (s->>'inputTokens')::integer,
    (s->>'outputTokens')::integer,
    (s->>'costUsd')::numeric,
    s->>'costSource',
    s->>'costNote',
    (s->'attributes')::jsonb
  FROM json_array_elements($2::json) AS s
  ON CONFLICT (project_id, trace_id, span_id) DO NOTHING
  RETURNING trace_id`;

/**
 * Recomputes each touched trace's summary from all of its stored spans
 * rather than adjusting it incrementally, so the result does not depend on
 * the order spans and batches arrived in, and re-ingesting is a no-op.
 * The root is the span without a parent; when a buggy client sends
 * several, the first in span order (see GET_SPANS_SQL) wins, so it is
 * also the first root of the trace tree.
 *
 * The trace's status is its root span's status: an agent that recovered
 * from a failed tool call succeeded, and error_count still records the
 * failure. Until the root arrives there is nothing to defer to, so the
 * trace counts as failed if any span received so far failed.
 *
 * The trace's cost_source is 'estimated' when any span's cost is, so a
 * total that counts an estimate is marked as one. A span stored before
 * migration 007 has a NULL source next to a reported cost.
 *
 * Lineage (source_trace_id, replayed_from_span_id) comes from the root
 * span's reincarn8.replay.* attributes: source_trace_id must be an id,
 * and from_span_id either an id (a replay from that span) or absent (a
 * full replay, which serves every recorded call). A malformed value, or a
 * from_span_id present but not an id, means no lineage; it is never a
 * reason to reject the span.
 *
 * Tokens and cost are totalled by the rule in usage-totals.ts: a span's
 * tokens count unless a span below it reports tokens, and its cost unless
 * one below reports a cost, so usage that a source also reports, summed,
 * on an agent span is counted once. `below` walks up the parent links
 * from every span with usage, one primary-key lookup per step; UNION, not
 * UNION ALL, stops each walk at an ancestor already reached (and on a
 * parent cycle). It runs over the spans present, so a late batch brings
 * the totals right when the summary is recomputed.
 *
 * The step is a LATERAL with LIMIT 1 and the project as a constant, as in
 * LLM_COUNTS, so it is a primary-key lookup whatever the statistics say. As
 * a join, with statistics from a smaller table (as between autoanalyze
 * runs on a growing one), PostgreSQL estimated the recursion's work table
 * at thousands of rows (there were 80) and hash-joined it with a sequential
 * scan of the whole spans table: every project's spans, on every ingest
 * batch, so ingesting got slower as the database grew (1 s a batch at
 * 437,000 stored spans; through the server, 50 clients fell from about
 * 16,000 spans/s to 1,400-2,100). test/summary-scope.integration.test.ts checks the plan.
 */
export const UPSERT_TRACE_SUMMARIES_SQL = `
  WITH RECURSIVE below (project_id, trace_id, span_id, what) AS (
    SELECT s.project_id, s.trace_id, s.parent_span_id, usage.what
    FROM spans AS s
    CROSS JOIN LATERAL (
      SELECT 'tokens'::text WHERE s.input_tokens IS NOT NULL OR s.output_tokens IS NOT NULL
      UNION ALL
      SELECT 'cost'::text WHERE s.cost_usd IS NOT NULL
    ) AS usage (what)
    WHERE s.project_id = $1::uuid AND s.trace_id = ANY ($2::text[]) AND s.parent_span_id IS NOT NULL
    UNION
    SELECT b.project_id, b.trace_id, up.parent_span_id, b.what
    FROM below AS b
    CROSS JOIN LATERAL (
      SELECT p.parent_span_id
      FROM spans AS p
      WHERE p.project_id = $1::uuid AND p.trace_id = b.trace_id AND p.span_id = b.span_id
      LIMIT 1
    ) AS up
    WHERE up.parent_span_id IS NOT NULL
  )
  INSERT INTO traces (
    project_id, trace_id, name, root_span_id, status, started_at, ended_at,
    span_count, error_count, input_tokens, output_tokens, cost_usd, cost_source,
    source_trace_id, replayed_from_span_id, updated_at
  )
  SELECT
    summary.project_id, summary.trace_id, summary.name, summary.root_span_id, summary.status,
    summary.started_at, summary.ended_at, summary.span_count, summary.error_count,
    summary.input_tokens, summary.output_tokens, summary.cost_usd, summary.cost_source,
    CASE WHEN lineage.lineage_ok THEN summary.root_attributes->>'reincarn8.replay.source_trace_id' END,
    CASE WHEN lineage.lineage_ok THEN summary.root_attributes->>'reincarn8.replay.from_span_id' END,
    now()
  FROM (
  SELECT
    s.project_id,
    s.trace_id,
    (array_agg(s.name ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1],
    (array_agg(s.span_id ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1],
    COALESCE(
      (array_agg(s.status ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
        FILTER (WHERE s.parent_span_id IS NULL))[1],
      CASE WHEN bool_or(s.status = 'error') THEN 'error' ELSE 'ok' END
    ),
    min(s.started_at),
    max(s.ended_at),
    count(*),
    count(*) FILTER (WHERE s.status = 'error'),
    sum(s.input_tokens) FILTER (WHERE NOT counted.tokens_below),
    sum(s.output_tokens) FILTER (WHERE NOT counted.tokens_below),
    sum(s.cost_usd) FILTER (WHERE NOT counted.cost_below),
    CASE
      WHEN bool_or(s.cost_source = 'estimated') FILTER (WHERE NOT counted.cost_below) THEN 'estimated'
      WHEN bool_or(s.cost_usd IS NOT NULL) FILTER (WHERE NOT counted.cost_below) THEN 'reported'
    END,
    (array_agg(s.attributes ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id)
      FILTER (WHERE s.parent_span_id IS NULL))[1]
  FROM spans AS s
  LEFT JOIN (
    SELECT project_id, trace_id, span_id, bool_or(what = 'tokens'), bool_or(what = 'cost')
    FROM below
    GROUP BY project_id, trace_id, span_id
  ) AS marked (project_id, trace_id, span_id, tokens_below, cost_below)
    ON marked.project_id = s.project_id AND marked.trace_id = s.trace_id AND marked.span_id = s.span_id
  CROSS JOIN LATERAL (
    SELECT COALESCE(marked.tokens_below, false), COALESCE(marked.cost_below, false)
  ) AS counted (tokens_below, cost_below)
  WHERE s.project_id = $1::uuid AND s.trace_id = ANY ($2::text[])
  GROUP BY s.project_id, s.trace_id
  ) AS summary (
    project_id, trace_id, name, root_span_id, status, started_at, ended_at,
    span_count, error_count, input_tokens, output_tokens, cost_usd, cost_source, root_attributes
  )
  CROSS JOIN LATERAL (
    SELECT COALESCE(
      summary.root_attributes->>'reincarn8.replay.source_trace_id' ~ '^[0-9a-f]{32}$'
        AND (
          NOT (summary.root_attributes ? 'reincarn8.replay.from_span_id')
          OR summary.root_attributes->>'reincarn8.replay.from_span_id' ~ '^[0-9a-f]{16}$'
        ),
      false
    ) AS lineage_ok
  ) AS lineage
  ON CONFLICT (project_id, trace_id) DO UPDATE SET
    name = EXCLUDED.name,
    root_span_id = EXCLUDED.root_span_id,
    status = EXCLUDED.status,
    started_at = EXCLUDED.started_at,
    ended_at = EXCLUDED.ended_at,
    span_count = EXCLUDED.span_count,
    error_count = EXCLUDED.error_count,
    input_tokens = EXCLUDED.input_tokens,
    output_tokens = EXCLUDED.output_tokens,
    cost_usd = EXCLUDED.cost_usd,
    cost_source = EXCLUDED.cost_source,
    source_trace_id = EXCLUDED.source_trace_id,
    replayed_from_span_id = EXCLUDED.replayed_from_span_id,
    updated_at = EXCLUDED.updated_at`;

/**
 * A trace's LLM span counts, joined to a traces row aliased t. They are
 * worked out when the trace is read, not stored with its summary, so
 * every trace has them, older ones included, with no schema change.
 *
 * Unpriced: an LLM call that was made (no reincarn8.replay.mode, or
 * "live", as the estimator reads it) and reports a token count, with no
 * cost. That is exactly the spans the estimator gives a cost_note, plus
 * those stored before cost notes or with estimation off. The notes come
 * back counted, as a JSON object, for mostCommonCostNote: picking the
 * most common in SQL would put a sort in every trace's plan.
 *
 * An LLM span with a span below it that reports tokens or a cost is not an
 * unpriced call either: its usage is a total over the calls below it (see
 * docs/INGESTION_API.md#usage-totals), which the trace totals count
 * instead, so its own missing cost leaves nothing out. That holds for a
 * total by cost alone too (tokens nowhere below it, a cost somewhere
 * below): the trace totals count its tokens, but its call's cost is the
 * one below it, so it is priced. "Below it" is worked out once per trace,
 * walking up: covered holds every ancestor of a span with usage, each step
 * a primary-key lookup, and UNION ends a cycle.
 *
 * covered depends only on t, so `NOT IN` reads it as a hashed SubPlan:
 * built once per trace, and only when an otherwise unpriced span asks, so
 * a trace with none never works it out. (`NOT EXISTS ... WHERE span_id =`
 * scanned all of covered for every span: quadratic.) NOT IN is safe here
 * because neither side can be NULL: the seed and the step both keep only
 * a parent_span_id that is not NULL, and span_id is in the primary key.
 *
 * Each trace's spans are read through the spans primary key. Measured on
 * a list page of 50 traces, PostgreSQL 16, with the server's jit = off
 * (config/connection-settings.ts), median of 7:
 * - 1,000 traces of 50 spans: about 5 ms, with statistics or without
 *   (1.8 ms without the unpriced rule).
 * - Traces of 2,000 spans, 500 of them LLM calls: about 27 ms when they
 *   are priced (23 ms without the rule); when every one is unpriced (an
 *   unknown model, say), about 150 ms with statistics and 127 ms without.
 * A partial index on LLM spans could cut the 2,000-span cases further; it
 * is left out until that matters.
 */
const LLM_COUNTS = `
  CROSS JOIN LATERAL (
    WITH RECURSIVE covered (span_id) AS (
      SELECT u.parent_span_id
      FROM spans AS u
      WHERE u.project_id = t.project_id AND u.trace_id = t.trace_id
        AND u.parent_span_id IS NOT NULL
        AND (u.input_tokens IS NOT NULL OR u.output_tokens IS NOT NULL OR u.cost_usd IS NOT NULL)
      UNION
      -- A LATERAL with LIMIT 1, so the step is a primary-key lookup whatever
      -- the statistics say: as a join, a plan made without them filtered
      -- the trace's spans for every covered row.
      SELECT up.parent_span_id
      FROM covered AS c
      CROSS JOIN LATERAL (
        SELECT p.parent_span_id
        FROM spans AS p
        WHERE p.project_id = t.project_id AND p.trace_id = t.trace_id AND p.span_id = c.span_id
        LIMIT 1
      ) AS up
      WHERE up.parent_span_id IS NOT NULL
    )
    SELECT
      COALESCE(sum(g.spans), 0)::int AS llm_span_count,
      COALESCE(sum(g.unpriced), 0)::int AS unpriced_llm_span_count,
      jsonb_object_agg(g.cost_note, g.unpriced) FILTER (WHERE g.cost_note IS NOT NULL AND g.unpriced > 0)
        AS unpriced_cost_notes
    FROM (
      SELECT one.cost_note, count(*) AS spans, count(*) FILTER (WHERE one.unpriced) AS unpriced
      FROM (
        SELECT
          s.cost_note,
          -- CASE, so covered is read only for an otherwise unpriced span.
          CASE
            WHEN s.cost_usd IS NULL
              AND (s.input_tokens IS NOT NULL OR s.output_tokens IS NOT NULL)
              AND (s.attributes->'reincarn8.replay.mode' IS NULL
                OR s.attributes->'reincarn8.replay.mode' = '"live"'::jsonb)
            THEN s.span_id NOT IN (SELECT covered.span_id FROM covered)
            ELSE false
          END AS unpriced
        FROM spans AS s
        WHERE s.project_id = t.project_id AND s.trace_id = t.trace_id AND s.kind = 'llm'
      ) AS one
      GROUP BY one.cost_note
    ) AS g
  ) AS llm`;

const TRACE_COLUMNS = `
  t.trace_id, t.name, t.root_span_id, t.status, t.started_at, t.ended_at, t.span_count,
  t.error_count, t.input_tokens, t.output_tokens, t.cost_usd, t.cost_source, t.updated_at,
  t.source_trace_id, t.replayed_from_span_id, t.good,
  llm.llm_span_count, llm.unpriced_llm_span_count, llm.unpriced_cost_notes`;

/**
 * Keyset pagination: the row comparison matches the index order
 * (project_id, started_at DESC, trace_id DESC), so each page is an index
 * range scan however deep it is, unlike OFFSET.
 *
 * The SQL is put together from fixed fragments only; every value, the
 * user's search text included, is a bind parameter. Filters are checked
 * while walking that index, which stops once a page is full: cheap when
 * matches are common, a longer scan when they are rare.
 */
export function buildListTracesQuery(
  projectId: ProjectId,
  { limit, after, filter }: TraceListQuery,
): { text: string; values: unknown[] } {
  const { conditions, values, parameter } = traceConditions(projectId, filter, after);
  return {
    // The page is chosen first, in a subquery with LIMIT, which PostgreSQL
    // does not flatten: the counts run for its traces only, whatever the
    // plan. With them in the same query, a plan made without statistics
    // worked them out for every trace of the project, then sorted.
    text: `
  SELECT ${TRACE_COLUMNS}
  FROM (
    SELECT t.*
    FROM traces AS t
    WHERE ${conditions.join(" AND ")}
    ORDER BY t.started_at DESC, t.trace_id DESC
    LIMIT ${parameter(limit)}
  ) AS t
  ${LLM_COUNTS}
  ORDER BY t.started_at DESC, t.trace_id DESC`,
    values,
  };
}

/** These traces, newest first: those a search found. */
export function buildFoundTracesQuery(projectId: ProjectId, traceIds: readonly TraceId[]): [text: string, values: unknown[]] {
  return [
    `
  SELECT ${TRACE_COLUMNS}
  FROM traces AS t
  ${LLM_COUNTS}
  WHERE t.project_id = $1::uuid AND t.trace_id = ANY ($2::text[])
  ORDER BY t.started_at DESC, t.trace_id DESC`,
    [projectId, traceIds],
  ];
}

/**
 * What a trace `t` has to be to come after `after` in the list with `filter`,
 * its text in the spans aside (see run-search.ts). `parameter` adds a value
 * and gives its place in the query.
 */
export function traceConditions(projectId: ProjectId, filter: TraceFilter, after: TraceCursor | null) {
  const values: unknown[] = [projectId];
  const conditions = ["t.project_id = $1::uuid"];
  const parameter = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };

  if (after !== null) {
    const startTime = parameter(after.startTime);
    const traceId = parameter(after.traceId);
    conditions.push(`(t.started_at, t.trace_id) < (${startTime}::timestamptz, ${traceId}::text)`);
  }
  if (filter.status !== null) {
    conditions.push(`t.status = ${parameter(filter.status)}`);
  }
  if (filter.nameContains !== null) {
    conditions.push(
      `t.name ILIKE '%' || ${parameter(escapeLikePattern(filter.nameContains))} || '%' ESCAPE '\\'`,
    );
  }
  // Implies source_trace_id IS NOT NULL, so traces_project_source_idx
  // serves this in index order.
  const replayOf = filter.replayOf ?? null;
  if (replayOf !== null) {
    conditions.push(`t.source_trace_id = ${parameter(replayOf)}`);
  }
  // Both ends of a range of the index.
  const { from = null, to = null } = filter;
  if (from !== null) {
    conditions.push(`t.started_at >= ${parameter(from)}::timestamptz`);
  }
  if (to !== null) {
    conditions.push(`t.started_at < ${parameter(to)}::timestamptz`);
  }
  // traces_project_good_started_idx serves good and bad in index order. It has
  // only runs with a score, which for the bad ones PostgreSQL has to be told.
  const score = filter.score ?? null;
  if (score !== null) {
    conditions.push(score === "none" ? "t.good IS NULL" : `t.good IS NOT NULL AND t.good = ${score === "good"}`);
  }
  return { conditions, values, parameter };
}

const GET_TRACE_SQL = `
  SELECT ${TRACE_COLUMNS}
  FROM traces AS t
  ${LLM_COUNTS}
  WHERE t.project_id = $1::uuid AND t.trace_id = $2`;

/**
 * Of a SpanRow. node-postgres turns both SQL NULL and a JSONB null into JS
 * null, so the has_* flags carry the difference between "not recorded" and
 * "recorded as null".
 */
export const SPAN_COLUMNS = `trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         input IS NOT NULL AS has_input, input,
         output IS NOT NULL AS has_output, output,
         error, model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note, attributes`;

/** The order matches compareSpans in trace-tree.ts. */
const GET_SPANS_SQL = `
  SELECT ${SPAN_COLUMNS}
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

/**
 * GET_SPANS_SQL without the payload columns. payload_bytes is the size of
 * what was left out as JSONB's text form, which spaces things slightly
 * differently from the JSON a client receives, hence "approximate".
 * replay_mode is the one attribute kept, so a client can tell a replay's
 * served step from a call that was made: a string as is, any other value
 * as its JSON text. A JSON null reads "null", not as no mode, because the
 * estimator and the unpriced count take any value but "live" as a replay
 * step.
 *
 * The four columns after it are what the failure signals need of the payloads
 * (see signals.ts), without reading them all: the MD5 of an llm or tool
 * span's input (none for a truncated input without the whole one's
 * sha256), a tool span's input when it is text, an llm span's output
 * only when it holds a text `arguments` (a tool call's), and the
 * claude_agent.result_subtype attribute.
 *
 * replay_attributes holds the REPLAY_ATTRIBUTES the span has (see
 * unservable.ts).
 *
 * What it needs of the payloads comes from the columns migration 011 works
 * out when a span is written (payload_bytes, input_md5, ...), so no
 * payload is read but the few it returns: reading every payload made the
 * outline of a 10,000-span trace with 20 KB model payloads take about 1 s,
 * against about 18 ms now. The payload columns are json, which keeps the
 * text the client sent (migration 006); those columns work from its jsonb
 * form, whose text orders keys and spaces them one way, so equal inputs
 * hash alike and the pattern matches however the JSON was written.
 * test/payload-facts.integration.test.ts checks this query against the
 * expressions it used before, row by row.
 */
export const GET_SPAN_OUTLINES_SQL = `
  SELECT trace_id, span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         input IS NOT NULL AS has_input, output IS NOT NULL AS has_output,
         payload_bytes,
         error, model, provider, input_tokens, output_tokens, cost_usd, cost_source, cost_note,
         CASE jsonb_typeof(attributes->'reincarn8.replay.mode')
           WHEN 'string' THEN attributes->>'reincarn8.replay.mode'
           ELSE (attributes->'reincarn8.replay.mode')::text
         END AS replay_mode,
         CASE WHEN kind IN ('llm', 'tool') AND input_md5 IS NOT NULL AND input_truncated_unhashed IS NOT TRUE
              THEN input_md5
         END AS input_hash,
         CASE WHEN kind = 'tool' AND input_is_text THEN input #>> '{}' END AS tool_input_text,
         CASE WHEN llm_output_text_arguments THEN output END AS llm_output_with_arguments,
         attributes->'claude_agent.result_subtype' AS result_subtype,
         jsonb_strip_nulls(jsonb_build_object(${REPLAY_ATTRIBUTES.map((key) => `'${key}', attributes->'${key}'`).join(", ")}))
           AS replay_attributes
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

/** A primary-key lookup. */
const GET_SPAN_SQL = `
  SELECT ${SPAN_COLUMNS}
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2 AND span_id = $3`;

/**
 * The spans of a trace for the diff, in the order of GET_SPANS_SQL. No
 * payloads but an LLM span's output: md5 of each payload's JSONB text
 * instead (normalized, so equal values hash equally whatever their key
 * order), NULL when not recorded, as migration 011 stores it.
 */
export const GET_DIFF_SPANS_SQL = `
  SELECT span_id, parent_span_id, name, kind, status, started_at, ended_at, sequence,
         error->>'type' AS error_type, error->>'message' AS error_message,
         model, provider, input_tokens, output_tokens, cost_usd, cost_source,
         input_md5 AS input_hash, output_md5 AS output_hash,
         attributes->>'reincarn8.replay.source_span_id' AS replay_source_span_id,
         attributes->>'reincarn8.replay.mode' AS replay_mode,
         CASE WHEN kind = 'llm' THEN output END AS llm_output
  FROM spans
  WHERE project_id = $1::uuid AND trace_id = $2
  ORDER BY started_at, sequence NULLS LAST, span_id`;

/** As node-postgres returns it: BIGINT and NUMERIC arrive as strings. */
export interface TraceRow {
  trace_id: TraceId;
  name: string | null;
  root_span_id: SpanId | null;
  status: SpanStatus;
  started_at: Date;
  ended_at: Date;
  span_count: number;
  error_count: number;
  input_tokens: string | null;
  output_tokens: string | null;
  cost_usd: string | null;
  cost_source: CostSource | null;
  updated_at: Date;
  source_trace_id: TraceId | null;
  replayed_from_span_id: SpanId | null;
  good: boolean | null;
  llm_span_count: number;
  unpriced_llm_span_count: number;
  /** Spans per cost note; null when no LLM span has one. */
  unpriced_cost_notes: Record<string, number> | null;
}

interface DiffSpanRow {
  span_id: SpanId;
  parent_span_id: SpanId | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  started_at: Date;
  ended_at: Date;
  sequence: number | null;
  error_type: string | null;
  error_message: string | null;
  model: string | null;
  provider: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  cost_source: CostSource | null;
  input_hash: string | null;
  output_hash: string | null;
  replay_source_span_id: string | null;
  replay_mode: string | null;
  llm_output: JsonValue | null;
}

export interface SpanRow {
  trace_id: TraceId;
  span_id: SpanId;
  parent_span_id: SpanId | null;
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  started_at: Date;
  ended_at: Date;
  sequence: number | null;
  has_input: boolean;
  input: JsonValue;
  has_output: boolean;
  output: JsonValue;
  error: SpanError | null;
  model: string | null;
  provider: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | null;
  cost_source: CostSource | null;
  cost_note: string | null;
  attributes: JsonObject;
}

type SpanOutlineRow = Omit<SpanRow, "input" | "output" | "attributes"> & {
  payload_bytes: string;
  replay_mode: string | null;
  input_hash: string | null;
  tool_input_text: string | null;
  llm_output_with_arguments: JsonValue | null;
  result_subtype: JsonValue | null;
  replay_attributes: JsonObject;
};

/**
 * BIGINT and NUMERIC as numbers. Token sums stay far below 2^53, and cost
 * is a float in the API anyway; clients wanting exact decimal arithmetic
 * should sum span costs themselves.
 */
function toNumberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

/**
 * A row's cost source. Rows stored before migration 007 have none next to
 * a cost, which the client reported: the server did not estimate then.
 */
function toCostSource(source: CostSource | null, costUsd: string | null): CostSource | null {
  return source ?? (costUsd === null ? null : "reported");
}

/**
 * The note most of a trace's unpriced LLM spans have, from spans per
 * note; a tie goes to the code that sorts first. Codes this server does
 * not know are left out, as toCostNote leaves them out of a span.
 */
export function mostCommonCostNote(counts: Readonly<Record<string, number>>): CostNote | null {
  let top: CostNote | null = null;
  let topCount = 0;
  for (const note of [...COST_NOTES].sort()) {
    const count = Object.hasOwn(counts, note) ? (counts[note] ?? 0) : 0;
    if (count > topCount) {
      top = note;
      topCount = count;
    }
  }
  return top;
}

/** A row's cost note; one this server does not know reads as none. */
function toCostNote(note: string | null): CostNote | null {
  return COST_NOTES.find((known) => known === note) ?? null;
}

export function toTraceSummary(row: TraceRow): TraceSummary {
  return {
    traceId: row.trace_id,
    name: row.name,
    rootSpanId: row.root_span_id,
    status: row.status,
    startTime: row.started_at.toISOString(),
    endTime: row.ended_at.toISOString(),
    durationMs: row.ended_at.getTime() - row.started_at.getTime(),
    spanCount: row.span_count,
    errorCount: row.error_count,
    inputTokens: toNumberOrNull(row.input_tokens),
    outputTokens: toNumberOrNull(row.output_tokens),
    costUsd: toNumberOrNull(row.cost_usd),
    costSource: toCostSource(row.cost_source, row.cost_usd),
    llmSpanCount: row.llm_span_count,
    unpricedLlmSpanCount: row.unpriced_llm_span_count,
    unpricedCostNote: mostCommonCostNote(row.unpriced_cost_notes ?? {}),
    updatedAt: row.updated_at.toISOString(),
    replayOf: row.source_trace_id !== null ? { traceId: row.source_trace_id, spanId: row.replayed_from_span_id } : null,
    score: row.good === null ? null : row.good ? "good" : "bad",
  };
}

function toDiffSpan(row: DiffSpanRow): DiffSpan {
  return {
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    startTime: row.started_at.toISOString(),
    endTime: row.ended_at.toISOString(),
    durationMs: row.ended_at.getTime() - row.started_at.getTime(),
    sequence: row.sequence,
    errorType: row.error_type,
    errorMessage: row.error_message,
    model: row.model,
    provider: row.provider,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: toNumberOrNull(row.cost_usd),
    costSource: toCostSource(row.cost_source, row.cost_usd),
    inputHash: row.input_hash,
    outputHash: row.output_hash,
    // SQL NULL (not recorded) and JSON null both read as null: the hash tells them apart.
    toolCalls: row.kind === "llm" && row.output_hash !== null ? toolCallsOf(row.llm_output) : null,
    replaySourceSpanId: row.replay_source_span_id,
    replayMode: row.replay_mode,
  };
}

export function toStoredSpan(row: SpanRow): StoredSpan {
  const span: StoredSpan = {
    traceId: row.trace_id,
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    startTime: row.started_at.toISOString(),
    endTime: row.ended_at.toISOString(),
    sequence: row.sequence,
    error: row.error,
    model: row.model,
    provider: row.provider,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: toNumberOrNull(row.cost_usd),
    costSource: toCostSource(row.cost_source, row.cost_usd),
    costNote: toCostNote(row.cost_note),
    attributes: row.attributes,
  };

  // Absent means not recorded; a recorded null is kept as null.
  if (row.has_input) {
    span.input = row.input;
  }
  if (row.has_output) {
    span.output = row.output;
  }

  return span;
}

function toSpanOutline(row: SpanOutlineRow): StoredSpanOutline {
  return {
    traceId: row.trace_id,
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    startTime: row.started_at.toISOString(),
    endTime: row.ended_at.toISOString(),
    sequence: row.sequence,
    error: row.error,
    model: row.model,
    provider: row.provider,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: toNumberOrNull(row.cost_usd),
    costSource: toCostSource(row.cost_source, row.cost_usd),
    costNote: toCostNote(row.cost_note),
    hasInput: row.has_input,
    hasOutput: row.has_output,
    payloadBytes: Number(row.payload_bytes),
    replayMode: row.replay_mode,
    signalFacts: {
      inputKey: row.input_hash,
      malformedArguments: hasMalformedArguments(row.kind, row.tool_input_text, row.llm_output_with_arguments ?? undefined),
      turnLimitReported: isTurnLimitSubtype(row.result_subtype ?? undefined),
    },
    replayAttributes: row.replay_attributes,
  };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Takes a Pool rather than importing the app's shared one, so integration
 * tests can point it at their own database.
 */
export function createTracingRepository(pool: Pool): TracingRepository {
  return {
    /**
     * Stores a validated batch in ONE transaction on a dedicated client
     * (pool.query could run each statement on a different connection, so
     * it cannot hold a transaction open): either every new span and every
     * touched trace summary is written, or nothing is.
     */
    async ingestSpans(projectId, spans) {
      const traceIds: TraceId[] = [...new Set(spans.map((span) => span.traceId))];
      const client = await pool.connect();
      let brokenConnection: Error | undefined;

      try {
        await client.query("BEGIN");
        await client.query(TRANSACTION_SETTINGS);
        await lockTraces(client, projectId, traceIds);
        const inserted = await client.query<{ trace_id: TraceId }>(INSERT_SPANS_SQL, [
          projectId,
          JSON.stringify(spans),
        ]);

        // Only traces that gained spans need a new summary; a pure retry
        // leaves summaries, including updated_at, untouched.
        const changedTraceIds = [...new Set(inserted.rows.map((row) => row.trace_id))];
        if (changedTraceIds.length > 0) {
          await client.query(UPSERT_TRACE_SUMMARIES_SQL, [projectId, changedTraceIds]);
          await client.query(COUNT_STORED_SQL, [projectId, changedTraceIds]);
        }
        await client.query("COMMIT");

        const accepted = inserted.rows.length;
        return { accepted, duplicates: spans.length - accepted };
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          // The connection is in an unknown state; release(error) below
          // destroys it instead of returning it to the pool.
          brokenConnection = toError(rollbackError);
        }
        throw error;
      } finally {
        client.release(brokenConnection);
      }
    },

    async listTraces(projectId, query) {
      const { text, values } = buildListTracesQuery(projectId, query);
      const result = await pool.query<TraceRow>(text, values);
      return result.rows.map(toTraceSummary);
    },

    getTrace(projectId, traceId) {
      return readTrace(pool, projectId, traceId, GET_SPANS_SQL, toStoredSpan);
    },

    getTraceOutline(projectId, traceId) {
      return readTrace(pool, projectId, traceId, GET_SPAN_OUTLINES_SQL, toSpanOutline);
    },

    async getSpan(projectId, traceId, spanId) {
      const result = await pool.query<SpanRow>(GET_SPAN_SQL, [projectId, traceId, spanId]);
      const row = result.rows[0];
      return row === undefined ? null : toStoredSpan(row);
    },

    async getDiffSources(projectId, baseTraceId, headTraceId) {
      return inSnapshot(pool, async (client) => {
        const read = (traceId: TraceId): Promise<DiffSource | null> =>
          readTraceIn(client, projectId, traceId, GET_DIFF_SPANS_SQL, toDiffSpan);
        const base = await read(baseTraceId);
        const head = base === null ? null : await read(headTraceId);
        return { base, head };
      });
    },
  };
}

/**
 * Runs `work` in one REPEATABLE READ, read-only transaction on a client of
 * its own, so everything it reads comes from one snapshot.
 */
async function inSnapshot<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let brokenConnection: Error | undefined;

  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query(TRANSACTION_SETTINGS);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // The connection is in an unknown state; release(error) below
      // destroys it instead of returning it to the pool.
      brokenConnection = toError(rollbackError);
    }
    throw error;
  } finally {
    client.release(brokenConnection);
  }
}

/**
 * Reads a trace's summary and its spans in one REPEATABLE READ snapshot, so
 * an ingest landing in between cannot make them disagree (say, a
 * spanCount of 3 next to 4 spans).
 */
async function readTrace<Row extends object, Span>(
  pool: Pool,
  projectId: ProjectId,
  traceId: TraceId,
  spansSql: string,
  toSpan: (row: Row) => Span,
): Promise<{ trace: TraceSummary; spans: Span[] } | null> {
  return inSnapshot(pool, (client) => readTraceIn(client, projectId, traceId, spansSql, toSpan));
}

/** A trace's summary and spans, read with `client`; null if the project has no such trace. */
async function readTraceIn<Row extends object, Span>(
  client: Pick<PoolClient, "query">,
  projectId: ProjectId,
  traceId: TraceId,
  spansSql: string,
  toSpan: (row: Row) => Span,
): Promise<{ trace: TraceSummary; spans: Span[] } | null> {
  const traceResult = await client.query<TraceRow>(GET_TRACE_SQL, [projectId, traceId]);
  const traceRow = traceResult.rows[0];
  if (traceRow === undefined) {
    return null;
  }
  const spanResult = await client.query<Row>(spansSql, [projectId, traceId]);
  return { trace: toTraceSummary(traceRow), spans: spanResult.rows.map(toSpan) };
}
