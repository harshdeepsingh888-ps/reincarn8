import type { Pool } from "pg";

import { ValidationError } from "../../shared/errors";
import type { ProjectId } from "./types";

/** How a project's runs went over a while: how many, how many failed, what they cost and how long they took. */

export type TrendsBy = "hour" | "day";

export interface TrendsQuery {
  /** Runs that started at this time or later, and before `to`, as Date#toISOString gives them. */
  from: string;
  to: string;
  by: TrendsBy;
  /** Whose hours and days, such as Asia/Kolkata. */
  timeZone: string;
  /** Only runs with this name. Null: every run. */
  name: string | null;
}

export interface RunNumbers {
  runs: number;
  failed: number;
  /** Good and bad by their scores. The rest of the runs have none. */
  good: number;
  bad: number;
  /** Null when no run has a cost. */
  costUsd: number | null;
  /** Runs with token counts and no cost, which costUsd leaves out. */
  runsWithoutCost: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Half the runs took this long or less; null without runs. */
  medianMs: number | null;
  /** 95 of 100 runs took this long or less; null without runs. */
  p95Ms: number | null;
}

export interface Trends extends TrendsQuery {
  total: RunNumbers;
  /** Of the same length of time, right before `from`. */
  before: RunNumbers;
  /** Those hours or days that have a run, oldest first. */
  buckets: Array<RunNumbers & { start: string }>;
  /** By the runs' names, the most runs first, at most 20; whatever `name` is. */
  names: Array<RunNumbers & { name: string | null }>;
  /** How many names there are. */
  nameCount: number;
  /** Replays in that time, which none of the numbers count. */
  replays: number;
}

const MOST_NAMES = 20;
const DAY_MS = 86_400_000;
/** The longest time to ask for: more hours or days than this are too many to draw. */
const MOST_DAYS: Record<TrendsBy, number> = { hour: 8, day: 400 };

/** Replays are left out: they are tries at a fix, with most of their steps from the recording. */
const RUNS = `
  FROM traces
  WHERE project_id = $1::uuid AND started_at >= $2::timestamptz AND started_at < $3::timestamptz AND source_trace_id IS NULL`;

const NUMBERS = `
  count(*)::int AS runs,
  count(*) FILTER (WHERE status = 'error')::int AS failed,
  count(*) FILTER (WHERE good)::int AS good,
  count(*) FILTER (WHERE NOT good)::int AS bad,
  sum(cost_usd)::float8 AS cost_usd,
  count(*) FILTER (WHERE cost_usd IS NULL AND (input_tokens > 0 OR output_tokens > 0))::int AS without_cost,
  sum(input_tokens)::float8 AS input_tokens,
  sum(output_tokens)::float8 AS output_tokens,
  percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY extract(epoch FROM ended_at - started_at)::float8 * 1000) AS ms`;

interface NumbersRow {
  runs: number;
  failed: number;
  good: number;
  bad: number;
  cost_usd: number | null;
  without_cost: number;
  input_tokens: number | null;
  output_tokens: number | null;
  ms: [number, number] | null;
}

const toNumbers = (row: NumbersRow): RunNumbers => ({
  runs: row.runs,
  failed: row.failed,
  good: row.good,
  bad: row.bad,
  costUsd: row.cost_usd,
  runsWithoutCost: row.without_cost,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  medianMs: row.ms === null ? null : Math.round(row.ms[0]),
  p95Ms: row.ms === null ? null : Math.round(row.ms[1]),
});

const once = (value: unknown, name: string): string | null => {
  if (value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${name} must be given at most once`);
  }
  return value;
};

/** `from` and `to` are already read; `to` is now when it is not given. */
export function readTrendsQuery(query: Record<string, unknown>, from: string | null, to: string | null, now = new Date()): TrendsQuery {
  if (from === null) {
    throw new ValidationError("from is required: the time the first runs to count started, such as 2026-01-01T00:00:00Z");
  }
  const by = once(query.by, "by") ?? "day";
  if (by !== "hour" && by !== "day") {
    throw new ValidationError('by must be "hour" or "day"');
  }
  const end = to ?? now.toISOString();
  const length = Date.parse(end) - Date.parse(from);
  if (length <= 0) {
    throw new ValidationError("from must be before to");
  }
  if (length > MOST_DAYS[by] * DAY_MS) {
    throw new ValidationError(`by ${by}, from and to must be at most ${MOST_DAYS[by]} days apart`);
  }
  const timeZone = once(query.timeZone, "timeZone") ?? "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new ValidationError("timeZone must be the name of a time zone, such as Asia/Kolkata");
  }
  const name = once(query.name, "name");
  if (name?.includes("\u0000")) {
    throw new ValidationError("name must not contain a NUL character");
  }
  return { from, to: end, by, timeZone, name };
}

/** A zone that only Node.js knows. */
const isUnknownZone = (error: unknown) => error instanceof Error && "code" in error && error.code === "22023" && /time zone/.test(error.message);

export function createTrends(pool: Pick<Pool, "query">): (projectId: ProjectId, query: TrendsQuery) => Promise<Trends> {
  return async (projectId, query) => {
    const { from, to, by, timeZone, name } = query;
    const start = Date.parse(from);
    const earlier = new Date(Math.max(0, start - (Date.parse(to) - start))).toISOString();
    const named = (place: string) => (name === null ? "" : ` AND name = ${place}`);
    const nameValue = name === null ? [] : [name];
    // One after the other: a page of charts must not take half the server's connections.
    const inBuckets = await pool
      .query<NumbersRow & { start: Date | null; is_total: boolean }>(
        `SELECT start, grouping(start) = 1 AS is_total, ${NUMBERS}
        FROM (SELECT *, date_trunc($4, started_at, $5) AS start ${RUNS}${named("$6")}) AS runs
        GROUP BY GROUPING SETS ((start), ())
        ORDER BY start`,
        [projectId, from, to, by, timeZone, ...nameValue],
      )
      .catch((error: unknown) => {
        throw isUnknownZone(error) ? new ValidationError(`The server's database does not know the time zone ${timeZone}`) : error;
      });
    const before = await pool.query<NumbersRow>(`SELECT ${NUMBERS} ${RUNS}${named("$4")}`, [projectId, earlier, from, ...nameValue]);
    const names = await pool.query<NumbersRow & { name: string | null; names: number }>(
      `SELECT name, count(*) OVER ()::int AS names, ${NUMBERS} ${RUNS}
      GROUP BY name
      ORDER BY count(*) DESC, name NULLS LAST
      LIMIT ${MOST_NAMES}`,
      [projectId, from, to],
    );
    const replays = await pool.query<{ replays: number }>(
      `SELECT count(*)::int AS replays FROM traces
      WHERE project_id = $1::uuid AND started_at >= $2::timestamptz AND started_at < $3::timestamptz AND source_trace_id IS NOT NULL${named("$4")}`,
      [projectId, from, to, ...nameValue],
    );
    return {
      ...query,
      total: toNumbers(inBuckets.rows.find((row) => row.is_total)!),
      before: toNumbers(before.rows[0]!),
      buckets: inBuckets.rows.flatMap((row) => (row.start === null ? [] : [{ start: row.start.toISOString(), ...toNumbers(row) }])),
      names: names.rows.map((row) => ({ name: row.name, ...toNumbers(row) })),
      nameCount: names.rows[0]?.names ?? 0,
      replays: replays.rows[0]?.replays ?? 0,
    };
  };
}
