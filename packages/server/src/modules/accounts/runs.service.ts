import type { Pool } from "pg";

import { ForbiddenError, NotFoundError, RateLimitedError } from "../../shared/errors";
import { pruneTraces, retentionCutoff } from "../retention/retention";
import { runsFile } from "../tracing/runs-file";
import { lockTraces } from "../tracing/tracing.repo";
import type { ProjectId, TraceId } from "../tracing/types";
import { DELETE_SPANS_SQL } from "../usage/usage.repo";
import { inTransaction, type Role, type User } from "./accounts.repo";

/** About how long one call goes on deleting. */
const CALL_MS = 10_000;

/** After every run there can be: no span starts later (span-validation.ts). */
const AFTER_ALL = new Date("9999-12-31T23:59:59.999Z");

/**
 * What a person does with runs in Settings. The owner of a workspace deletes
 * its runs, for good; to someone who is not in it, neither the project nor
 * the run exists. A span that comes later for a deleted run starts it again.
 */
export interface RunsService {
  /**
   * Hands `send` every run of the workspace, which `user` is in, as the lines
   * of runsFile. One at a time for each person: it reads all there is.
   */
  download(user: User, workspaceId: string, send: (name: string, lines: AsyncIterable<string>) => Promise<void>): Promise<void>;
  delete(user: User, projectId: ProjectId, traceId: TraceId): Promise<void>;
  /**
   * The runs of a project that started more than `days` ago; every run, with
   * 0. Answers how many it deleted, and whether there are more: one call
   * takes no longer than a proxy waits for an answer.
   */
  deleteOlderThan(user: User, projectId: ProjectId, days: number): Promise<{ runs: number; more: boolean }>;
}

export function createRunsService(pool: Pool): RunsService {
  /** Whose download is on its way. */
  const downloading = new Set<User["id"]>();

  async function requireOwner(user: User, projectId: ProjectId): Promise<void> {
    const { rows } = await pool.query<{ role: Role }>(
      `SELECT m.role FROM projects AS p JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
       WHERE p.id = $1 AND m.user_id = $2`,
      [projectId, user.id],
    );
    if (rows[0] === undefined) {
      throw new NotFoundError("No project has this id");
    }
    if (rows[0].role !== "owner") {
      throw new ForbiddenError("Only the owner of this workspace can delete runs.");
    }
  }

  return {
    async download(user, workspaceId, send) {
      if (downloading.has(user.id)) {
        throw new RateLimitedError("Your last download is still on its way. Wait until it is there, or cancel it.", 10);
      }
      downloading.add(user.id);
      try {
        const [workspace, projects] = await Promise.all([
          pool.query<{ name: string }>("SELECT name FROM workspaces WHERE id = $1", [workspaceId]),
          pool.query<{ id: ProjectId; name: string }>("SELECT id, name FROM projects WHERE workspace_id = $1 ORDER BY name, id", [workspaceId]),
        ]);
        await send(workspace.rows[0].name, runsFile(pool, projects.rows));
      } finally {
        downloading.delete(user.id);
      }
    },

    async delete(user, projectId, traceId) {
      await requireOwner(user, projectId);
      await inTransaction(pool, async (client) => {
        await lockTraces(client, projectId, [traceId]);
        const deleted = await client.query("DELETE FROM traces WHERE project_id = $1 AND trace_id = $2", [projectId, traceId]);
        if (deleted.rowCount === 0) {
          throw new NotFoundError("This run is deleted already.");
        }
        await client.query(DELETE_SPANS_SQL, [projectId, [traceId]]);
      });
    },

    async deleteOlderThan(user, projectId, days) {
      await requireOwner(user, projectId);
      const cutoff = days === 0 ? AFTER_ALL : retentionCutoff(days, new Date());
      const { traces, more } = await pruneTraces(pool, { cutoff, projectId, batchSize: 100, restRatio: 0, forMs: CALL_MS });
      return { runs: traces, more };
    },
  };
}
