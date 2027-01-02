import type { Pool, PoolClient } from "pg";

import { ConflictError } from "../../shared/errors";
import { inTransaction, type User } from "../accounts/accounts.repo";
import { ADD_BYTES_SQL, SCORE_BYTES } from "../usage/usage.repo";
import { TraceNotFoundError, type ProjectId, type TraceId } from "../tracing/types";
import { REVIEW, type NewScore } from "./score-validation";

export interface Score extends NewScore {
  /** The name of the person who gave it; null for a program's, and once that person's account is deleted. */
  by: string | null;
  at: Date;
}

/** The most scores one run has: they are shown together, and read with it. */
export const MAX_SCORES = 20;

/**
 * How good a run was, as people and programs say it. A run is good or bad by
 * its review, if it has one; else one bad score makes it bad.
 */
export interface ScoresService {
  /** The run's scores: its review first, then by name. */
  of(projectId: ProjectId, traceId: TraceId): Promise<Score[]>;
  /** Gives the run a score, or changes the one it has of that name, and answers them all. */
  set(projectId: ProjectId, traceId: TraceId, score: NewScore, by: User | null): Promise<Score[]>;
  /** Takes one back, if the run has it, and answers the rest. */
  remove(projectId: ProjectId, traceId: TraceId, name: string): Promise<Score[]>;
}

const LIST_SQL = `
  SELECT s.name, s.good, s.value, s.note, u.name AS by, s.scored_at AS at
  FROM scores AS s LEFT JOIN users AS u ON u.id = s.scored_by
  WHERE s.project_id = $1 AND s.trace_id = $2
  ORDER BY s.name <> '${REVIEW}', s.name`;

const SUM_UP_SQL = `
  UPDATE traces SET good = (
    SELECT COALESCE(bool_and(good) FILTER (WHERE name = '${REVIEW}'), bool_and(good)) FROM scores WHERE project_id = $1 AND trace_id = $2
  )
  WHERE project_id = $1 AND trace_id = $2`;

/** How many scores the run has beside its review, and the bytes that all of them take. */
const SIZE_SQL = `
  SELECT count(*) FILTER (WHERE c.name <> '${REVIEW}')::int AS count, COALESCE(sum(${SCORE_BYTES}), 0)::int AS bytes
  FROM scores AS c WHERE c.project_id = $1 AND c.trace_id = $2`;

/** The run's scores: its review first, then by name. None for a run there is not, too. */
export async function listScores(client: Pick<Pool, "query">, projectId: ProjectId, traceId: TraceId): Promise<Score[]> {
  return (await client.query<Score>(LIST_SQL, [projectId, traceId])).rows;
}

/** `changed` hears of each project whose scores did. */
export function createScoresService(pool: Pool, changed: (projectId: ProjectId) => void = () => {}): ScoresService {
  /** Changes the run's scores, one at a time for each run, so that what they come to is right. */
  async function change(projectId: ProjectId, traceId: TraceId, work: (client: PoolClient) => Promise<unknown>): Promise<Score[]> {
    const scores = await inTransaction(pool, async (client) => {
      const run = await client.query("SELECT 1 FROM traces WHERE project_id = $1 AND trace_id = $2 FOR NO KEY UPDATE", [projectId, traceId]);
      if (run.rowCount === 0) {
        throw new TraceNotFoundError(traceId);
      }
      const size = async () => (await client.query<{ count: number; bytes: number }>(SIZE_SQL, [projectId, traceId])).rows[0];
      const before = await size();
      await work(client);
      const after = await size();
      // The review always has room: a program's scores never keep a person from saying what they think.
      if (after.count > MAX_SCORES) {
        throw new ConflictError("TOO_MANY_SCORES", `A run has at most ${MAX_SCORES} scores. Use the same names for every run: what differs goes in the note.`);
      }
      await client.query(SUM_UP_SQL, [projectId, traceId]);
      if (after.bytes !== before.bytes) {
        await client.query(ADD_BYTES_SQL, [projectId, after.bytes - before.bytes]);
      }
      return listScores(client, projectId, traceId);
    });
    changed(projectId);
    return scores;
  }

  return {
    async of(projectId, traceId) {
      const scores = await listScores(pool, projectId, traceId);
      if (scores.length === 0 && (await pool.query("SELECT 1 FROM traces WHERE project_id = $1 AND trace_id = $2", [projectId, traceId])).rowCount === 0) {
        throw new TraceNotFoundError(traceId);
      }
      return scores;
    },

    set: (projectId, traceId, { name, good, value, note }, by) =>
      change(projectId, traceId, (client) =>
        client.query(
          `INSERT INTO scores (project_id, trace_id, name, good, value, note, scored_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (project_id, trace_id, name) DO UPDATE
           SET good = EXCLUDED.good, value = EXCLUDED.value, note = EXCLUDED.note, scored_by = EXCLUDED.scored_by, scored_at = now()`,
          [projectId, traceId, name, good, value, note, by?.id ?? null],
        ),
      ),

    remove: (projectId, traceId, name) =>
      change(projectId, traceId, (client) =>
        client.query("DELETE FROM scores WHERE project_id = $1 AND trace_id = $2 AND name = $3", [projectId, traceId, name]),
      ),
  };
}
