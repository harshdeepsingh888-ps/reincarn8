import type { Pool } from "pg";

import { NotFoundError } from "../../shared/errors";
import { inTransaction, type User } from "../accounts/accounts.repo";
import { validateSpanBatch } from "../tracing/span-validation";
import { lockTraces } from "../tracing/tracing.repo";
import type { IngestResult, IngestSpan, ProjectId, TraceId } from "../tracing/types";
import { DELETE_SPANS_SQL } from "../usage/usage.repo";
import { isSample, sampleRuns } from "./sample-runs";

/** Sample runs (sample-runs.ts), for everyone in the workspace of the project. To anyone else it does not exist. */
export interface SamplesService {
  /** Records them, unless the project has them already. They count as any run does. */
  load(user: User, projectId: ProjectId): Promise<void>;
  /** Not only for the owner, who alone deletes other runs: these can be had again. */
  delete(user: User, projectId: ProjectId): Promise<void>;
}

export interface SamplesDeps {
  ingestSpans(projectId: ProjectId, spans: readonly IngestSpan[]): Promise<IngestResult>;
  /** Throws when the project's workspace has no room for more. Absent on a server without limits. */
  checkRoom?: ((projectId: ProjectId) => Promise<void>) | undefined;
  now?: () => Date;
}

export function createSamplesService(pool: Pool, { ingestSpans, checkRoom, now = () => new Date() }: SamplesDeps): SamplesService {
  async function requireMember(user: User, projectId: ProjectId): Promise<void> {
    const { rowCount } = await pool.query(
      "SELECT 1 FROM projects AS p JOIN workspace_members AS m ON m.workspace_id = p.workspace_id WHERE p.id = $1 AND m.user_id = $2",
      [projectId, user.id],
    );
    if (rowCount === 0) {
      throw new NotFoundError("No project has this id");
    }
  }

  return {
    async load(user, projectId) {
      await requireMember(user, projectId);
      await checkRoom?.(projectId);
      const batch = validateSpanBatch({ spans: sampleRuns(projectId, now()) });
      if (!batch.ok) {
        throw new Error("The sample runs are not what POST /v1/spans takes");
      }
      await ingestSpans(projectId, batch.spans);
    },

    async delete(user, projectId) {
      await requireMember(user, projectId);
      await inTransaction(pool, async (client) => {
        // Not the four ids of this project alone: runs can come from another server's file, samples among them.
        const { rows } = await client.query<{ id: TraceId }>(`SELECT trace_id AS id FROM traces WHERE project_id = $1 AND ${isSample("trace_id")}`, [projectId]);
        const traceIds = rows.map(({ id }) => id);
        await lockTraces(client, projectId, traceIds);
        await client.query("DELETE FROM traces WHERE project_id = $1 AND trace_id = ANY ($2)", [projectId, traceIds]);
        await client.query(DELETE_SPANS_SQL, [projectId, traceIds]);
      });
    },
  };
}
