import type { Pool } from "pg";

import { listScores } from "../scores/scores.service";
import { SPAN_BYTES } from "../usage/usage.repo";
import { MAX_SPANS_PER_BATCH } from "./span-validation";
import { SPAN_COLUMNS, toStoredSpan, type SpanRow } from "./tracing.repo";
import type { ProjectId, SpanId, TraceId } from "./types";

/** How many runs are listed at a time. */
const RUNS_AT_A_TIME = 100;

/**
 * About how much one line holds, unless a single span is larger: enough that
 * few runs take more than a line, and well below what POST /v1/spans takes.
 */
const LINE_BYTES = 1_000_000;

/** Oldest first. The time is text, since a Date has no microseconds. */
const LIST_RUNS_SQL = `
  SELECT trace_id, started_at::text AS started_at, good IS NOT NULL AS scored FROM traces
  WHERE project_id = $1::uuid AND (started_at, trace_id) > ($2::timestamptz, $3)
  ORDER BY started_at, trace_id
  LIMIT ${RUNS_AT_A_TIME}`;

const SPAN_ORDER = "ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id";

const LIST_SPANS_SQL = `
  SELECT s.span_id, ${SPAN_BYTES}::float8 AS bytes FROM spans AS s
  WHERE s.project_id = $1::uuid AND s.trace_id = $2
  ${SPAN_ORDER}`;

const GET_THESE_SPANS_SQL = `
  SELECT ${SPAN_COLUMNS} FROM spans AS s
  WHERE s.project_id = $1::uuid AND s.trace_id = $2 AND s.span_id = ANY ($3::text[])
  ${SPAN_ORDER}`;

/**
 * Every run of the projects, one line of JSON at a time. A line is a body
 * for POST /v1/spans, with the project's name beside it, so that another
 * server can record the runs again. A long run takes several lines, and its
 * scores are in the last.
 *
 * What a server works out itself is left out: a cost it estimated, for one,
 * would come back as one the program reported.
 *
 * Read in short queries, not one transaction: it goes on for as long as the
 * other side takes. A run that comes in meanwhile is in it, and one that is
 * deleted meanwhile may not be.
 */
export async function* runsFile(pool: Pool, projects: ReadonlyArray<{ id: ProjectId; name: string }>): AsyncGenerator<string> {
  for (const { id, name } of projects) {
    for await (const { trace_id: traceId, scored } of runsOf(pool, id)) {
      const { rows } = await pool.query<{ span_id: SpanId; bytes: number }>(LIST_SPANS_SQL, [id, traceId]);
      const lines = [...inLines(rows)];
      for (const [index, spanIds] of lines.entries()) {
        const found = await pool.query<SpanRow>(GET_THESE_SPANS_SQL, [id, traceId, spanIds]);
        if (found.rows.length > 0) {
          const scores = scored && index === lines.length - 1 ? { scores: await listScores(pool, id, traceId) } : {};
          yield `${JSON.stringify({ project: name, spans: found.rows.map(toSentSpan), ...scores })}\n`;
        }
      }
    }
  }
}

interface Run {
  trace_id: TraceId;
  started_at: string;
  scored: boolean;
}

async function* runsOf(pool: Pool, projectId: ProjectId): AsyncGenerator<Run> {
  let after: { started_at: string; trace_id: string } | undefined = { started_at: "-infinity", trace_id: "" };
  while (after !== undefined) {
    const { rows }: { rows: Run[] } = await pool.query(LIST_RUNS_SQL, [projectId, after.started_at, after.trace_id]);
    yield* rows;
    after = rows.length < RUNS_AT_A_TIME ? undefined : rows.at(-1);
  }
}

function* inLines(spans: ReadonlyArray<{ span_id: SpanId; bytes: number }>): Generator<SpanId[]> {
  let line: SpanId[] = [];
  let size = 0;
  for (const { span_id, bytes } of spans) {
    if (line.length === MAX_SPANS_PER_BATCH || (line.length > 0 && size + bytes > LINE_BYTES)) {
      yield line;
      line = [];
      size = 0;
    }
    line.push(span_id);
    size += bytes;
  }
  if (line.length > 0) {
    yield line;
  }
}

function toSentSpan(row: SpanRow) {
  const { costSource, costNote: _, ...span } = toStoredSpan(row);
  return { ...span, costUsd: costSource === "estimated" ? null : span.costUsd };
}
