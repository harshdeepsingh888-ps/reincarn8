import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

import { Pool } from "pg";

import { createApp, type V1Deps } from "../../src/app";
import { runMigrations } from "../../src/config/migrate";
import { createApiKeysRepository } from "../../src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../../src/modules/auth/api-keys.service";
import { createAccountsRepository, type AccountsRepository } from "../../src/modules/accounts/accounts.repo";
import { createAccountsService, createSetupCode } from "../../src/modules/accounts/accounts.service";
import { createKeysService } from "../../src/modules/accounts/keys.service";
import { createPeopleService } from "../../src/modules/accounts/people.service";

/** For the tests of accounts on PostgreSQL: a server on a database of its own, and browsers that use it. */

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

export const OWNER = { name: "Asha", email: "asha@example.com", password: "correct horse battery" };

export interface Reply {
  status: number;
  body: { user?: { id: string; name: string; email: string } | null; error?: { code: string; message: string; details?: Array<{ field: string }> } } & Record<string, unknown>;
}

/** One browser: it keeps the session's cookie, as the server sets and clears it. */
export class Browser {
  cookie: string | undefined;
  constructor(private readonly url: string) {}

  async send(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const response = await fetch(`${this.url}${route}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.cookie === undefined ? {} : { cookie: this.cookie }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const set of response.headers.getSetCookie()) {
      const pair = set.split(";")[0] ?? "";
      this.cookie = pair.endsWith("=") ? undefined : pair;
    }
    const text = await response.text();
    return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Reply["body"]) };
  }

  /** Under which the routes about the person's workspace are: their own, or the one they are in. */
  async workspace(): Promise<string> {
    const { workspaces } = (await this.send("GET", "/api/workspaces")).body as unknown as { workspaces: Array<{ id: string }> };
    return `/api/workspaces/${workspaces[0]?.id}`;
  }

  async who(): Promise<string | undefined> {
    return (await this.send("GET", "/api/session")).body.user?.name;
  }
}

export interface Harness {
  databaseUrl: string;
  pool: Pool;
  repository: AccountsRepository;
  browser: () => Browser;
  /** With the owner's account made. */
  owner: () => Promise<Browser>;
  /** With a member's account made, from an invite of `owner`'s. */
  member: (owner: Browser, name: string) => Promise<Browser>;
}

/** The app on a database of its own: whether a server has an account at all is the whole database's. */
export async function start(t: TestContext): Promise<Harness> {
  const admin = new Pool({ connectionString: TEST_DATABASE_URL });
  const database = `reincarn8_accounts_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${database}`);
  const databaseUrl = new URL(TEST_DATABASE_URL ?? "");
  databaseUrl.pathname = `/${database}`;
  const pool = new Pool({ connectionString: databaseUrl.href });
  await runMigrations(databaseUrl.href);

  const repository = createAccountsRepository(pool);
  const apiKeys = { repository: createApiKeysRepository(pool) };
  const v1 = {
    findProjectIdByApiKey: (key: string) => findProjectIdByApiKey(key, apiKeys),
    listTraces: async (projectId: string) => ({ traces: [], nextCursor: null, projectId }),
    ingestMaxBodyBytes: 100_000,
  } as unknown as V1Deps;
  const app = createApp({
    v1,
    accounts: {
      accounts: createAccountsService(repository),
      keys: createKeysService(pool),
      people: createPeopleService(pool),
      signInLimits: { wrongPerMinute: 100 },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await pool.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  });
  const browser = () => new Browser(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return {
    databaseUrl: databaseUrl.href,
    pool,
    repository,
    browser,
    owner: async () => {
      const first = browser();
      const made = await first.send("POST", "/api/setup", { ...OWNER, code: await createSetupCode(repository) });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return first;
    },
    member: async (owner, name) => {
      const { token } = (await owner.send("POST", `${await owner.workspace()}/invites`)).body;
      const joined = browser();
      const form = { token, name, email: `${name.toLowerCase()}@example.com`, password: OWNER.password };
      const made = await joined.send("POST", "/api/join", form);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return joined;
    },
  };
}

export const count = async (pool: Pool, table: "users" | "sessions" | "account_links") =>
  Number((await pool.query<{ count: string }>(`SELECT count(*) FROM ${table}`)).rows[0]?.count);

export const fieldsOf = (reply: Reply) => reply.body.error?.details?.map(({ field }) => field);
