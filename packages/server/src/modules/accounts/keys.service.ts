import type { Pool } from "pg";

import { NotFoundError } from "../../shared/errors";
import { generateApiKey } from "../auth/api-keys";
import type { ProjectId } from "../tracing/types";
import type { User } from "./accounts.repo";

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
  /** Whether the person who asked may revoke it: an owner any key, a member their own. */
  canRevoke: boolean;
}

export interface KeysService {
  /** The keys that work, of one project, newest first. */
  list(user: User, projectId: ProjectId): Promise<ListedKey[]>;
  /** Makes a key and returns it whole, the only time that is possible. */
  make(user: User, projectId: ProjectId, name: string): Promise<{ key: string; listed: ListedKey }>;
  revoke(user: User, keyId: string): Promise<void>;
}

const LISTED = `k.id, k.name, k.key_prefix AS prefix, coalesce(u.name, k.former_maker) AS "madeBy",
  k.created_at AS "createdAt", k.last_used_at AS "lastUsedAt"`;

export function createKeysService(pool: Pool): KeysService {
  return {
    async list(user, projectId) {
      const result = await pool.query<ListedKey>(
        `SELECT ${LISTED}, ($2 = 'owner' OR k.created_by IS NOT DISTINCT FROM $3::uuid) AS "canRevoke"
         FROM api_keys AS k LEFT JOIN users AS u ON u.id = k.created_by
         WHERE k.project_id = $1 AND k.revoked_at IS NULL
         ORDER BY k.created_at DESC, k.id`,
        [projectId, user.role, user.id],
      );
      return result.rows;
    },

    async make(user, projectId, name) {
      const { key, keyHash, keyPrefix } = generateApiKey();
      const made = await pool.query<ListedKey>(
        `WITH k AS (
           INSERT INTO api_keys (project_id, key_hash, key_prefix, name, created_by)
           SELECT id, $2, $3, $4, $5 FROM projects WHERE id = $1
           RETURNING *
         )
         SELECT ${LISTED}, true AS "canRevoke" FROM k JOIN users AS u ON u.id = k.created_by`,
        [projectId, keyHash, keyPrefix, name, user.id],
      );
      const listed = made.rows[0];
      if (listed === undefined) {
        throw new NotFoundError("No project has this id");
      }
      return { key, listed };
    },

    async revoke(user, keyId) {
      const revoked = await pool.query(
        `UPDATE api_keys SET revoked_at = now()
         WHERE id = $1 AND revoked_at IS NULL AND ($2 = 'owner' OR created_by = $3)`,
        [keyId, user.role, user.id],
      );
      if (revoked.rowCount === 0) {
        throw new NotFoundError(
          user.role === "owner" ? "This key has been revoked already." : "This key has been revoked already, or someone else made it.",
        );
      }
    },
  };
}
