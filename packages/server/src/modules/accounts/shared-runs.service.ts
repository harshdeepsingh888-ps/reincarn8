import { randomBytes } from "node:crypto";

import type { Pool } from "pg";

import { ConflictError, NotFoundError } from "../../shared/errors";
import type { ProjectId, SpanDetail, SpanId, TraceId, TraceOutline } from "../tracing/types";
import type { User } from "./accounts.repo";

/** The link to a run, for the people of its workspace. */
export interface SharedRun {
  /** The last part of the link: 16 random bytes in base64url, so there is nothing to guess. */
  token: string;
  /** Null when that person's account is deleted. */
  sharedBy: string | null;
  sharedAt: Date;
}

/** One in the list of all that a workspace shares. */
export interface ListedSharedRun extends SharedRun {
  projectId: ProjectId;
  project: string;
  traceId: TraceId;
  /** The run's own name; null for one without. */
  name: string | null;
}

/** The most runs one workspace shares at a time, so that its list can show them all. */
export const MAX_SHARED_RUNS = 200;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/**
 * Runs that people show to someone without an account. Everyone in a
 * workspace can share its runs, for they can download them all, and stop any
 * link: whoever sees a secret in a shared run should not have to wait for
 * who shared it.
 */
export interface SharedRunsService {
  /** The run's link, or null while it is not shared. A run in a workspace the person is not in is a 404, as one that does not exist. */
  of(user: User, projectId: ProjectId, traceId: TraceId): Promise<SharedRun | null>;
  /** Makes the run's link, or answers the one it has. */
  share(user: User, projectId: ProjectId, traceId: TraceId): Promise<SharedRun>;
  /** The link stops working, for good: sharing the run again makes another. */
  stop(user: User, projectId: ProjectId, traceId: TraceId): Promise<void>;
  /** All that a workspace shares, the newest link first. */
  list(workspaceId: string): Promise<ListedSharedRun[]>;
  /** For anyone: the run a link is to, without payloads, as GET /v1/traces/:traceId?payloads=false. */
  read(token: string): Promise<TraceOutline>;
  /** One of its steps, with its payloads. */
  readSpan(token: string, spanId: SpanId): Promise<SpanDetail>;
}

/** How a run is read, wherever it is asked for. */
export interface RunReader {
  getTraceOutline(projectId: ProjectId, traceId: TraceId): Promise<TraceOutline | null>;
  getSpan(projectId: ProjectId, traceId: TraceId, spanId: SpanId): Promise<SpanDetail | null>;
}

const LINK = `s.token, u.name AS "sharedBy", s.shared_at AS "sharedAt"`;

const noRun = () => new NotFoundError("No run has this id");
/** The same for a link that never was, so that nobody learns there was one. */
const noLink = () => new NotFoundError("This link shows no run. Whoever shared it may have stopped that, or the run is deleted.");

export function createSharedRunsService(pool: Pool, reader: RunReader): SharedRunsService {
  async function find(token: string): Promise<{ projectId: ProjectId; traceId: TraceId }> {
    if (!TOKEN_PATTERN.test(token)) {
      throw noLink();
    }
    const { rows } = await pool.query<{ projectId: ProjectId; traceId: TraceId }>(
      `SELECT project_id AS "projectId", trace_id AS "traceId" FROM shared_runs WHERE token = $1`,
      [token],
    );
    if (rows[0] === undefined) {
      throw noLink();
    }
    return rows[0];
  }

  const service: SharedRunsService = {
    async of(user, projectId, traceId) {
      const { rows } = await pool.query<SharedRun | { token: null }>(
        `SELECT ${LINK}
         FROM traces AS t JOIN projects AS p ON p.id = t.project_id JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
           LEFT JOIN shared_runs AS s ON s.project_id = t.project_id AND s.trace_id = t.trace_id
           LEFT JOIN users AS u ON u.id = s.shared_by
         WHERE t.project_id = $1 AND t.trace_id = $2 AND m.user_id = $3`,
        [projectId, traceId, user.id],
      );
      const run = rows[0];
      if (run === undefined) {
        throw noRun();
      }
      return run.token === null ? null : run;
    },

    async share(user, projectId, traceId) {
      const before = await service.of(user, projectId, traceId);
      if (before !== null) {
        return before;
      }
      const shared = await pool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM shared_runs AS s JOIN projects AS p ON p.id = s.project_id
         WHERE p.workspace_id = (SELECT workspace_id FROM projects WHERE id = $1)`,
        [projectId],
      );
      if (shared.rows[0].count >= MAX_SHARED_RUNS) {
        throw new ConflictError(
          "TOO_MANY_SHARED_RUNS",
          `This workspace shares ${MAX_SHARED_RUNS} runs, the most one can. Stop sharing one first, under Shared runs.`,
        );
      }
      // Locked, so that the run cannot go between being found and being shared.
      await pool.query(
        `INSERT INTO shared_runs (project_id, trace_id, token, shared_by)
         SELECT t.project_id, t.trace_id, $3, $4 FROM traces AS t WHERE t.project_id = $1 AND t.trace_id = $2 FOR KEY SHARE
         ON CONFLICT (project_id, trace_id) DO NOTHING`,
        [projectId, traceId, randomBytes(16).toString("base64url"), user.id],
      );
      // Someone else's link, if they were first.
      const link = await service.of(user, projectId, traceId);
      if (link === null) {
        throw noRun();
      }
      return link;
    },

    async stop(user, projectId, traceId) {
      await service.of(user, projectId, traceId);
      await pool.query("DELETE FROM shared_runs WHERE project_id = $1 AND trace_id = $2", [projectId, traceId]);
    },

    async list(workspaceId) {
      const { rows } = await pool.query<ListedSharedRun>(
        `SELECT ${LINK}, p.id AS "projectId", p.name AS project, t.trace_id AS "traceId", t.name
         FROM shared_runs AS s JOIN projects AS p ON p.id = s.project_id
           JOIN traces AS t ON t.project_id = s.project_id AND t.trace_id = s.trace_id
           LEFT JOIN users AS u ON u.id = s.shared_by
         WHERE p.workspace_id = $1
         ORDER BY s.shared_at DESC, s.token`,
        [workspaceId],
      );
      return rows;
    },

    async read(token) {
      const { projectId, traceId } = await find(token);
      const outline = await reader.getTraceOutline(projectId, traceId);
      if (outline === null) {
        throw noLink();
      }
      // What the workspace thinks of the run stays in it.
      return { ...outline, trace: { ...outline.trace, score: null } };
    },

    async readSpan(token, spanId) {
      const { projectId, traceId } = await find(token);
      const span = await reader.getSpan(projectId, traceId, spanId);
      if (span === null) {
        throw new NotFoundError("This run has no step with this id");
      }
      return span;
    },
  };
  return service;
}
