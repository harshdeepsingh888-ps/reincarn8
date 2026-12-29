import type { Pool } from "pg";

import { encodeCursor } from "./cursor";
import { buildFoundTracesQuery, escapeLikePattern, toTraceSummary, traceConditions, type TraceRow } from "./tracing.repo";
import type { MatchedPart, ProjectId, SpanId, SpanKind, TraceCursor, TraceId, TraceListQuery, TraceMatch, TracePage } from "./types";

/**
 * How long one request looks, about: a text can be anywhere, and no index
 * knows where, so a search reads the steps of one run after the other.
 */
const SEARCH_MS = 1500;

/** Searches at the same time, on the whole server: they are the slowest reads, and must leave connections for the rest. */
const SEARCHES_AT_ONCE = 3;

/** How many steps are read in one query: few first, then more while that is quick. */
const FEWEST_STEPS = 250;
const MOST_STEPS = 32_000;
const QUICK_MS = 150;
const SLOW_MS = 600;

/** Of a step, what is searched, in the order in which a match is reported. JSON is searched as its text. */
const PARTS: ReadonlyArray<[MatchedPart, string]> = [
  ["name", "s.name"],
  ["input", "s.input::text"],
  ["output", "s.output::text"],
  ["error", "s.error::text"],
  ["model", "s.model"],
  ["attributes", "s.attributes::text"],
];

/** How much text around a match is shown, in characters. */
const BEFORE = 40;
const SHOWN = 180;

interface LookedAt {
  trace_id: TraceId;
  started_at: Date;
  span_ids: SpanId[] | null;
}

/**
 * The next runs, newest first, with the step each has the text in. The one
 * that ended first is where the text came up: later calls carry it along in
 * their messages, and so does the run's own output. More than one step where
 * they ended in the same millisecond, as an error that goes up through the
 * steps leaves them: MATCHES_SQL chooses.
 */
function lookSql(conditions: readonly string[], steps: string, patterns: string): string {
  return `
  WITH next AS MATERIALIZED (
    SELECT * FROM (
      SELECT t.trace_id, t.started_at,
        sum(t.span_count) OVER (ORDER BY t.started_at DESC, t.trace_id DESC) - t.span_count AS steps_before
      FROM (
        SELECT t.trace_id, t.started_at, t.span_count FROM traces AS t
        WHERE ${conditions.join(" AND ")}
        ORDER BY t.started_at DESC, t.trace_id DESC
        LIMIT ${steps}
      ) AS t
    ) AS t
    WHERE t.steps_before < ${steps}
  )
  SELECT next.trace_id, next.started_at, found.span_ids
  FROM next
  LEFT JOIN LATERAL (
    SELECT array_agg(s.span_id ORDER BY s.started_at, s.sequence NULLS LAST, s.span_id) AS span_ids
    FROM (
      SELECT s.span_id, s.started_at, s.sequence, rank() OVER (ORDER BY s.ended_at) AS place
      FROM spans AS s
      WHERE s.project_id = $1::uuid AND s.trace_id = next.trace_id
        AND (${PARTS.map(([, text]) => `${text} ILIKE ANY (${patterns})`).join(" OR ")})
    ) AS s
    WHERE s.place = 1
  ) AS found ON true
  ORDER BY next.started_at DESC, next.trace_id DESC`;
}

/**
 * What the found steps say around the match. Of the steps of one run, the
 * first with none of the others inside it: that one ended first.
 */
const MATCHES_SQL = `
  WITH RECURSIVE found AS MATERIALIZED (
    SELECT * FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS f (trace_id, span_id, place)
  ),
  around (trace_id, span_id) AS (
    SELECT s.trace_id, s.parent_span_id FROM found AS f
    JOIN spans AS s ON s.project_id = $1::uuid AND s.trace_id = f.trace_id AND s.span_id = f.span_id
    UNION
    SELECT s.trace_id, s.parent_span_id FROM around AS a
    JOIN spans AS s ON s.project_id = $1::uuid AND s.trace_id = a.trace_id AND s.span_id = a.span_id
  ),
  first AS (
    SELECT DISTINCT ON (f.trace_id) f.trace_id, f.span_id FROM found AS f
    LEFT JOIN around AS a ON a.trace_id = f.trace_id AND a.span_id = f.span_id
    ORDER BY f.trace_id, a.span_id IS NOT NULL, f.place
  )
  SELECT s.trace_id, s.span_id, s.name, s.kind, part.name AS part, part.at > ${BEFORE + 1} AS cut_before,
    substr(part.text, greatest(part.at - ${BEFORE}, 1), ${SHOWN}) AS text,
    length(part.text) >= greatest(part.at - ${BEFORE}, 1) + ${SHOWN} AS cut_after
  FROM first AS f
  JOIN spans AS s ON s.project_id = $1::uuid AND s.trace_id = f.trace_id AND s.span_id = f.span_id
  CROSS JOIN LATERAL (
    SELECT p.name, p.text, greatest((SELECT min(nullif(strpos(lower(p.text), lower(needle)), 0)) FROM unnest($5::text[]) AS needle), 1) AS at
    FROM (VALUES ${PARTS.map(([name, text], place) => `(${place}, '${name}', ${text})`).join(", ")}) AS p (place, name, text)
    WHERE p.text ILIKE ANY ($4::text[])
    ORDER BY p.place
    LIMIT 1
  ) AS part`;

interface MatchRow {
  trace_id: TraceId;
  span_id: SpanId;
  name: string;
  kind: SpanKind;
  part: MatchedPart;
  text: string;
  cut_before: boolean;
  cut_after: boolean;
}

/**
 * The text as typed, and as it is in JSON, where a quote or a line break is
 * written with a backslash.
 */
export function needlesOf(text: string): string[] {
  return [...new Set([text, JSON.stringify(text).slice(1, -1)])];
}

/** At a cut, the rest of a word that is left out: of a longer one, such as an id, there is no end in sight. */
const CUT_WORD = { before: /^\S{0,20}\s+(?=\S)/, after: /(?<=\S)\s+\S{0,20}$/ };

/** A piece of JSON's text for a person: without its backslashes, in one line, and in whole words where it is cut. */
export function readable(text: string, cut: { before?: boolean; after?: boolean } = {}): string {
  const line = text
    .replace(/\\+[nrt]/g, " ")
    .replace(/\\+(["/])/g, "$1")
    .replace(/\\+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const start = cut.before === true ? line.replace(CUT_WORD.before, "") : line;
  const whole = cut.after === true ? start.replace(CUT_WORD.after, "") : start;
  return `${cut.before === true ? "…" : ""}${whole}${cut.after === true ? "…" : ""}`;
}

function toMatch({ span_id, name, kind, part, text, cut_before, cut_after }: MatchRow): TraceMatch {
  return { spanId: span_id, name, kind, in: part, text: readable(text, { before: cut_before, after: cut_after }) };
}

/** Lets `most` in at a time; the others wait in line. */
class Line {
  private inside = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly most: number) {}

  async in<T>(work: () => Promise<T>): Promise<T> {
    if (this.inside >= this.most) {
      await new Promise<void>((next) => this.waiting.push(next));
    } else {
      this.inside += 1;
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) {
        this.inside -= 1;
      } else {
        next();
      }
    }
  }
}

export interface RunSearch {
  /**
   * The runs that have `query.filter.contains` in one of their steps, newest
   * first. Stops when the page is full, when there are no more runs, when it
   * has looked long enough, and when `signal` says that nobody waits for the
   * answer any more.
   */
  (projectId: ProjectId, query: TraceListQuery, signal?: AbortSignal): Promise<TracePage>;
}

export function createRunSearch(pool: Pick<Pool, "query">, { now = () => performance.now(), searchMs = SEARCH_MS } = {}): RunSearch {
  const line = new Line(SEARCHES_AT_ONCE);

  async function lookBack(projectId: ProjectId, query: TraceListQuery, patterns: string[], signal: AbortSignal | undefined) {
    const { limit, filter } = query;
    const found: Array<{ traceId: TraceId; spanIds: SpanId[] }> = [];
    let after = query.after;
    let steps = FEWEST_STEPS;
    const start = now();
    for (;;) {
      const before = now();
      const { conditions, values, parameter } = traceConditions(projectId, filter, after);
      const text = lookSql(conditions, `${parameter(steps)}::int`, `${parameter(patterns)}::text[]`);
      const { rows } = await pool.query<LookedAt>(text, values);
      for (const { trace_id, started_at, span_ids } of rows) {
        if (found.length === limit) {
          return { found, stoppedAt: after };
        }
        after = { startTime: started_at.toISOString(), traceId: trace_id };
        if (span_ids !== null) {
          found.push({ traceId: trace_id, spanIds: span_ids });
        }
      }
      if (rows.length === 0) {
        return { found, stoppedAt: null };
      }
      const took = now() - before;
      if (found.length === limit || now() - start + took > searchMs || signal?.aborted === true) {
        return { found, stoppedAt: after };
      }
      steps = took < QUICK_MS ? Math.min(steps * 2, MOST_STEPS) : took > SLOW_MS ? Math.max(Math.floor(steps / 2), FEWEST_STEPS) : steps;
    }
  }

  async function search(projectId: ProjectId, query: TraceListQuery, signal?: AbortSignal): Promise<TracePage> {
    const needles = needlesOf(query.filter.contains ?? "");
    const patterns = needles.map((needle) => `%${escapeLikePattern(needle)}%`);
    const { found, stoppedAt } = await lookBack(projectId, query, patterns, signal);
    const steps = found.flatMap(({ traceId, spanIds }) => spanIds.map((spanId) => ({ traceId, spanId })));
    const [traces, matches] = await Promise.all([
      pool.query<TraceRow>(...buildFoundTracesQuery(projectId, found.map(({ traceId }) => traceId))),
      pool.query<MatchRow>(MATCHES_SQL, [projectId, steps.map(({ traceId }) => traceId), steps.map(({ spanId }) => spanId), patterns, needles]),
    ]);
    const matchOf = new Map(matches.rows.map((row) => [row.trace_id, toMatch(row)]));
    return {
      traces: traces.rows.map(toTraceSummary).flatMap((trace) => {
        const match = matchOf.get(trace.traceId);
        // Deleted since it was found.
        return match === undefined ? [] : [{ ...trace, match }];
      }),
      nextCursor: stoppedAt === null ? null : encodeCursor(stoppedAt, query.filter),
      searchedBackTo: stoppedAt === null || found.length === query.limit ? null : stoppedAt.startTime,
    };
  }

  return (projectId, query, signal) =>
    line.in(() => (signal?.aborted === true ? Promise.resolve({ traces: [], nextCursor: null }) : search(projectId, query, signal)));
}
