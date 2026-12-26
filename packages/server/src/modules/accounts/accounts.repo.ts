import type { Pool, PoolClient } from "pg";

import type { ProjectId } from "../tracing/types";

export type Role = "owner" | "member";

/** An account as the API returns it: never the password's hash. */
export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
}

export interface Project {
  id: ProjectId;
  name: string;
  /** When its newest run started; null while it has none. */
  lastRunAt: Date | null;
}

export interface NewSession {
  tokenHash: string;
  /** How long it lasts from now. */
  ttlMs: number;
}

export interface NewUser {
  name: string;
  email: string;
  passwordHash: string;
}

/** The one-time links a browser opens (migrations 013 and 014). */
export type LinkKind = "setup" | "reset" | "invite";

/** Held while the owner's account is made. Beside the locks of migrate.ts and first-key.ts. */
const SETUP_LOCK = 7_241_984_003;

export const USER_COLUMNS = "id, name, email, role";
/** $n is milliseconds from now. */
export const fromNow = (parameter: number) => `now() + $${parameter}::bigint * interval '1 millisecond'`;

export async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let brokenConnection: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      // Destroy, rather than reuse, a connection in an unknown state.
      brokenConnection = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    client.release(brokenConnection);
  }
}

/** The constraint an INSERT or UPDATE ran into, when it was a UNIQUE one. */
export function uniqueViolation(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || (error as { code?: unknown }).code !== "23505") {
    return undefined;
  }
  const { constraint } = error as { constraint?: unknown };
  return typeof constraint === "string" ? constraint : "";
}

/** Uses up a link: its row, if it is there and in time, is gone when the transaction commits. */
export async function takeLink(client: PoolClient, kind: LinkKind, tokenHash: string): Promise<{ userId: string | null } | null> {
  const taken = await client.query<{ user_id: string | null }>(
    "DELETE FROM account_links WHERE kind = $1 AND token_hash = $2 AND expires_at > now() RETURNING user_id",
    [kind, tokenHash],
  );
  return taken.rows[0] === undefined ? null : { userId: taken.rows[0].user_id };
}

export async function insertSession(client: PoolClient, userId: string, session: NewSession): Promise<void> {
  await client.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, ${fromNow(3)})`, [
    session.tokenHash,
    userId,
    session.ttlMs,
  ]);
}

export type AccountsRepository = ReturnType<typeof createAccountsRepository>;

/** Every query on accounts. Takes a Pool so that tests can use a database of their own. */
export function createAccountsRepository(pool: Pool) {
  return {
    async hasUsers(): Promise<boolean> {
      const result = await pool.query<{ found: boolean }>("SELECT EXISTS (SELECT 1 FROM users) AS found");
      return result.rows[0]?.found === true;
    },

    /** Whether a link still works, without using it up. */
    async linkWorks(kind: LinkKind, tokenHash: string): Promise<boolean> {
      const result = await pool.query("SELECT 1 FROM account_links WHERE kind = $1 AND token_hash = $2 AND expires_at > now()", [
        kind,
        tokenHash,
      ]);
      return result.rows.length > 0;
    },

    /** A link to make the owner's account; nothing (false) once there is one. */
    async addSetupLink(tokenHash: string, ttlMs: number): Promise<boolean> {
      await pool.query("DELETE FROM account_links WHERE expires_at <= now()");
      const added = await pool.query(
        `INSERT INTO account_links (kind, token_hash, expires_at)
         SELECT 'setup', $1, ${fromNow(2)} WHERE NOT EXISTS (SELECT 1 FROM users)`,
        [tokenHash, ttlMs],
      );
      return added.rowCount === 1;
    },

    /** A link that sets a new password for the account with `email`, or null when none has it. */
    async addResetLink(email: string, tokenHash: string, ttlMs: number): Promise<User | null> {
      const added = await pool.query<User>(
        `WITH account AS (SELECT ${USER_COLUMNS} FROM users WHERE email = $1),
              link AS (
                INSERT INTO account_links (kind, token_hash, user_id, expires_at)
                SELECT 'reset', $2, id, ${fromNow(3)} FROM account
              )
         SELECT ${USER_COLUMNS} FROM account`,
        [email, tokenHash, ttlMs],
      );
      return added.rows[0] ?? null;
    },

    /**
     * Makes the owner's account from a setup link and signs it in, all or
     * nothing; null when the link does not work. One at a time: of two first
     * visits, the second finds its link gone.
     */
    async createOwner(setupTokenHash: string, user: NewUser, session: NewSession): Promise<User | null> {
      return inTransaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock($1)", [SETUP_LOCK]);
        if ((await takeLink(client, "setup", setupTokenHash)) === null) {
          return null;
        }
        const inserted = await client.query<User>(
          `INSERT INTO users (name, email, password_hash, role, last_seen_at) VALUES ($1, $2, $3, 'owner', now()) RETURNING ${USER_COLUMNS}`,
          [user.name, user.email, user.passwordHash],
        );
        const owner = inserted.rows[0];
        await insertSession(client, owner.id, session);
        // Every restart before this printed one.
        await client.query("DELETE FROM account_links WHERE kind = 'setup'");
        // With REINCARN8_FIRST_KEY=off there may be none yet, and the viewer shows one.
        await client.query("INSERT INTO projects (name) SELECT 'default' WHERE NOT EXISTS (SELECT 1 FROM projects) ON CONFLICT DO NOTHING");
        return owner;
      });
    },

    async findCredentials(email: string): Promise<{ id: string; passwordHash: string } | null> {
      const result = await pool.query<{ id: string; password_hash: string }>("SELECT id, password_hash FROM users WHERE email = $1", [
        email,
      ]);
      const row = result.rows[0];
      return row === undefined ? null : { id: row.id, passwordHash: row.password_hash };
    },

    async findPasswordHash(userId: string): Promise<string | null> {
      const result = await pool.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = $1", [userId]);
      return result.rows[0]?.password_hash ?? null;
    },

    /**
     * Signs in an account whose password was just checked against
     * `passwordHash`; null when the password has changed or the account has
     * gone meanwhile. FOR SHARE waits for a password change under way, so a
     * sign-in with the old password cannot slip in behind the change that
     * ends the account's sessions.
     */
    async addSession(userId: string, passwordHash: string, session: NewSession): Promise<User | null> {
      await pool.query(
        `DELETE FROM sessions
         WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at <= now() FOR UPDATE SKIP LOCKED)`,
      );
      const added = await pool.query<User>(
        `WITH account AS (
           SELECT ${USER_COLUMNS} FROM users WHERE id = $1 AND password_hash = $2 FOR SHARE
         ), session AS (
           INSERT INTO sessions (token_hash, user_id, expires_at) SELECT $3, id, ${fromNow(4)} FROM account
         )
         SELECT ${USER_COLUMNS} FROM account`,
        [userId, passwordHash, session.tokenHash, session.ttlMs],
      );
      return added.rows[0] ?? null;
    },

    /** The account a session belongs to, or null when it ended. Notes when both were last used. */
    async findUserBySession(tokenHash: string): Promise<User | null> {
      const result = await pool.query<User & { used_lately: boolean }>(
        `SELECT u.id, u.name, u.email, u.role, s.last_used_at > now() - interval '1 minute' AS used_lately
         FROM sessions AS s JOIN users AS u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now()`,
        [tokenHash],
      );
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }
      if (!row.used_lately) {
        await pool.query("UPDATE sessions SET last_used_at = now() WHERE token_hash = $1", [tokenHash]);
        await pool.query("UPDATE users SET last_seen_at = now() WHERE id = $1", [row.id]);
      }
      return { id: row.id, name: row.name, email: row.email, role: row.role };
    },

    /** The account's sessions besides the one with `tokenHash`. */
    async otherSessions(userId: string, tokenHash: string): Promise<{ count: number; lastUsedAt: Date | null }> {
      const result = await pool.query<{ count: number; last_used_at: Date | null }>(
        `SELECT count(*)::int AS count, max(last_used_at) AS last_used_at
         FROM sessions WHERE user_id = $1 AND token_hash <> $2 AND expires_at > now()`,
        [userId, tokenHash],
      );
      return { count: result.rows[0]?.count ?? 0, lastUsedAt: result.rows[0]?.last_used_at ?? null };
    },

    async deleteSession(tokenHash: string): Promise<void> {
      await pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
    },

    async deleteSessions(userId: string): Promise<void> {
      await pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
    },

    /** Throws a unique violation on users_email_key when another account has the email. */
    async updateUser(userId: string, { name, email }: { name: string; email: string }): Promise<User | null> {
      const updated = await pool.query<User>(`UPDATE users SET name = $2, email = $3 WHERE id = $1 RETURNING ${USER_COLUMNS}`, [
        userId,
        name,
        email,
      ]);
      return updated.rows[0] ?? null;
    },

    /**
     * Replaces a password that was just checked against `oldHash`, and ends
     * every other session and reset link of the account. False, with nothing
     * changed, when the password is no longer that one.
     */
    async changePassword(userId: string, oldHash: string, newHash: string, keepSession: string): Promise<boolean> {
      return inTransaction(pool, async (client) => {
        const updated = await client.query("UPDATE users SET password_hash = $3 WHERE id = $1 AND password_hash = $2", [
          userId,
          oldHash,
          newHash,
        ]);
        if (updated.rowCount !== 1) {
          return false;
        }
        await client.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [userId, keepSession]);
        await client.query("DELETE FROM account_links WHERE user_id = $1", [userId]);
        return true;
      });
    },

    /** Sets a new password from a reset link, ends every session the account had, and signs it in. */
    async resetPassword(resetTokenHash: string, newHash: string, session: NewSession): Promise<User | null> {
      return inTransaction(pool, async (client) => {
        // The account first, as changePassword does: both go on to delete its
        // links, and in another order the two could wait for each other.
        await client.query(
          `SELECT 1 FROM users WHERE id = (SELECT user_id FROM account_links WHERE kind = 'reset' AND token_hash = $1) FOR UPDATE`,
          [resetTokenHash],
        );
        const link = await takeLink(client, "reset", resetTokenHash);
        if (link === null || link.userId === null) {
          return null;
        }
        const updated = await client.query<User>(
          `UPDATE users SET password_hash = $2, last_seen_at = now() WHERE id = $1 RETURNING ${USER_COLUMNS}`,
          [link.userId, newHash],
        );
        const user = updated.rows[0];
        if (user === undefined) {
          return null;
        }
        await client.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
        await client.query("DELETE FROM account_links WHERE user_id = $1", [user.id]);
        await insertSession(client, user.id, session);
        return user;
      });
    },

    async listProjects(): Promise<Project[]> {
      const result = await pool.query<Project>(
        `SELECT p.id, p.name, newest.started_at AS "lastRunAt"
         FROM projects p
         LEFT JOIN LATERAL (SELECT started_at FROM traces WHERE project_id = p.id ORDER BY started_at DESC LIMIT 1) newest ON true
         ORDER BY p.name`,
      );
      return result.rows;
    },

    /** The new project, or null when there is one of that name. */
    async addProject(name: string): Promise<Project | null> {
      const result = await pool.query<{ id: ProjectId; name: string }>(
        "INSERT INTO projects (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id, name",
        [name],
      );
      return result.rows[0] === undefined ? null : { ...result.rows[0], lastRunAt: null };
    },

    /** The project a trace is in; the one that stored it last, should two have it. */
    async findProjectOfTrace(traceId: string): Promise<ProjectId | null> {
      const result = await pool.query<{ project_id: ProjectId }>(
        // Through projects: the index on traces starts with the project.
        `SELECT t.project_id FROM projects p JOIN traces t ON t.project_id = p.id AND t.trace_id = $1
         ORDER BY t.updated_at DESC LIMIT 1`,
        [traceId],
      );
      return result.rows[0]?.project_id ?? null;
    },

    async projectExists(projectId: string): Promise<boolean> {
      const result = await pool.query("SELECT 1 FROM projects WHERE id = $1", [projectId]);
      return result.rows.length > 0;
    },
  };
}
