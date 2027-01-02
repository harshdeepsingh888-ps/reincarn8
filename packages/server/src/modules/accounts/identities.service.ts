import type { Pool, PoolClient } from "pg";

import { PROVIDER_NAMES, PROVIDERS, type ProviderName, type SignUp } from "../../config/sign-in-settings";
import { ConflictError } from "../../shared/errors";
import { inTransaction, insertSession, uniqueViolation, USER_COLUMNS, type User } from "./accounts.repo";
import { newSession, type SignedIn } from "./accounts.service";
import type { Identity } from "./identity";
import { holdInvite, insertWorkspace, useInvite } from "./workspaces.service";

/** Why someone GitHub or Google vouched for does not get in. Nothing is stored about them then. */
export type EntryProblem =
  /** They have no account, and new ones need an invite. */
  | "closed"
  /** Their invite was used, cancelled or is too old. */
  | "invite"
  /** An account with their address signs in with the other of the two. */
  | "elsewhere";

export type Entry = { problem: EntryProblem } | (SignedIn & { problem?: undefined; joined: string | undefined });

/** A way into an account: where, and what the person knows it by there. */
export interface SignInWay {
  at: ProviderName;
  as: string;
}

export interface IdentitiesService {
  /**
   * Signs in the account of someone who came from GitHub or Google, and
   * makes it, with a workspace of its own, the first time. With an invite
   * they are in that workspace, too: `joined`. All or nothing.
   */
  enter(at: ProviderName, identity: Identity, inviteToken: string | undefined): Promise<Entry>;
  /** How someone signs in; empty for an account with a password. */
  waysOf(user: User): Promise<SignInWay[]>;
  /** Adds the other way in to the account of someone who is signed in. False when that is the way into another account. */
  connect(user: User, at: ProviderName, identity: Identity): Promise<boolean>;
  /** Takes a way in away, if it is not the only one. */
  disconnect(user: User, at: ProviderName): Promise<void>;
  hasAccounts(): Promise<boolean>;
}

/** Rolls back what the attempt did so far. */
class Refused extends Error {
  constructor(readonly problem: EntryProblem) {
    super(problem);
  }
}

const COLUMNS = {
  github: { id: "github_id", label: "github_login" },
  google: { id: "google_id", label: "google_email" },
} as const satisfies Record<ProviderName, { id: string; label: string }>;

const otherThan = (at: ProviderName): ProviderName => (at === "github" ? "google" : "github");

/** An account with both shows others the address from GitHub: `$n` there, and at Google only without one there. */
const emailAfter = (at: ProviderName, parameter: number) => (at === "github" ? `$${parameter}` : `CASE WHEN users.github_id IS NULL THEN $${parameter} ELSE users.email END`);

export function createIdentitiesService(pool: Pool, { signUp }: { signUp: SignUp }): IdentitiesService {
  /**
   * Whether an account that they can't get into this way has their address.
   * It is most likely theirs: a second one, without their runs, would only
   * puzzle them.
   */
  async function hasAccountElsewhere(client: PoolClient, at: ProviderName, { id }: User, { email }: Identity): Promise<boolean> {
    const found = await client.query(
      `SELECT 1 FROM users WHERE id <> $1 AND ${COLUMNS[at].id} IS NULL AND ${COLUMNS[otherThan(at)].id} IS NOT NULL AND (email = $2 OR google_email = $2) LIMIT 1`,
      [id, email],
    );
    return found.rows.length > 0;
  }

  return {
    async enter(at, identity, inviteToken) {
      const { token, session } = newSession();
      try {
        const { user, joined } = await inTransaction(pool, async (client) => {
          // Before the account: see WorkspacesService on the order of locks.
          const invite = inviteToken === undefined ? undefined : await holdInvite(client, inviteToken);
          // By their id there and nothing else. That an address is theirs does not make an account here that has it theirs.
          // The name stays: they may have changed it here.
          const columns = COLUMNS[at];
          const entered = await client.query<User & { made: boolean }>(
            `INSERT INTO users (${columns.id}, ${columns.label}, name, email, last_seen_at) VALUES ($1, $2, $3, $4, now())
             ON CONFLICT (${columns.id}) DO UPDATE SET ${columns.label} = $2, email = ${emailAfter(at, 4)}, last_seen_at = now()
             RETURNING ${USER_COLUMNS}, xmax = 0 AS made`,
            [identity.id, identity.label, identity.name, identity.email],
          );
          const { made, ...account } = entered.rows[0];
          // First, as it is what helps someone whose invite is no longer good, too.
          if (made && (await hasAccountElsewhere(client, at, account, identity))) {
            throw new Refused("elsewhere");
          }
          if (invite === null) {
            throw new Refused("invite");
          }
          if (made && signUp === "invited" && invite === undefined) {
            throw new Refused("closed");
          }
          if (invite !== undefined && !(await useInvite(client, account.id, invite))) {
            throw new Refused("invite");
          }
          if (made && invite === undefined) {
            await insertWorkspace(client, `${identity.name}’s workspace`, account.id);
          }
          await insertSession(client, account.id, session);
          return { user: account, joined: invite?.workspaceId };
        });
        return { user, sessionToken: token, joined };
      } catch (error) {
        if (error instanceof Refused) {
          return { problem: error.problem };
        }
        throw error;
      }
    },

    async waysOf(user) {
      const found = await pool.query<Record<ProviderName, string | null>>("SELECT github_login AS github, google_email AS google FROM users WHERE id = $1", [user.id]);
      const labels = found.rows[0];
      return PROVIDERS.flatMap((at) => {
        const as = labels?.[at] ?? null;
        return as === null ? [] : [{ at, as }];
      });
    },

    async connect(user, at, { id, label, email }) {
      const columns = COLUMNS[at];
      try {
        // Only where there is none: what is connected already has to go first.
        const connected = await pool.query(
          `UPDATE users SET ${columns.id} = $2, ${columns.label} = $3, email = ${emailAfter(at, 4)} WHERE id = $1 AND password_hash IS NULL AND (${columns.id} IS NULL OR ${columns.id} = $2)`,
          [user.id, id, label, email],
        );
        return connected.rowCount === 1;
      } catch (error) {
        if (uniqueViolation(error) === undefined) {
          throw error;
        }
        return false;
      }
    },

    async disconnect(user, at) {
      const columns = COLUMNS[at];
      const done = await pool.query(
        `UPDATE users SET ${columns.id} = NULL, ${columns.label} = NULL${at === "github" ? ", email = google_email" : ""}
         WHERE id = $1 AND ${COLUMNS[otherThan(at)].id} IS NOT NULL`,
        [user.id],
      );
      if (done.rowCount === 0) {
        throw new ConflictError("ONLY_WAY_IN", `${PROVIDER_NAMES[at]} is the only way into this account, so it stays.`);
      }
    },

    async hasAccounts() {
      return (await pool.query("SELECT 1 FROM users LIMIT 1")).rows.length > 0;
    },
  };
}
