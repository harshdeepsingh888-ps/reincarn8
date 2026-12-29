import type { Pool, PoolClient } from "pg";

import { DEFAULT_WORKSPACES_PER_PERSON } from "../../config/limits";
import { ConflictError, NotFoundError } from "../../shared/errors";
import { inTransaction, insertMember, takeLink, type User, type Workspace } from "./accounts.repo";
import { LINK_ENDED } from "./accounts.service";
import { hashToken, isWellFormedToken } from "./tokens";

/** What a key says of who made it, once their account is gone. */
export const DELETED_ACCOUNT = "a deleted account";

/** What goes with a workspace when it is deleted. */
export interface WorkspaceContents {
  people: number;
  projects: number;
  runs: number;
  /** Those that work. */
  keys: number;
}

/**
 * Workspaces that their people make, leave and delete, on a server that many
 * teams share. The routes check that whoever asks is in the workspace, and
 * owns it where it matters.
 *
 * Nobody is ever left without a workspace: an account is of no use then. So
 * nobody can leave or delete their only one; and when someone else deletes
 * it, or removes them from it, their account goes with it.
 *
 * Locks are taken in one order, so that no two of these wait for each other:
 * workspaces, then people, then links.
 */
export interface WorkspacesService {
  /** With one project, "default". */
  make(user: User, name: string): Promise<Workspace>;
  rename(workspaceId: string, name: string): Promise<void>;
  contents(workspaceId: string): Promise<WorkspaceContents>;
  /** Keys the person made keep working, as when an owner removes someone. */
  leave(user: User, workspaceId: string): Promise<void>;
  /** With its projects, runs, keys and invites. */
  delete(user: User, workspaceId: string): Promise<void>;
  /** Adds someone who has an account to the workspace of an invite, and uses it up unless they are in it already. */
  accept(user: User, inviteToken: string): Promise<{ workspaceId: string }>;
  /** Deletes the account and every workspace the person owns. */
  deleteAccount(user: User): Promise<void>;
}

/** A workspace with an owner and a project, as everyone starts with. */
export async function insertWorkspace(client: PoolClient, name: string, ownerId: string): Promise<Workspace> {
  const made = await client.query<{ id: string; name: string }>("INSERT INTO workspaces (name) VALUES ($1) RETURNING id, name", [name]);
  await insertMember(client, made.rows[0].id, ownerId, "owner");
  await client.query("INSERT INTO projects (workspace_id, name) VALUES ($1, 'default')", [made.rows[0].id]);
  return { ...made.rows[0], role: "owner" };
}

/** The workspace an invite is to, held until the transaction ends so that nobody deletes it meanwhile; null when the invite has ended. */
export async function holdInvite(client: PoolClient, token: string): Promise<{ workspaceId: string; tokenHash: string } | null> {
  if (!isWellFormedToken(token)) {
    return null;
  }
  const tokenHash = hashToken(token);
  const found = await client.query<{ id: string }>(
    `SELECT w.id FROM account_links AS l JOIN workspaces AS w ON w.id = l.workspace_id
     WHERE l.kind = 'invite' AND l.token_hash = $1 AND l.expires_at > now()
     FOR KEY SHARE OF w`,
    [tokenHash],
  );
  return found.rows[0] === undefined ? null : { workspaceId: found.rows[0].id, tokenHash };
}

/**
 * Makes someone, whose account the caller holds, a member. False when the
 * invite has ended. For someone who is in the workspace already it is left
 * for the person it was meant for.
 */
export async function useInvite(
  client: PoolClient,
  userId: string,
  { workspaceId, tokenHash }: { workspaceId: string; tokenHash: string },
): Promise<boolean> {
  const member = await client.query("SELECT 1 FROM workspace_members WHERE user_id = $1 AND workspace_id = $2", [userId, workspaceId]);
  if (member.rows.length > 0) {
    return true;
  }
  if ((await takeLink(client, "invite", tokenHash)) === null) {
    return false;
  }
  await insertMember(client, workspaceId, userId, "member");
  // Its maker, the owner of another workspace, would get into this one with it.
  await client.query("DELETE FROM account_links WHERE user_id = $1", [userId]);
  return true;
}

/** Ends a membership. The keys the person made for the workspace stay, with `formerMaker` for who made them. */
export async function removeMember(
  client: PoolClient,
  workspaceId: string,
  userId: string,
  { formerMaker, revokeKeys }: { formerMaker: string; revokeKeys: boolean },
): Promise<void> {
  await client.query(
    `UPDATE api_keys AS k
     SET created_by = NULL, former_maker = $3, revoked_at = CASE WHEN $4 THEN coalesce(k.revoked_at, now()) ELSE k.revoked_at END
     FROM projects AS p
     WHERE p.id = k.project_id AND p.workspace_id = $1 AND k.created_by = $2`,
    [workspaceId, userId, formerMaker, revokeKeys],
  );
  await client.query("DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
}

/** Deletes those of the accounts that are in no workspace any more. Their sessions and reset links go with them. */
export async function deleteLeftOver(client: PoolClient, userIds: readonly string[]): Promise<void> {
  await client.query(
    "DELETE FROM users AS u WHERE u.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE user_id = u.id)",
    [userIds],
  );
}

/** Holds workspaces, and everyone in them, until the transaction ends. Returns who that is. */
async function holdWorkspaces(client: PoolClient, workspaceIds: readonly string[], userId: string): Promise<string[]> {
  await client.query("SELECT 1 FROM workspaces WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [workspaceIds]);
  const people = await client.query<{ id: string }>(
    `SELECT id FROM users
     WHERE id = $2 OR id IN (SELECT user_id FROM workspace_members WHERE workspace_id = ANY($1::uuid[]))
     ORDER BY id FOR UPDATE`,
    [workspaceIds, userId],
  );
  return people.rows.map(({ id }) => id);
}

/** Never the server's own workspace, which its commands and the setup link need. */
const DELETE_WORKSPACES = "DELETE FROM workspaces WHERE id = ANY($1::uuid[]) AND NOT is_default";

/**
 * A subscription that renews would go on charging someone whose account is
 * gone. One that ends by itself is no obstacle.
 */
async function requireNoRenewal(client: PoolClient, userId: string, what: string): Promise<void> {
  const plan = await client.query("SELECT 1 FROM plans WHERE user_id = $1 AND paid AND NOT ends", [userId]);
  if (plan.rows.length > 0) {
    throw new ConflictError("PAYS", `You have a paid plan, which would go on. Cancel it first in Settings, under Usage, then ${what}.`);
  }
}

/** Whether someone is in another workspace than this one. */
export async function isElsewhere(client: PoolClient, userId: string, workspaceId: string): Promise<boolean> {
  const others = await client.query("SELECT 1 FROM workspace_members WHERE user_id = $1 AND workspace_id <> $2 LIMIT 1", [
    userId,
    workspaceId,
  ]);
  return others.rows.length > 0;
}

/** `mostOwned`: the most workspaces one person can own. */
export function createWorkspacesService(pool: Pool, { mostOwned = DEFAULT_WORKSPACES_PER_PERSON } = {}): WorkspacesService {
  return {
    async make(user, name) {
      return inTransaction(pool, async (client) => {
        await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [user.id]);
        const owned = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM workspace_members WHERE user_id = $1 AND role = 'owner'",
          [user.id],
        );
        if ((owned.rows[0]?.count ?? 0) >= mostOwned) {
          throw new ConflictError("TOO_MANY_WORKSPACES", `You own ${mostOwned === 1 ? "a workspace" : `${mostOwned} workspaces`}, the most one person can. Delete one first.`);
        }
        return insertWorkspace(client, name, user.id);
      });
    },

    async rename(workspaceId, name) {
      await pool.query("UPDATE workspaces SET name = $2 WHERE id = $1", [workspaceId, name]);
    },

    async contents(workspaceId) {
      const counted = await pool.query<WorkspaceContents>(
        `SELECT (SELECT count(*)::int FROM workspace_members WHERE workspace_id = $1) AS people,
           (SELECT count(*)::int FROM projects WHERE workspace_id = $1) AS projects,
           (SELECT count(*)::int FROM traces AS t JOIN projects AS p ON p.id = t.project_id WHERE p.workspace_id = $1) AS runs,
           (SELECT count(*)::int FROM api_keys AS k JOIN projects AS p ON p.id = k.project_id
            WHERE p.workspace_id = $1 AND k.revoked_at IS NULL) AS keys`,
        [workspaceId],
      );
      return counted.rows[0];
    },

    async leave(user, workspaceId) {
      await inTransaction(pool, async (client) => {
        await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [user.id]);
        const { rows } = await client.query<{ role: string }>("SELECT role FROM workspace_members WHERE user_id = $1 AND workspace_id = $2", [
          user.id,
          workspaceId,
        ]);
        if (rows[0] === undefined) {
          throw new NotFoundError("You have left this workspace already.");
        }
        if (rows[0].role === "owner") {
          throw new ConflictError("OWNS_WORKSPACE", "You own this workspace, so you can't leave it. You can delete it.");
        }
        if (!(await isElsewhere(client, user.id, workspaceId))) {
          throw new ConflictError("ONLY_WORKSPACE", "This is the only workspace you're in. Make one of your own first, or delete your account.");
        }
        await removeMember(client, workspaceId, user.id, { formerMaker: user.name, revokeKeys: false });
      });
    },

    async delete(user, workspaceId) {
      await inTransaction(pool, async (client) => {
        const people = await holdWorkspaces(client, [workspaceId], user.id);
        if (!(await isElsewhere(client, user.id, workspaceId))) {
          throw new ConflictError("ONLY_WORKSPACE", "This is the only workspace you're in. Make another first, or delete your account.");
        }
        if ((await client.query(DELETE_WORKSPACES, [[workspaceId]])).rowCount === 0) {
          throw new ConflictError("SERVERS_OWN", "This is the server's own workspace, so it can't be deleted.");
        }
        const owned = await client.query("SELECT 1 FROM workspace_members WHERE user_id = $1 AND role = 'owner' LIMIT 1", [user.id]);
        if (owned.rows.length === 0) {
          // They would pay for nothing, and could lose the account with the workspace they are left with.
          await requireNoRenewal(client, user.id, "delete the last workspace you own");
        }
        await deleteLeftOver(client, people);
      });
    },

    async accept(user, inviteToken) {
      return inTransaction(pool, async (client) => {
        const invite = await holdInvite(client, inviteToken);
        const account = await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [user.id]);
        if (invite === null || account.rows.length === 0 || !(await useInvite(client, user.id, invite))) {
          throw new NotFoundError(LINK_ENDED);
        }
        return { workspaceId: invite.workspaceId };
      });
    },

    async deleteAccount(user) {
      await inTransaction(pool, async (client) => {
        await requireNoRenewal(client, user.id, "delete your account");
        const own = await client.query<{ id: string }>("SELECT workspace_id AS id FROM workspace_members WHERE user_id = $1 AND role = 'owner'", [
          user.id,
        ]);
        const owned = own.rows.map(({ id }) => id);
        const people = await holdWorkspaces(client, owned, user.id);
        await client.query(DELETE_WORKSPACES, [owned]);
        const others = await client.query<{ id: string }>("SELECT workspace_id AS id FROM workspace_members WHERE user_id = $1", [user.id]);
        for (const { id } of others.rows) {
          await removeMember(client, id, user.id, { formerMaker: DELETED_ACCOUNT, revokeKeys: false });
        }
        await deleteLeftOver(client, people);
      });
    },
  };
}
