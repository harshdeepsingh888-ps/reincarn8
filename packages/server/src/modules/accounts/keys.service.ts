import type { Pool } from "pg";

import { ConflictError, NotFoundError } from "../../shared/errors";
import { generateApiKey } from "../auth/api-keys";
import type { ProjectId } from "../tracing/types";
import type { Role, User } from "./accounts.repo";

/** An API key as Settings lists it. The key itself was shown once, and is not stored. */
export interface ListedKey {
  id: string;
  /** Null when it was made without one. */
  name: string | null;
  /** The key's first characters. */
  prefix: string;
  /** Who made it; null when the server or a command did. */
  madeBy: string | null;
  createdAt: Date;
  /** To the minute; null when no request came with it yet. */
  lastUsedAt: Date | null;
  /** Whether the person who asked may revoke it: the workspace's owner any key, a member their own. */
  canRevoke: boolean;
}

/** For the projects of the workspaces the person is in. Any other project is "No project has this id", as one that does not exist. */
export interface KeysService {
  /** The keys that work, of one project, newest first. */
  list(user: User, projectId: ProjectId): Promise<ListedKey[]>;
  /** Makes a key and returns it whole, the only time that is possible. */
  make(user: User, projectId: ProjectId, name: string): Promise<{ key: string; listed: ListedKey }>;
  revoke(user: User, keyId: string): Promise<void>;
}

/** The most keys of one project that work at a time. */
export const MAX_KEYS = 100;

const LISTED = `k.id, k.name, k.key_prefix AS prefix, coalesce(u.name, k.former_maker) AS "madeBy",
  k.created_at AS "createdAt", k.last_used_at AS "lastUsedAt"`;

const noProject = () => new NotFoundError("No project has this id");

export function createKeysService(pool: Pool): KeysService {
  return {
    async list(user, projectId) {
      const membership = await pool.query<{ role: Role }>(
        `SELECT m.role FROM projects AS p JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
         WHERE p.id = $1 AND m.user_id = $2`,
        [projectId, user.id],
      );
      if (membership.rows[0] === undefined) {
        throw noProject();
      }
      const result = await pool.query<ListedKey>(
        `SELECT ${LISTED}, ($2 = 'owner' OR k.created_by IS NOT DISTINCT FROM $3::uuid) AS "canRevoke"
         FROM api_keys AS k LEFT JOIN users AS u ON u.id = k.created_by
         WHERE k.project_id = $1 AND k.revoked_at IS NULL
         ORDER BY k.created_at DESC, k.id`,
        [projectId, membership.rows[0].role, user.id],
      );
      return result.rows;
    },

    async make(user, projectId, name) {
      const working = await pool.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM api_keys AS k JOIN projects AS p ON p.id = k.project_id JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
         WHERE k.project_id = $1 AND k.revoked_at IS NULL AND m.user_id = $2`,
        [projectId, user.id],
      );
      if (working.rows[0].count >= MAX_KEYS) {
        throw new ConflictError("TOO_MANY_KEYS", `This project has ${MAX_KEYS} keys, the most one can have. Revoke one first.`);
      }
      const { key, keyHash, keyPrefix } = generateApiKey();
      const made = await pool.query<ListedKey>(
        `WITH k AS (
           INSERT INTO api_keys (project_id, key_hash, key_prefix, name, created_by)
           SELECT p.id, $2, $3, $4, m.user_id
           FROM projects AS p JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
           WHERE p.id = $1 AND m.user_id = $5
           RETURNING *
         )
         SELECT ${LISTED}, true AS "canRevoke" FROM k JOIN users AS u ON u.id = k.created_by`,
        [projectId, keyHash, keyPrefix, name, user.id],
      );
      const listed = made.rows[0];
      if (listed === undefined) {
        throw noProject();
      }
      return { key, listed };
    },

    async revoke(user, keyId) {
      const revoked = await pool.query(
        `UPDATE api_keys AS k SET revoked_at = now()
         FROM projects AS p JOIN workspace_members AS m ON m.workspace_id = p.workspace_id
         WHERE k.id = $1 AND k.revoked_at IS NULL AND p.id = k.project_id
           AND m.user_id = $2 AND (m.role = 'owner' OR k.created_by = m.user_id)`,
        [keyId, user.id],
      );
      if (revoked.rowCount === 0) {
        throw new NotFoundError("This key has been revoked already, or it isn't yours to revoke.");
      }
    },
  };
}
