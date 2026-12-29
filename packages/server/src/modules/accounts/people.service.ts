import type { Pool, PoolClient } from "pg";

import { ConflictError, NotFoundError } from "../../shared/errors";
import {
  createAccountsRepository,
  fromNow,
  inTransaction,
  insertMember,
  insertSession,
  insertUser,
  takeLink,
  uniqueViolation,
  type Role,
  type User,
} from "./accounts.repo";
import {
  EMAIL_TAKEN,
  LINK_ENDED,
  linkWorks,
  newSession,
  refuseEmailAsPassword,
  RESET_LINK_TTL_MS,
  type SignedIn,
} from "./accounts.service";
import { fieldError } from "./accounts.validation";
import { hashPassword } from "./password";
import { createToken, hashToken, isWellFormedToken } from "./tokens";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface Person {
  id: string;
  name: string;
  email: string;
  role: Role;
  /** To the minute; null for someone who never came back. */
  lastSeenAt: Date | null;
  /** How many API keys they made that work, in every project of the workspace. */
  keys: number;
}

/** An invite nobody has used yet. Its link was shown once, and is not stored. */
export interface Invite {
  id: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface NewLink {
  /** The part of the link after its #, shown once. */
  token: string;
  expiresAt: Date;
}

/** The people in a workspace. Everything but joining is for its owner: the routes check that. */
export interface PeopleService {
  list(workspaceId: string): Promise<{ people: Person[]; invites: Invite[] }>;
  /** A link that lets one person make a member's account. */
  invite(workspaceId: string): Promise<NewLink>;
  cancelInvite(workspaceId: string, inviteId: string): Promise<void>;
  /**
   * A link that lets a member choose a new password. Not for someone who is
   * in another workspace as well: it would let this owner into that one.
   */
  resetLink(workspaceId: string, personId: string): Promise<NewLink>;
  /**
   * Removes a member, who sees nothing of the workspace from then on. With
   * their last workspace goes their account. The keys they made keep
   * working, unless they are to be revoked too.
   */
  remove(workspaceId: string, personId: string, options: { revokeKeys: boolean }): Promise<void>;
  /** The name of who invited, or null when the invite's link does not work. */
  invitedBy(token: string): Promise<string | null>;
  join(form: { token: string; name: string; email: string; password: string }): Promise<SignedIn>;
}

const noMember = () => new NotFoundError("No member of this workspace has this id. They may have been removed already.");

/** A member's account, held until the transaction ends, so that which workspaces they are in cannot change meanwhile. */
async function holdMember(client: PoolClient, workspaceId: string, personId: string): Promise<{ name: string }> {
  const member = await client.query<{ name: string }>(
    `SELECT u.name FROM workspace_members AS m JOIN users AS u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.role = 'member'
     FOR UPDATE`,
    [workspaceId, personId],
  );
  if (member.rows[0] === undefined) {
    throw noMember();
  }
  return member.rows[0];
}

export function createPeopleService(pool: Pool): PeopleService {
  const repository = createAccountsRepository(pool);

  return {
    async list(workspaceId) {
      const people = await pool.query<Person>(
        `SELECT u.id, u.name, u.email, m.role, u.last_seen_at AS "lastSeenAt",
           (SELECT count(*)::int FROM api_keys AS k JOIN projects AS p ON p.id = k.project_id
            WHERE k.created_by = u.id AND k.revoked_at IS NULL AND p.workspace_id = m.workspace_id) AS keys
         FROM workspace_members AS m JOIN users AS u ON u.id = m.user_id
         WHERE m.workspace_id = $1
         ORDER BY m.role = 'owner' DESC, m.created_at, u.id`,
        [workspaceId],
      );
      const invites = await pool.query<Invite>(
        `SELECT id, created_at AS "createdAt", expires_at AS "expiresAt" FROM account_links
         WHERE workspace_id = $1 AND kind = 'invite' AND expires_at > now() ORDER BY created_at, id`,
        [workspaceId],
      );
      return { people: people.rows, invites: invites.rows };
    },

    async invite(workspaceId) {
      const { token, tokenHash } = createToken();
      await pool.query("DELETE FROM account_links WHERE expires_at <= now()");
      const added = await pool.query<{ expires_at: Date }>(
        `INSERT INTO account_links (kind, workspace_id, token_hash, expires_at) VALUES ('invite', $1, $2, ${fromNow(3)}) RETURNING expires_at`,
        [workspaceId, tokenHash, INVITE_TTL_MS],
      );
      return { token, expiresAt: added.rows[0].expires_at };
    },

    async cancelInvite(workspaceId, inviteId) {
      const cancelled = await pool.query("DELETE FROM account_links WHERE id = $1 AND workspace_id = $2 AND kind = 'invite'", [
        inviteId,
        workspaceId,
      ]);
      if (cancelled.rowCount === 0) {
        throw new NotFoundError("This invite has been used or cancelled already.");
      }
    },

    async resetLink(workspaceId, personId) {
      const { token, tokenHash } = createToken();
      return inTransaction(pool, async (client) => {
        const { name } = await holdMember(client, workspaceId, personId);
        const elsewhere = await client.query("SELECT 1 FROM workspace_members WHERE user_id = $1 AND workspace_id <> $2 LIMIT 1", [
          personId,
          workspaceId,
        ]);
        if (elsewhere.rows.length > 0) {
          throw new ConflictError("IN_OTHER_WORKSPACES", `${name} is in another workspace too, so you can't reset their password.`);
        }
        const added = await client.query<{ expires_at: Date }>(
          `INSERT INTO account_links (kind, token_hash, user_id, expires_at) VALUES ('reset', $1, $2, ${fromNow(3)}) RETURNING expires_at`,
          [tokenHash, personId, RESET_LINK_TTL_MS],
        );
        return { token, expiresAt: added.rows[0].expires_at };
      });
    },

    async remove(workspaceId, personId, { revokeKeys }) {
      await inTransaction(pool, async (client) => {
        const { name } = await holdMember(client, workspaceId, personId);
        await client.query(
          `UPDATE api_keys AS k
           SET created_by = NULL, former_maker = $3, revoked_at = CASE WHEN $4 THEN coalesce(k.revoked_at, now()) ELSE k.revoked_at END
           FROM projects AS p
           WHERE p.id = k.project_id AND p.workspace_id = $1 AND k.created_by = $2`,
          [workspaceId, personId, name, revokeKeys],
        );
        await client.query("DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [workspaceId, personId]);
        // An account is of no use without a workspace. Its sessions and reset links go with it.
        await client.query("DELETE FROM users WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE user_id = $1)", [personId]);
      });
    },

    async invitedBy(token) {
      if (!isWellFormedToken(token)) {
        return null;
      }
      const owner = await pool.query<{ name: string }>(
        `SELECT u.name FROM account_links AS l
         JOIN workspace_members AS m ON m.workspace_id = l.workspace_id AND m.role = 'owner'
         JOIN users AS u ON u.id = m.user_id
         WHERE l.kind = 'invite' AND l.token_hash = $1 AND l.expires_at > now()`,
        [hashToken(token)],
      );
      return owner.rows[0]?.name ?? null;
    },

    async join({ token: linkToken, name, email, password }) {
      if (!(await linkWorks(repository, "invite", linkToken))) {
        throw new NotFoundError(LINK_ENDED);
      }
      refuseEmailAsPassword("password", password, email);
      const { token, session } = newSession();
      const passwordHash = await hashPassword(password);
      let user: User | null;
      try {
        user = await inTransaction(pool, async (client) => {
          const invite = await takeLink(client, "invite", hashToken(linkToken));
          if (invite === null || invite.workspaceId === null) {
            return null;
          }
          const member = await insertUser(client, { name, email, passwordHash });
          await insertMember(client, invite.workspaceId, member.id, "member");
          await insertSession(client, member.id, session);
          return member;
        });
      } catch (error) {
        // Rolled back, so the invite still works.
        throw uniqueViolation(error) === undefined ? error : fieldError("email", EMAIL_TAKEN);
      }
      if (user === null) {
        throw new NotFoundError(LINK_ENDED);
      }
      return { user, sessionToken: token };
    },
  };
}
