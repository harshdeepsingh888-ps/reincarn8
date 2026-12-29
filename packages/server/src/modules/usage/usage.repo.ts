import type { Pool } from "pg";

import type { ProjectId } from "../tracing/types";

/**
 * What a span `s` takes: what it holds, as text, and about what its row and
 * index entries take besides (measured: 435 bytes with their labels). The
 * same when it is stored and when it is deleted, unlike its size on disk,
 * and the same as in migration 017.
 */
export const SPAN_BYTES = "(s.payload_bytes + COALESCE(octet_length(s.error::text), 0) + 400)";

/** The month's first day, in UTC. */
const THIS_MONTH = "date_trunc('month', now() AT TIME ZONE 'UTC')::date";

/** Its row is locked until the transaction ends, so it comes last there. */
const ADD_TO_MONTH = `
  ON CONFLICT (project_id, month) DO UPDATE SET
    runs = project_usage.runs + EXCLUDED.runs,
    steps = project_usage.steps + EXCLUDED.steps,
    bytes = project_usage.bytes + EXCLUDED.bytes`;

/**
 * Counts the spans this transaction stored in the traces $2 of project $1:
 * those received at its now(), the default of received_at. A run is new when
 * all of its spans are. It reads the same rows of `spans`, by the same key,
 * as the summaries just before it.
 */
export const COUNT_STORED_SQL = `
  INSERT INTO project_usage (project_id, month, runs, steps, bytes)
  SELECT $1::uuid, ${THIS_MONTH}, count(*) FILTER (WHERE run.is_new), sum(run.steps), sum(run.bytes)
  FROM (
    SELECT bool_and(s.received_at = now()) AS is_new,
      count(*) FILTER (WHERE s.received_at = now()) AS steps,
      COALESCE(sum(${SPAN_BYTES}) FILTER (WHERE s.received_at = now()), 0) AS bytes
    FROM spans AS s
    WHERE s.project_id = $1::uuid AND s.trace_id = ANY ($2::text[])
    GROUP BY s.trace_id
  ) AS run
  ${ADD_TO_MONTH}`;

/** Deletes every span of the traces $2 of project $1, and answers how many. What was recorded stays counted; what is kept does not. */
export const DELETE_SPANS_SQL = `
  WITH gone AS (
    DELETE FROM spans AS s WHERE s.project_id = $1::uuid AND s.trace_id = ANY ($2::text[]) RETURNING ${SPAN_BYTES} AS bytes
  ), freed AS (
    INSERT INTO project_usage (project_id, month, runs, steps, bytes)
    SELECT $1::uuid, ${THIS_MONTH}, 0, 0, -sum(bytes) FROM gone HAVING count(*) > 0
    ${ADD_TO_MONTH}
  )
  SELECT count(*)::int AS spans FROM gone`;

/** What a workspace has recorded this month, and keeps. */
export interface Usage {
  steps: number;
  bytes: number;
}

export interface ProjectUsage extends Usage {
  id: ProjectId;
  name: string;
  /** Begun this month. */
  runs: number;
}

export interface UsageRepository {
  /** Of the workspace a project is in. */
  ofWorkspaceWith(projectId: ProjectId): Promise<Usage>;
  /** Those with the most steps this month first. */
  byProject(workspaceId: string): Promise<ProjectUsage[]>;
  /** The bytes that every workspace keeps, together. */
  bytesOfAll(): Promise<number>;
}

export function createUsageRepository(pool: Pool): UsageRepository {
  return {
    async ofWorkspaceWith(projectId) {
      const { rows } = await pool.query<{ steps: string; bytes: string }>(
        `SELECT COALESCE(sum(u.steps) FILTER (WHERE u.month = ${THIS_MONTH}), 0) AS steps, COALESCE(sum(u.bytes), 0) AS bytes
         FROM projects AS p JOIN project_usage AS u ON u.project_id = p.id
         WHERE p.workspace_id = (SELECT workspace_id FROM projects WHERE id = $1)`,
        [projectId],
      );
      return { steps: Number(rows[0].steps), bytes: Number(rows[0].bytes) };
    },

    async bytesOfAll() {
      const { rows } = await pool.query<{ bytes: string }>("SELECT COALESCE(sum(bytes), 0) AS bytes FROM project_usage");
      return Number(rows[0].bytes);
    },

    async byProject(workspaceId) {
      const { rows } = await pool.query<{ id: ProjectId; name: string; runs: string; steps: string; bytes: string }>(
        `SELECT p.id, p.name,
           COALESCE(sum(u.runs) FILTER (WHERE u.month = ${THIS_MONTH}), 0) AS runs,
           COALESCE(sum(u.steps) FILTER (WHERE u.month = ${THIS_MONTH}), 0) AS steps,
           COALESCE(sum(u.bytes), 0) AS bytes
         FROM projects AS p LEFT JOIN project_usage AS u ON u.project_id = p.id
         WHERE p.workspace_id = $1
         GROUP BY p.id, p.name
         ORDER BY steps DESC, p.name, p.id`,
        [workspaceId],
      );
      return rows.map(({ id, name, runs, steps, bytes }) => ({ id, name, runs: Number(runs), steps: Number(steps), bytes: Number(bytes) }));
    },
  };
}
