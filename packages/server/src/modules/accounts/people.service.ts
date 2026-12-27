import type { Pool } from "pg";

import { NotFoundError } from "../../shared/errors";
import {
  createAccountsRepository,
  fromNow,
  inTransaction,
  insertSession,
  takeLink,
  uniqueViolation,
  USER_COLUMNS,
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
import { createToken, hashToken } from "./tokens";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface Person {
  id: string;
  name: string;
  email: string;
  role: Role;
  /** To the minute; null for someone who never came back. */
  lastSeenAt: Date | null;
  /** How many API keys they made that work, in every project. */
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

/** The people on the server. Everything but joining is for its owner: the routes check that. */
export interface PeopleService {
  list(): Promise<{ people: Person[]; invites: Invite[] }>;
  /** A link that lets one person make a member's account. */
  invite(): Promise<NewLink>;
  cancelInvite(inviteId: string): Promise<void>;
  /** A link that lets a member choose a new password. */
  resetLink(personId: string): Promise<NewLink>;
  /** Removes a member: signed out at once. The keys they made keep working, unless they are to be revoked too. */
  remove(personId: string, options: { revokeKeys: boolean }): Promise<void>;
  /** The name of who invited, or null when the invite's link does not work. */
  invitedBy(token: string): Promise<string | null>;
  join(form: { token: string; name: string; email: string; password: string }): Promise<SignedIn>;
}

const noMember = () => new NotFoundError("No member of this server has this id. They may have been removed already.");

export function createPeopleService(pool: Pool): PeopleService {
  const repository = createAccountsRepository(pool);

  return {
    async list() {
      const people = await pool.query<Person>(
        `SELECT ${USER_COLUMNS}, last_seen_at AS "lastSeenAt",
           (SELECT count(*)::int FROM api_keys WHERE created_by = users.id AND revoked_at IS NULL) AS keys
         FROM users ORDER BY role = 'owner' DESC, created_at, id`,
      );
      const invites = await pool.query<Invite>(
        `SELECT id, created_at AS "createdAt", expires_at AS "expiresAt" FROM account_links
         WHERE kind = 'invite' AND expires_at > now() ORDER BY created_at, id`,
      );
      return { people: people.rows, invites: invites.rows };
    },

    async invite() {
      const { token, tokenHash } = createToken();
      await pool.query("DELETE FROM account_links WHERE expires_at <= now()");
      const added = await pool.query<{ expires_at: Date }>(
        `INSERT INTO account_links (kind, token_hash, expires_at) VALUES ('invite', $1, ${fromNow(2)}) RETURNING expires_at`,
        [tokenHash, INVITE_TTL_MS],
      );
      return { token, expiresAt: added.rows[0].expires_at };
    },

    async cancelInvite(inviteId) {
      const cancelled = await pool.query("DELETE FROM account_links WHERE id = $1 AND kind = 'invite'", [inviteId]);
      if (cancelled.rowCount === 0) {
        throw new NotFoundError("This invite has been used or cancelled already.");
      }
    },

    async resetLink(personId) {
      const { token, tokenHash } = createToken();
      const added = await pool.query<{ expires_at: Date }>(
        `INSERT INTO account_links (kind, token_hash, user_id, expires_at)
         SELECT 'reset', $2, id, ${fromNow(3)} FROM users WHERE id = $1 AND role = 'member' RETURNING expires_at`,
        [personId, tokenHash, RESET_LINK_TTL_MS],
      );
      if (added.rows[0] === undefined) {
        throw noMember();
      }
      return { token, expiresAt: added.rows[0].expires_at };
    },

    async remove(personId, { revokeKeys }) {
      const removed = await inTransaction(pool, async (client) => {
        const member = await client.query<{ name: string }>("SELECT name FROM users WHERE id = $1 AND role = 'member' FOR UPDATE", [
          personId,
        ]);
        if (member.rows[0] === undefined) {
          return false;
        }
        await client.query(
          `UPDATE api_keys SET former_maker = $2, revoked_at = CASE WHEN $3 THEN coalesce(revoked_at, now()) ELSE revoked_at END
           WHERE created_by = $1`,
          [personId, member.rows[0].name, revokeKeys],
        );
        // Their sessions and reset links go with the account.
        await client.query("DELETE FROM users WHERE id = $1", [personId]);
        return true;
      });
      if (!removed) {
        throw noMember();
      }
    },

    async invitedBy(token) {
      if (!(await linkWorks(repository, "invite", token))) {
        return null;
      }
      const owner = await pool.query<{ name: string }>("SELECT name FROM users WHERE role = 'owner'");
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
          if ((await takeLink(client, "invite", hashToken(linkToken))) === null) {
            return null;
          }
          const inserted = await client.query<User>(
            `INSERT INTO users (name, email, password_hash, role, last_seen_at) VALUES ($1, $2, $3, 'member', now()) RETURNING ${USER_COLUMNS}`,
            [name, email, passwordHash],
          );
          await insertSession(client, inserted.rows[0].id, session);
          return inserted.rows[0];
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
