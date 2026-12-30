import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";

import { Pool } from "pg";

import { loadMigrationFiles, runMigrations } from "../src/config/migrate";
import {
  createAccountsRepository,
  inTransaction,
  insertMember,
  insertUser,
  type Role,
} from "../src/modules/accounts/accounts.repo";
import { hashPassword } from "../src/modules/accounts/password";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { createApiKeyForProject } from "../src/modules/auth/api-keys.service";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { count, OWNER, routesWithIds, start, TEST_DATABASE_URL, type Browser } from "./helpers/account-server";

const PROJECT_HEADER = "x-reincarn8-project";
const TRACE = "a".repeat(32);

interface Listed {
  workspaces: Array<{ id: string; name: string; role: Role }>;
  projects: Array<{ id: string; workspaceId: string; name: string }>;
}

const listed = async (browser: Browser) => (await browser.send("GET", "/api/workspaces")).body as unknown as Listed;

/** Another team on the same server: its owner, signed in, with a member, a project, a run, a key and an invite. */
async function otherTeam(pool: Pool, browser: () => Browser) {
  const passwordHash = await hashPassword(OWNER.password);
  const ids = await inTransaction(pool, async (client) => {
    const one = async (sql: string, values: unknown[]) => (await client.query<{ id: string }>(sql, values)).rows[0]?.id ?? "";
    const ravi = await insertUser(client, { name: "Ravi", email: "ravi@example.com", passwordHash });
    const mira = await insertUser(client, { name: "Mira", email: "mira@example.com", passwordHash });
    const workspace = await one("INSERT INTO workspaces (name) VALUES ('Ravi and co') RETURNING id", []);
    await insertMember(client, workspace, ravi.id, "owner");
    await insertMember(client, workspace, mira.id, "member");
    const project = await one("INSERT INTO projects (workspace_id, name) VALUES ($1, 'default') RETURNING id", [workspace]);
    await client.query(
      `INSERT INTO traces (project_id, trace_id, status, started_at, ended_at, span_count, error_count, updated_at)
       VALUES ($1, $2, 'ok', now(), now(), 1, 0, now())`,
      [project, TRACE],
    );
    return { workspace, project, mira: mira.id };
  });
  const ravi = browser();
  assert.equal((await ravi.send("POST", "/api/sign-in", { email: "ravi@example.com", password: OWNER.password })).status, 200);
  const made = (await ravi.send("POST", `/api/projects/${ids.project}/keys`, { name: "ci" })).body as unknown as { listed: { id: string } };
  await ravi.send("POST", `/api/workspaces/${ids.workspace}/invites`);
  const { invites } = (await ravi.send("GET", `/api/workspaces/${ids.workspace}/people`)).body as unknown as { invites: Array<{ id: string }> };
  assert.equal((await ravi.send("POST", `/api/projects/${ids.project}/traces/${TRACE}/link`)).status, 200);
  const webhookUrl = "https://hooks.slack.com/services/T0AB/B0CD/x1Y2z3";
  const alert = (await ravi.send("POST", `/api/projects/${ids.project}/alerts`, { metric: "failed", atLeast: "1", per: "hour", agent: "", webhookUrl })).body as unknown as { alert: { id: string } };
  return { ...ids, browser: ravi, key: made.listed.id, invite: invites[0]?.id ?? "", alert: alert.alert.id };
}

describe(
  "workspaces, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL workspace tests" : false },
  () => {
    test("nobody reads or changes anything of a workspace they are not in, whichever route they try", async (t) => {
      const { pool, browser, owner, member } = await start(t);
      const asha = await owner();
      const dev = await member(asha, "Dev");
      const other = await otherTeam(pool, browser);
      const of = (path: string) =>
        path
          .replace(":workspaceId", other.workspace)
          .replace(":projectId", other.project)
          .replace(":personId", other.mira)
          .replace(":inviteId", other.invite)
          .replace(":keyId", other.key)
          .replace(":alertId", other.alert)
          .replace(":traceId", TRACE)
          .replace(/\/traces$/, "/traces?olderThanDays=0");

      const withIds = routesWithIds({});
      assert.equal(withIds.length, 25, "every route about a thing with an id");

      const state = async () =>
        JSON.stringify([
          await listed(other.browser),
          (await other.browser.send("GET", `/api/projects/${other.project}/keys`)).body,
          (await other.browser.send("GET", `/api/workspaces/${other.workspace}/people`)).body.invites,
          (await pool.query("SELECT user_id, role FROM workspace_members ORDER BY user_id, role")).rows,
          (await pool.query("SELECT project_id, trace_id FROM traces ORDER BY project_id, trace_id")).rows,
          (await other.browser.send("GET", `/api/workspaces/${other.workspace}/shared-runs`)).body.sharedRuns,
          (await other.browser.send("GET", `/api/workspaces/${other.workspace}/alerts`)).body.alerts,
        ]);
      const before = await state();
      for (const who of [asha, dev]) {
        for (const { method, path } of withIds) {
          const refused = await who.send(method, `/api${of(path)}`, method === "POST" ? { name: "mine now" } : undefined);
          assert.deepEqual([refused.status, refused.body.error?.code], [404, "NOT_FOUND"], `${method} ${path}`);
        }
        for (const route of ["/v1/traces", `/v1/traces/${TRACE}`, `/v1/traces/${TRACE}/cassette`, `/v1/diff?base=${TRACE}&head=${TRACE}`]) {
          const refused = await who.send("GET", route, undefined, { [PROJECT_HEADER]: other.project });
          assert.deepEqual([refused.status, refused.body.error?.message], [404, "No project has this id"], route);
        }
        const mine = await listed(who);
        assert.deepEqual(mine.workspaces.map(({ name }) => name), ["Main"]);
        assert.ok(mine.projects.every(({ workspaceId }) => workspaceId === mine.workspaces[0]?.id));
      }
      assert.equal(await state(), before, "and none of it changed anything");

      // The other way round, too: theirs is all the other owner sees.
      const theirs = await listed(other.browser);
      assert.deepEqual(theirs.workspaces, [{ id: other.workspace, name: "Ravi and co", role: "owner" }]);
      assert.deepEqual(theirs.projects.map(({ id }) => id), [other.project]);
      assert.deepEqual((await other.browser.send("GET", `/api/traces/${TRACE}`)).body, { projectId: other.project });
    });

    test("an id of one's own does not open the way to another workspace's", async (t) => {
      const { pool, browser, owner } = await start(t);
      const asha = await owner();
      const other = await otherTeam(pool, browser);
      const mine = await asha.workspace();
      for (const [method, route] of [
        ["DELETE", `${mine}/people/${other.mira}`],
        ["POST", `${mine}/people/${other.mira}/reset-link`],
        ["DELETE", `${mine}/invites/${other.invite}`],
      ] as const) {
        assert.equal((await asha.send(method, route)).status, 404, `${method} ${route}`);
      }
      const people = (await asha.send("GET", `${mine}/people`)).body as unknown as { people: Array<{ name: string }>; invites: unknown[] };
      assert.deepEqual([people.people.map(({ name }) => name), people.invites], [["Asha"], []]);
    });

    test("two workspaces can each have a project of one name, and the command makes keys in the server's own", async (t) => {
      const { pool, browser, owner } = await start(t);
      const asha = await owner();
      const other = await otherTeam(pool, browser);
      const mine = (await listed(asha)).projects.find(({ name }) => name === "default");
      assert.notEqual(mine?.id, other.project);
      const deps = { repository: createApiKeysRepository(pool), generateKey: () => generateApiKey() };
      const issued = await createApiKeyForProject("default", deps);
      assert.deepEqual([issued.projectId, issued.projectCreated], [mine?.id, false]);
      assert.equal((await other.browser.send("POST", `/api/workspaces/${other.workspace}/projects`, { name: "quiz" })).status, 201);
      assert.equal((await createApiKeyForProject("quiz", deps)).projectCreated, true, "the other team's is not this one");
      assert.equal((await asha.send("POST", `${await asha.workspace()}/projects`, { name: "quiz" })).status, 400);
    });

    test("someone in two workspaces: removed from one, they keep the other; and no owner can get in as them", async (t) => {
      const { pool, browser, owner, member } = await start(t);
      const asha = await owner();
      const dev = await member(asha, "Dev");
      const devId = ((await dev.send("GET", "/api/session")).body.user as { id: string }).id;
      const mine = await asha.workspace();
      const other = await otherTeam(pool, browser);
      await inTransaction(pool, (client) => insertMember(client, other.workspace, devId, "member"));
      const both = await listed(dev);
      assert.deepEqual(both.workspaces.map(({ name }) => name), ["Main", "Ravi and co"]);
      assert.equal(both.projects.length, 2);
      const makeKey = async (projectId: string, name: string) =>
        (await dev.send("POST", `/api/projects/${projectId}/keys`, { name })).status;
      assert.deepEqual([await makeKey(both.projects[0]?.id ?? "", "a"), await makeKey(both.projects[1]?.id ?? "", "b")], [201, 201]);
      const devIn = async (who: Browser, workspace: string) =>
        ((await who.send("GET", `${workspace}/people`)).body.people as Array<{ name: string; keys: number }>).find(({ name }) => name === "Dev");
      assert.equal((await devIn(asha, mine))?.keys, 1, "the keys of this workspace");

      // A link that sets Dev's password would let one owner into the other's workspace.
      const link = await asha.send("POST", `${mine}/people/${devId}/reset-link`);
      assert.deepEqual([link.status, link.body.error?.code, link.body.token], [409, "IN_OTHER_WORKSPACES", undefined]);
      assert.equal((await pool.query("SELECT 1 FROM account_links WHERE kind = 'reset'")).rows.length, 0);

      assert.equal((await asha.send("DELETE", `${mine}/people/${devId}?revokeKeys=true`)).status, 204);
      assert.equal(await dev.who(), "Dev", "still signed in");
      assert.deepEqual((await listed(dev)).workspaces.map(({ name }) => name), ["Ravi and co"]);
      const keys = await pool.query<{ name: string; maker: string | null; revoked: boolean }>(
        "SELECT name, former_maker AS maker, revoked_at IS NOT NULL AS revoked FROM api_keys WHERE name IN ('a', 'b') ORDER BY name",
      );
      const inMine = both.projects[0]?.workspaceId === both.workspaces[0]?.id ? "a" : "b";
      for (const key of keys.rows) {
        assert.deepEqual([key.maker, key.revoked], key.name === inMine ? ["Dev", true] : [null, false], key.name);
      }

      // Now the other is the only one: its owner can help with a password, and removing Dev removes the account.
      const theirs = `/api/workspaces/${other.workspace}`;
      assert.equal((await other.browser.send("POST", `${theirs}/people/${devId}/reset-link`)).status, 201);
      const users = await count(pool, "users");
      assert.equal((await other.browser.send("DELETE", `${theirs}/people/${devId}`)).status, 204);
      assert.deepEqual([await dev.who(), await count(pool, "users")], [undefined, users - 1]);
    });

    test("a server from before workspaces keeps its owner, people, projects, keys and invites", async (t) => {
      const admin = new Pool({ connectionString: TEST_DATABASE_URL });
      const database = `reincarn8_accounts_${randomUUID().replaceAll("-", "")}`;
      await admin.query(`CREATE DATABASE ${database}`);
      const url = new URL(TEST_DATABASE_URL ?? "");
      url.pathname = `/${database}`;
      const pool = new Pool({ connectionString: url.href });
      t.after(async () => {
        await pool.end();
        await admin.query(`DROP DATABASE ${database}`);
        await admin.end();
      });
      await pool.query("CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      const { readFileSync } = await import("node:fs");
      for (const { version, filePath } of loadMigrationFiles().filter((file) => file.version < "015")) {
        await pool.query(readFileSync(filePath, "utf8"));
        await pool.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
      }
      await pool.query(`
        INSERT INTO users (name, email, password_hash, role) VALUES ('Asha', 'asha@example.com', 'x', 'owner'), ('Dev', 'dev@example.com', 'x', 'member');
        INSERT INTO projects (name) VALUES ('default'), ('agent');
        INSERT INTO account_links (kind, token_hash, expires_at) VALUES ('invite', '${"a".repeat(64)}', now() + interval '1 day');
        INSERT INTO account_links (kind, token_hash, user_id, expires_at) SELECT 'reset', '${"b".repeat(64)}', id, now() + interval '1 day' FROM users WHERE name = 'Dev'`);

      assert.deepEqual(await runMigrations(url.href), loadMigrationFiles().map(({ version }) => version).filter((version) => version >= "015"));
      const repository = createAccountsRepository(pool);
      assert.equal(await repository.hasOwner(), true);
      const { rows } = await pool.query<{ id: string; name: string }>("SELECT id, name FROM users ORDER BY name");
      for (const [index, role] of (["owner", "member"] as const).entries()) {
        const id = rows[index]?.id ?? "";
        const workspaces = await repository.listWorkspaces(id);
        assert.deepEqual(workspaces.map(({ name, role: is }) => [name, is]), [["Main", role]]);
        assert.deepEqual((await repository.listProjects(id)).map(({ name }) => name), ["agent", "default"]);
      }
      const links = await pool.query("SELECT kind, workspace_id IS NOT NULL AS workspace, user_id IS NOT NULL AS person FROM account_links ORDER BY kind");
      assert.deepEqual(links.rows, [
        { kind: "invite", workspace: true, person: false },
        { kind: "reset", workspace: false, person: true },
      ]);
    });
  },
);
