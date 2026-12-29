import type { Pool } from "pg";

import type { SignUp } from "../../config/github-settings";
import { inTransaction, insertSession, USER_COLUMNS, type User } from "./accounts.repo";
import { newSession, type SignedIn } from "./accounts.service";
import type { GitHubAccount } from "./github";
import { holdInvite, insertWorkspace, useInvite } from "./workspaces.service";

/** Why someone GitHub vouched for does not get in. Nothing is stored about them then. */
export type EntryProblem =
  /** They have no account, and new ones need an invite. */
  | "closed"
  /** Their invite was used, cancelled or is too old. */
  | "invite";

export type Entry = { problem: EntryProblem } | (SignedIn & { problem?: undefined; joined: string | undefined });

export interface GitHubAccountsService {
  /**
   * Signs in the account of someone who came from GitHub, and makes it, with
   * a workspace of its own, the first time. With an invite they are in that
   * workspace, too: `joined`. All or nothing.
   */
  enter(account: GitHubAccount, inviteToken: string | undefined): Promise<Entry>;
  /** The GitHub login of an account; null when it has a password instead. */
  loginOf(user: User): Promise<string | null>;
  hasAccounts(): Promise<boolean>;
}

/** Rolls back what the attempt did so far. */
class Refused extends Error {
  constructor(readonly problem: EntryProblem) {
    super(problem);
  }
}

export function createGitHubAccountsService(pool: Pool, { signUp }: { signUp: SignUp }): GitHubAccountsService {
  return {
    async enter({ id, login, name, email }, inviteToken) {
      const { token, session } = newSession();
      try {
        const { user, joined } = await inTransaction(pool, async (client) => {
          // Before the account: see WorkspacesService on the order of locks.
          const invite = inviteToken === undefined ? undefined : await holdInvite(client, inviteToken);
          if (invite === null) {
            throw new Refused("invite");
          }
          // By GitHub's number and nothing else. That an address is theirs does not make an account here that has it theirs.
          // The name stays: they may have changed it here.
          const entered = await client.query<User & { made: boolean }>(
            `INSERT INTO users (github_id, github_login, name, email, last_seen_at) VALUES ($1, $2, $3, $4, now())
             ON CONFLICT (github_id) DO UPDATE SET github_login = $2, email = $4, last_seen_at = now()
             RETURNING ${USER_COLUMNS}, xmax = 0 AS made`,
            [id, login, name, email],
          );
          const { made, ...account } = entered.rows[0];
          if (made && signUp === "invited" && invite === undefined) {
            throw new Refused("closed");
          }
          if (invite !== undefined && !(await useInvite(client, account.id, invite))) {
            throw new Refused("invite");
          }
          if (made && invite === undefined) {
            await insertWorkspace(client, `${name}’s workspace`, account.id);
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

    async loginOf(user) {
      const found = await pool.query<{ login: string | null }>("SELECT github_login AS login FROM users WHERE id = $1", [user.id]);
      return found.rows[0]?.login ?? null;
    },

    async hasAccounts() {
      return (await pool.query("SELECT 1 FROM users LIMIT 1")).rows.length > 0;
    },
  };
}
