import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

import { Pool } from "pg";

import { createApp, type V1Deps } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { createApiKeyForProject, findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { createFirstKeyIfNone } from "../src/modules/auth/first-key";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createAccountsRepository, type AccountsRepository } from "../src/modules/accounts/accounts.repo";
import { createAccountsService, createResetToken, createSetupCode } from "../src/modules/accounts/accounts.service";
import { createKeysService } from "../src/modules/accounts/keys.service";
import { createPeopleService } from "../src/modules/accounts/people.service";
import { hashToken } from "../src/modules/accounts/tokens";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

const OWNER = { name: "Asha", email: "asha@example.com", password: "correct horse battery" };

interface Reply {
  status: number;
  body: { user?: { id: string; name: string; email: string; role: string } | null; error?: { code: string; message: string; details?: Array<{ field: string }> } } & Record<string, unknown>;
}

/** One browser: it keeps the session's cookie, as the server sets and clears it. */
class Browser {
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

  async who(): Promise<string | undefined> {
    return (await this.send("GET", "/api/session")).body.user?.name;
  }
}

interface Harness {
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
async function start(t: TestContext): Promise<Harness> {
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
      const { token } = (await owner.send("POST", "/api/invites")).body;
      const joined = browser();
      const form = { token, name, email: `${name.toLowerCase()}@example.com`, password: OWNER.password };
      const made = await joined.send("POST", "/api/join", form);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return joined;
    },
  };
}

const count = async (pool: Pool, table: "users" | "sessions" | "account_links") =>
  Number((await pool.query<{ count: string }>(`SELECT count(*) FROM ${table}`)).rows[0]?.count);

const fieldsOf = (reply: Reply) => reply.body.error?.details?.map(({ field }) => field);

describe(
  "accounts, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL account tests" : false },
  () => {
    test("the first visit makes the owner's account, with a code from the server's log, once", async (t) => {
      const { pool, repository, browser } = await start(t);
      const first = browser();
      assert.deepEqual((await first.send("GET", "/api/session")).body, { user: null, setupNeeded: true });

      // Two starts of the server, so two codes; both work until one is used.
      const [earlier, code] = [await createSetupCode(repository), await createSetupCode(repository)];
      assert.ok(earlier !== null && code !== null);
      for (const wrong of ["guess", `${code}x`, hashToken(code), "a".repeat(43)]) {
        const refused = await first.send("POST", "/api/setup", { ...OWNER, code: wrong });
        assert.deepEqual([refused.status, fieldsOf(refused)], [400, ["code"]]);
      }
      const itsEmail = await first.send("POST", "/api/setup", { ...OWNER, code, password: "Asha@example.com" });
      assert.deepEqual([itsEmail.status, fieldsOf(itsEmail)], [400, ["password"]]);
      assert.equal(await count(pool, "users"), 0);

      const made = await first.send("POST", "/api/setup", { ...OWNER, email: " Asha@Example.com", code });
      assert.equal(made.status, 201);
      const { id, ...user } = made.body.user ?? { id: "" };
      assert.match(id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(user, { name: "Asha", email: "asha@example.com", role: "owner" });
      assert.equal(await first.who(), "Asha");

      const projects = (await first.send("GET", "/api/projects")).body.projects as Array<{ name: string }>;
      assert.deepEqual(projects.map(({ name }) => name), ["default"]);

      // Neither code works any more, and the server prints no other.
      for (const used of [code, earlier]) {
        const again = await browser().send("POST", "/api/setup", { ...OWNER, email: "b@example.com", code: used });
        assert.deepEqual([again.status, again.body.error?.code], [409, "ALREADY_SET_UP"]);
      }
      assert.equal(await createSetupCode(repository), null);
      assert.equal(await count(pool, "account_links"), 0);
      assert.deepEqual((await browser().send("GET", "/api/session")).body, { user: null, setupNeeded: false });

      // Nothing in the database signs in or opens a link by itself.
      const everything = JSON.stringify([
        (await pool.query("SELECT * FROM users")).rows,
        (await pool.query("SELECT * FROM sessions")).rows,
      ]);
      assert.equal(everything.includes(OWNER.password), false);
      assert.equal(everything.includes((first.cookie ?? "").split("=")[1] ?? ""), false);
    });

    test("first visits at once make one owner", async (t) => {
      const { pool, repository, browser } = await start(t);
      const codes = await Promise.all(Array.from({ length: 4 }, () => createSetupCode(repository)));
      const made = await Promise.all(
        [...codes, codes[0]].map((code, i) => browser().send("POST", "/api/setup", { ...OWNER, email: `p${i}@example.com`, code })),
      );
      assert.deepEqual(made.map(({ status }) => status).sort(), [201, 409, 409, 409, 409]);
      assert.deepEqual([await count(pool, "users"), await count(pool, "sessions")], [1, 1]);
    });

    test("signing in and out; a wrong password and an unknown email get one answer", async (t) => {
      const { pool, browser, owner } = await start(t);
      const laptop = await owner();
      const phone = browser();
      const wrong = await phone.send("POST", "/api/sign-in", { email: OWNER.email, password: "not the password" });
      const unknown = await phone.send("POST", "/api/sign-in", { email: "nobody@example.com", password: OWNER.password });
      assert.equal(wrong.status, 401);
      assert.deepEqual(wrong, unknown);
      assert.equal(phone.cookie, undefined);

      assert.equal((await phone.send("POST", "/api/sign-in", { email: "ASHA@example.com ", password: OWNER.password })).status, 200);
      assert.deepEqual([await phone.who(), await laptop.who()], ["Asha", "Asha"]);

      // Signing in again replaces this browser's session, and leaves the other's.
      const old = phone.cookie;
      await phone.send("POST", "/api/sign-in", { email: OWNER.email, password: OWNER.password });
      assert.notEqual(phone.cookie, old);
      assert.equal(await count(pool, "sessions"), 2);

      const held = phone.cookie;
      assert.equal((await phone.send("POST", "/api/sign-out")).status, 204);
      assert.equal(phone.cookie, undefined);
      phone.cookie = held;
      assert.equal(await phone.who(), undefined, "the server ended it, not only the browser");
      assert.equal(await laptop.who(), "Asha");

      await phone.send("POST", "/api/sign-in", { email: OWNER.email, password: OWNER.password });
      assert.equal((await laptop.send("POST", "/api/sign-out-everywhere")).status, 204);
      assert.deepEqual([await phone.who(), await laptop.who(), await count(pool, "sessions")], [undefined, undefined, 0]);
    });

    test("a session ends after 30 days, and the next sign-in clears it away", async (t) => {
      const { pool, browser, owner } = await start(t);
      const laptop = await owner();
      const { rows } = await pool.query<{ days: number }>(
        "SELECT extract(epoch FROM expires_at - created_at)::float8 / 86400 AS days FROM sessions",
      );
      assert.equal(rows[0]?.days, 30);
      await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
      const read = await laptop.send("GET", "/v1/traces", undefined, { "x-reincarn8-project": randomUUID() });
      assert.deepEqual([read.status, read.body.error?.message], [401, "Your session has ended; sign in again"]);
      assert.equal(await laptop.who(), undefined);
      await browser().send("POST", "/api/sign-in", { email: OWNER.email, password: OWNER.password });
      assert.equal(await count(pool, "sessions"), 1);
    });

    test("without a session, nothing of an account can be read or changed", async (t) => {
      const { browser, owner } = await start(t);
      await owner();
      const stranger = browser();
      for (const [method, route, body] of [
        ["GET", "/api/projects", undefined],
        ["POST", "/api/projects", { name: "x" }],
        ["GET", `/api/traces/${"a".repeat(32)}`, undefined],
        ["GET", "/api/account", undefined],
        ["GET", `/api/projects/${randomUUID()}/keys`, undefined],
        ["POST", `/api/projects/${randomUUID()}/keys`, { name: "x" }],
        ["DELETE", `/api/keys/${randomUUID()}`, undefined],
        ["GET", "/api/people", undefined],
        ["DELETE", `/api/people/${randomUUID()}`, undefined],
        ["POST", `/api/people/${randomUUID()}/reset-link`, undefined],
        ["POST", "/api/invites", undefined],
        ["DELETE", `/api/invites/${randomUUID()}`, undefined],
        ["PATCH", "/api/account", { name: "X", email: "x@example.com" }],
        ["POST", "/api/account/password", { currentPassword: OWNER.password, newPassword: "another password" }],
        ["POST", "/api/sign-out-everywhere", undefined],
      ] as const) {
        const reply = await stranger.send(method, route, body);
        assert.deepEqual([reply.status, reply.body.error?.message], [401, "Sign in first"], route);
      }
    });

    test("changing name and email: another account's email is refused", async (t) => {
      const { pool, browser, owner } = await start(t);
      const laptop = await owner();
      await pool.query("INSERT INTO users (name, email, password_hash, role) VALUES ('Ravi', 'ravi@example.com', 'x', 'member')");
      const taken = await laptop.send("PATCH", "/api/account", { name: "Asha S", email: "Ravi@example.com" });
      assert.deepEqual([taken.status, fieldsOf(taken)], [400, ["email"]]);
      assert.equal(await laptop.who(), "Asha");
      const changed = await laptop.send("PATCH", "/api/account", { name: "Asha S", email: "as@example.com" });
      assert.deepEqual([changed.status, changed.body.user?.name, changed.body.user?.email], [200, "Asha S", "as@example.com"]);
      const role = await laptop.send("PATCH", "/api/account", { name: "Asha S", email: "as@example.com", role: "owner" });
      assert.equal(role.status, 400, "a role cannot be set here");
      assert.equal((await browser().send("POST", "/api/sign-in", { email: "as@example.com", password: OWNER.password })).status, 200);
    });

    test("a new password ends every other session and reset link, and this browser stays signed in", async (t) => {
      const { pool, repository, browser, owner } = await start(t);
      const laptop = await owner();
      const phone = browser();
      await phone.send("POST", "/api/sign-in", { email: OWNER.email, password: OWNER.password });
      await createResetToken(repository, OWNER.email);

      const newPassword = "a much better one";
      const change = (form: object) => laptop.send("POST", "/api/account/password", form);
      const wrong = await change({ currentPassword: "not it at all", newPassword });
      assert.deepEqual([wrong.status, fieldsOf(wrong)], [400, ["currentPassword"]]);
      const short = await change({ currentPassword: OWNER.password, newPassword: "short" });
      assert.deepEqual([short.status, fieldsOf(short)], [400, ["newPassword"]]);
      assert.equal(await phone.who(), "Asha");

      assert.equal((await change({ currentPassword: OWNER.password, newPassword })).status, 204);
      assert.deepEqual([await laptop.who(), await phone.who(), await count(pool, "account_links")], ["Asha", undefined, 0]);
      assert.equal((await phone.send("POST", "/api/sign-in", { email: OWNER.email, password: OWNER.password })).status, 401);
      assert.equal((await phone.send("POST", "/api/sign-in", { email: OWNER.email, password: newPassword })).status, 200);
    });

    test("a sign-in checked against the old password cannot finish after the password changed", async (t) => {
      const { pool, repository, owner } = await start(t);
      await owner();
      const account = await repository.findCredentials(OWNER.email);
      assert.ok(account !== null);
      const session = { tokenHash: hashToken("late"), ttlMs: 60_000 };

      // The change is under way when the sign-in gets to its last step.
      const change = await pool.connect();
      try {
        await change.query("BEGIN");
        await change.query("UPDATE users SET password_hash = 'new' WHERE id = $1", [account.id]);
        const late = repository.addSession(account.id, account.passwordHash, session);
        await new Promise((resolve) => setTimeout(resolve, 150));
        await change.query("DELETE FROM sessions WHERE user_id = $1", [account.id]);
        await change.query("COMMIT");
        assert.equal(await late, null);
      } finally {
        change.release();
      }
      assert.equal(await count(pool, "sessions"), 0);
    });

    test("npm run users:reset prints a link that sets a new password once, within the hour", async (t) => {
      const { databaseUrl, pool, repository, browser, owner } = await start(t);
      const laptop = await owner();
      const reset = async (...args: string[]) => {
        const child = spawn(process.execPath, ["--import", "tsx", path.join("src", "scripts", "reset-password.ts"), ...args], {
          cwd: path.join(__dirname, ".."),
          env: { ...process.env, DATABASE_URL: databaseUrl, HOST: "0.0.0.0", PORT: "4100" },
        });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
        const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
        return { code, output };
      };
      const [made, unknown, bare] = await Promise.all([
        reset("--email", "Asha@example.com"),
        reset("--email", "nobody@example.com"),
        reset(),
      ]);
      assert.deepEqual([unknown.code, unknown.output.trim()], [1, "No account on this server has the email nobody@example.com."]);
      assert.deepEqual([bare.code, bare.output.trim()], [1, "Usage: npm run users:reset -- --email asha@example.com"]);
      assert.equal(made.code, 0, made.output);
      const token = /^ {2}http:\/\/localhost:4100\/reset#([A-Za-z0-9_-]{43})$/m.exec(made.output)?.[1] ?? "";
      assert.notEqual(token, "", made.output);

      const phone = browser();
      const works = async (link: string) => (await phone.send("POST", "/api/reset/check", { token: link })).body.works;
      assert.deepEqual([await works(token), await works("x".repeat(43)), await works("x")], [true, false, false]);
      const password = "back in at last";
      const short = await phone.send("POST", "/api/reset", { token, password: "short" });
      assert.deepEqual([short.status, fieldsOf(short), await works(token)], [400, ["password"], true]);

      const both = await Promise.all([1, 2].map(() => browser().send("POST", "/api/reset", { token, password })));
      assert.deepEqual(both.map(({ status }) => status).sort(), [200, 404]);
      assert.equal(await laptop.who(), undefined, "every session from before has ended");
      assert.equal(await works(token), false);
      assert.equal((await phone.send("POST", "/api/sign-in", { email: OWNER.email, password })).status, 200);

      const late = await createResetToken(repository, OWNER.email);
      const { rows } = await pool.query<{ minutes: number }>(
        "SELECT extract(epoch FROM expires_at - created_at)::float8 / 60 AS minutes FROM account_links",
      );
      assert.equal(rows[0]?.minutes, 60);
      await pool.query("UPDATE account_links SET expires_at = now()");
      const expired = await phone.send("POST", "/api/reset", { token: late?.token, password: "one more password" });
      assert.deepEqual([expired.status, expired.body.error?.code], [404, "NOT_FOUND"]);
      assert.equal(await works(late?.token ?? ""), false);
      // Also when it runs out between the check and the change.
      const session = { tokenHash: hashToken("late"), ttlMs: 60_000 };
      assert.equal(await repository.resetPassword(hashToken(late?.token ?? ""), "hash", session), null);
      assert.equal(await phone.who(), "Asha");
    });

    test("resets and a password change at once: one wins, the rest are told so", async (t) => {
      const { pool, repository, browser, owner } = await start(t);
      const laptop = await owner();
      for (let round = 0; round < 3; round++) {
        const links = await Promise.all(Array.from({ length: 5 }, () => createResetToken(repository, OWNER.email)));
        const [change, ...resets] = await Promise.all([
          laptop.send("POST", "/api/account/password", { currentPassword: OWNER.password, newPassword: "changed at once" }),
          ...links.map((link) => browser().send("POST", "/api/reset", { token: link?.token, password: OWNER.password })),
        ]);
        const statuses = resets.map(({ status }) => status);
        assert.ok(statuses.every((status) => status === 200 || status === 404), statuses.join());
        assert.ok(statuses.filter((status) => status === 200).length <= 1, statuses.join());
        assert.ok([204, 400, 401].includes(change.status), String(change.status));
        assert.equal(statuses.includes(200) || change.status === 204, true, "someone won");
        assert.equal(await count(pool, "account_links"), 0);
        // Back to the first password, and one session.
        const again = await createResetToken(repository, OWNER.email);
        assert.equal((await laptop.send("POST", "/api/reset", { token: again?.token, password: OWNER.password })).status, 200);
      }
    });

    test("a setup link cannot set a password, nor a reset link make an account", async (t) => {
      const { repository, browser, owner } = await start(t);
      const code = await createSetupCode(repository);
      assert.equal((await browser().send("POST", "/api/reset/check", { token: code })).body.works, false);
      assert.equal((await browser().send("POST", "/api/reset", { token: code, password: OWNER.password })).status, 404);
      const session = { tokenHash: hashToken("x"), ttlMs: 60_000 };
      assert.equal(await repository.resetPassword(hashToken(code ?? ""), "hash", session), null);
      await owner();
      const reset = await createResetToken(repository, OWNER.email);
      assert.equal((await browser().send("POST", "/api/setup", { ...OWNER, email: "b@example.com", code: reset?.token })).status, 409);
    });

    test("a session reads every project on the server, by its id, and is seen doing so", async (t) => {
      const { pool, owner } = await start(t);
      const laptop = await owner();
      const added = await pool.query<{ id: string }>("INSERT INTO projects (name) VALUES ('agent') RETURNING id");
      const projects = (await laptop.send("GET", "/api/projects")).body.projects as Array<{ id: string; name: string }>;
      assert.deepEqual(projects.map(({ name }) => name), ["agent", "default"]);
      await pool.query("UPDATE users SET last_seen_at = now() - interval '1 hour'");
      await pool.query("UPDATE sessions SET last_used_at = now() - interval '1 hour'");
      const read = await laptop.send("GET", "/v1/traces", undefined, { "x-reincarn8-project": added.rows[0]?.id ?? "" });
      assert.deepEqual([read.status, read.body.projectId], [200, added.rows[0]?.id]);
      const gone = await laptop.send("GET", "/v1/traces", undefined, { "x-reincarn8-project": randomUUID() });
      assert.equal(gone.status, 404);
      const seen = await pool.query<{ lately: boolean }>("SELECT last_seen_at > now() - interval '1 minute' AS lately FROM users");
      assert.equal(seen.rows[0]?.lately, true);
    });

    test("a project can be made, once per name, and says when its newest run started; a run is found in any of them", async (t) => {
      const { pool, owner, member } = await start(t);
      const laptop = await owner();
      const phone = await member(laptop, "Dev");
      const made = await phone.send("POST", "/api/projects", { name: " quiz-agent " });
      const project = made.body.project as { id: string; name: string; lastRunAt: string | null };
      assert.deepEqual([made.status, project.name, project.lastRunAt], [201, "quiz-agent", null]);
      const twice = await laptop.send("POST", "/api/projects", { name: "quiz-agent" });
      assert.deepEqual([twice.status, fieldsOf(twice)], [400, ["name"]]);
      assert.deepEqual(fieldsOf(await laptop.send("POST", "/api/projects", { name: "  " })), ["name"]);

      const listed = async () => (await laptop.send("GET", "/api/projects")).body.projects as Array<{ id: string; name: string; lastRunAt: string | null }>;
      const other = (await listed()).find(({ name }) => name === "default")?.id ?? "";
      const [shared, late] = ["a".repeat(32), "b".repeat(32)];
      const addTrace = (projectId: string, traceId: string, startedAt: string) =>
        pool.query(
          `INSERT INTO traces (project_id, trace_id, status, started_at, ended_at, span_count, error_count, updated_at)
           VALUES ($1, $2, 'ok', $3, $3, 1, 0, $3)`,
          [projectId, traceId, startedAt],
        );
      await addTrace(project.id, shared, "2026-01-02T00:00:00Z");
      await addTrace(project.id, late, "2026-01-03T00:00:00Z");
      await addTrace(other, shared, "2026-01-01T00:00:00Z");
      assert.deepEqual(
        (await listed()).map(({ name, lastRunAt }) => [name, lastRunAt]),
        [["default", "2026-01-01T00:00:00.000Z"], ["quiz-agent", "2026-01-03T00:00:00.000Z"]],
      );

      const find = (traceId: string) => laptop.send("GET", `/api/traces/${traceId}`);
      assert.deepEqual((await find(late)).body, { projectId: project.id });
      assert.deepEqual((await find(shared)).body, { projectId: project.id }, "in two projects: where it was stored last");
      for (const missing of ["c".repeat(32), "not-a-trace"]) {
        assert.equal((await find(missing)).status, 404);
      }
    });

    test("Your account shows how many other browsers are signed in, and when one was last used", async (t) => {
      const { pool, browser, owner } = await start(t);
      const laptop = await owner();
      const others = async () => (await laptop.send("GET", "/api/account")).body.otherSessions;
      assert.deepEqual(await others(), { count: 0, lastUsedAt: null });
      const phone = browser();
      await phone.send("POST", "/api/sign-in", { email: OWNER.email, password: OWNER.password });
      await pool.query("UPDATE sessions SET last_used_at = '2026-01-02T03:04:05Z' WHERE token_hash = $1", [
        hashToken((phone.cookie ?? "").split("=")[1] ?? ""),
      ]);
      assert.deepEqual(await others(), { count: 1, lastUsedAt: "2026-01-02T03:04:05.000Z" });
      await pool.query("UPDATE sessions SET expires_at = now() WHERE last_used_at < '2026-02-01'");
      assert.deepEqual(await others(), { count: 0, lastUsedAt: null });
    });

    test("a key made in Settings is shown once, works for its project, and stops when it is revoked", async (t) => {
      const { pool, browser, owner } = await start(t);
      const apiKeys = { repository: createApiKeysRepository(pool), generateKey: () => generateApiKey() };
      await createFirstKeyIfNone(pool);
      const laptop = await owner();
      const project = ((await laptop.send("GET", "/api/projects")).body.projects as Array<{ id: string }>)[0]?.id ?? "";
      const route = `/api/projects/${project}/keys`;
      const list = async () => (await laptop.send("GET", route)).body.keys as Array<Record<string, unknown>>;

      const made = await laptop.send("POST", route, { name: " github-ci " });
      assert.equal(made.status, 201);
      const { key, listed } = made.body as { key: string; listed: Record<string, unknown> };
      assert.match(key, /^at_[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(
        { ...listed, id: "", createdAt: "" },
        { id: "", name: "github-ci", prefix: key.slice(0, 11), madeBy: "Asha", createdAt: "", lastUsedAt: null, canRevoke: true },
      );
      await createApiKeyForProject("default", apiKeys);
      await createApiKeyForProject("another", apiKeys, "elsewhere");
      assert.deepEqual(
        (await list()).map(({ name, madeBy }) => [name, madeBy]),
        [[null, null], ["github-ci", "Asha"], ["first key", null]],
        "newest first, and only this project's",
      );
      assert.equal(JSON.stringify(await list()).includes(key), false);

      // An agent's request with it.
      const read = () => browser().send("GET", "/v1/traces", undefined, { authorization: `Bearer ${key}` });
      const answers = await Promise.all([read(), read(), read()]);
      assert.deepEqual(answers.map(({ status, body }) => [status, body.projectId]), Array(3).fill([200, project]));
      const used = (await list()).find(({ id }) => id === listed.id)?.lastUsedAt;
      assert.ok(typeof used === "string" && Date.now() - Date.parse(used) < 60_000, String(used));
      await read();
      assert.equal((await list()).find(({ id }) => id === listed.id)?.lastUsedAt, used, "written once a minute");

      assert.equal((await laptop.send("DELETE", `/api/keys/${String(listed.id)}`)).status, 204);
      assert.equal((await read()).status, 401);
      assert.equal((await laptop.send("DELETE", `/api/keys/${String(listed.id)}`)).status, 404);
      assert.equal((await list()).length, 2);

      for (const [target, body, status] of [
        [route, { name: " " }, 400],
        [route, { name: "a", project: "x" }, 400],
        [`/api/projects/${randomUUID()}/keys`, { name: "a" }, 404],
        ["/api/projects/default/keys", { name: "a" }, 404],
      ] as const) {
        assert.equal((await laptop.send("POST", target, body)).status, status, target);
      }
      assert.equal((await laptop.send("DELETE", "/api/keys/not-an-id")).status, 404);
    });

    test("a member makes and revokes their own keys, an owner every key, and removing a member keeps theirs", async (t) => {
      const { pool, browser, owner, member } = await start(t);
      const asha = await owner();
      const dev = await member(asha, "Dev");
      const route = `/api/projects/${((await dev.send("GET", "/api/projects")).body.projects as Array<{ id: string }>)[0]?.id}/keys`;
      const make = async (who: Browser, name: string) =>
        (await who.send("POST", route, { name })).body as unknown as { key: string; listed: { id: string } };
      const ashas = await make(asha, "laptop");
      const devs = [await make(dev, "dev-laptop"), await make(dev, "dev-ci")] as const;
      const listed = async (who: Browser) =>
        ((await who.send("GET", route)).body.keys as Array<Record<string, unknown>>).map((key) => [key.name, key.madeBy, key.canRevoke]);
      assert.deepEqual(await listed(dev), [["dev-ci", "Dev", true], ["dev-laptop", "Dev", true], ["laptop", "Asha", false]]);
      assert.deepEqual((await listed(asha)).map((row) => row[2]), [true, true, true]);

      assert.equal((await dev.send("DELETE", `/api/keys/${ashas.listed.id}`)).status, 404);
      assert.equal((await dev.send("DELETE", `/api/keys/${devs[1].listed.id}`)).status, 204);

      const people = (await asha.send("GET", "/api/people")).body.people as Array<{ id: string; name: string }>;
      const devId = people.find(({ name }) => name === "Dev")?.id ?? "";
      await createResetToken(createAccountsRepository(pool), "dev@example.com");
      assert.equal((await asha.send("DELETE", `/api/people/${devId}`)).status, 204);
      assert.equal(await dev.who(), undefined, "signed out at once");
      assert.equal((await browser().send("POST", "/api/sign-in", { email: "dev@example.com", password: OWNER.password })).status, 401);
      assert.deepEqual([await count(pool, "users"), await count(pool, "sessions"), await count(pool, "account_links")], [1, 1, 0]);

      // Their key goes on working, and the owner can still tell whose it was, and end it.
      const read = () => browser().send("GET", "/v1/traces", undefined, { authorization: `Bearer ${devs[0].key}` });
      assert.equal((await read()).status, 200);
      assert.deepEqual(await listed(asha), [["dev-laptop", "Dev", true], ["laptop", "Asha", true]]);
      assert.equal((await asha.send("DELETE", `/api/keys/${devs[0].listed.id}`)).status, 204);
      assert.equal((await read()).status, 401);
    });

    test("removing a member can revoke the keys they made, in every project, and nobody else's", async (t) => {
      const { pool, browser, owner, member } = await start(t);
      const asha = await owner();
      const dev = await member(asha, "Dev");
      const first = ((await dev.send("GET", "/api/projects")).body.projects as Array<{ id: string }>)[0]?.id;
      const second = ((await dev.send("POST", "/api/projects", { name: "second" })).body.project as { id: string }).id;
      const make = async (who: Browser, project: string | undefined, name: string) =>
        (await who.send("POST", `/api/projects/${project}/keys`, { name })).body as unknown as { key: string; listed: { id: string } };
      const devs = [await make(dev, first, "one"), await make(dev, second, "two"), await make(dev, first, "old")] as const;
      const ashas = await make(asha, first, "laptop");
      await dev.send("DELETE", `/api/keys/${devs[2].listed.id}`);
      const revokedAt = async () =>
        (await pool.query<{ at: Date }>("SELECT revoked_at AS at FROM api_keys WHERE id = $1", [devs[2].listed.id])).rows[0]?.at.getTime();
      const before = await revokedAt();

      const people = (await asha.send("GET", "/api/people")).body.people as Array<{ id: string; name: string; keys: number }>;
      assert.deepEqual(people.map(({ name, keys }) => [name, keys]), [["Asha", 1], ["Dev", 2]], "those that work");
      const route = `/api/people/${people[1]?.id}`;
      for (const query of ["?revokeKeys=yes", "?revokeKeys=", "?revokeKeys=true&revokeKeys=true"]) {
        const refused = await asha.send("DELETE", route + query);
        assert.deepEqual([refused.status, fieldsOf(refused)], [400, ["revokeKeys"]], query);
      }
      const statusOf = async ({ key }: { key: string }) =>
        (await browser().send("GET", "/v1/traces", undefined, { authorization: `Bearer ${key}` })).status;
      assert.deepEqual([await statusOf(devs[0]), await statusOf(devs[1]), await dev.who()], [200, 200, "Dev"], "refused: nothing happened");

      assert.equal((await asha.send("DELETE", `${route}?revokeKeys=true`)).status, 204);
      assert.equal(await dev.who(), undefined);
      assert.deepEqual([await statusOf(devs[0]), await statusOf(devs[1]), await statusOf(ashas)], [401, 401, 200]);
      assert.equal(await revokedAt(), before, "a key revoked before keeps its time");
    });

    test("an invite makes one member's account, once, within 7 days", async (t) => {
      const { pool, browser, owner } = await start(t);
      const asha = await owner();
      const invite = async () => (await asha.send("POST", "/api/invites")).body as unknown as { token: string; expiresAt: string };
      const { token, expiresAt } = await invite();
      assert.ok(Math.abs(Date.parse(expiresAt) - Date.now() - 7 * 86_400_000) < 60_000);
      const listed = (await asha.send("GET", "/api/people")).body;
      assert.equal(JSON.stringify(listed).includes(token), false);
      assert.equal((listed.invites as unknown[]).length, 1);

      const dev = browser();
      const invitedBy = async (link: string) => (await dev.send("POST", "/api/join/check", { token: link })).body.invitedBy;
      assert.deepEqual([await invitedBy(token), await invitedBy("x".repeat(43))], ["Asha", null]);
      const form = { token, name: "Dev", email: "dev@example.com", password: OWNER.password };
      const taken = await dev.send("POST", "/api/join", { ...form, email: OWNER.email });
      assert.deepEqual([taken.status, fieldsOf(taken)], [400, ["email"]]);
      const itsEmail = await dev.send("POST", "/api/join", { ...form, password: form.email });
      assert.deepEqual([itsEmail.status, fieldsOf(itsEmail)], [400, ["password"]]);
      assert.equal((await dev.send("POST", "/api/join", { ...form, role: "owner" })).status, 400);
      assert.equal(await invitedBy(token), "Asha", "a form that is wrong does not use the invite up");

      const both = await Promise.all([
        dev.send("POST", "/api/join", form),
        browser().send("POST", "/api/join", { ...form, email: "someone@example.com" }),
      ]);
      assert.deepEqual(both.map(({ status }) => status).sort(), [201, 404]);
      assert.equal(both.find(({ status }) => status === 201)?.body.user?.role, "member");
      assert.deepEqual([await count(pool, "users"), await invitedBy(token)], [2, null]);

      // Cancelled, and too old.
      const cancelled = await invite();
      const id = ((await asha.send("GET", "/api/people")).body.invites as Array<{ id: string }>)[0]?.id;
      assert.equal((await asha.send("DELETE", `/api/invites/${id}`)).status, 204);
      assert.equal((await asha.send("DELETE", `/api/invites/${id}`)).status, 404);
      const old = await invite();
      await pool.query("UPDATE account_links SET expires_at = now()");
      for (const { token: ended } of [cancelled, old]) {
        assert.equal(await invitedBy(ended), null);
        assert.equal((await browser().send("POST", "/api/join", { ...form, token: ended, email: "late@example.com" })).status, 404);
      }
      assert.deepEqual((await asha.send("GET", "/api/people")).body.invites, []);
    });

    test("people are the owner's to manage: a member can do none of it, and the owner cannot be removed", async (t) => {
      const { pool, browser, owner, member } = await start(t);
      const asha = await owner();
      const dev = await member(asha, "Dev");
      const people = (await asha.send("GET", "/api/people")).body.people as Array<Record<string, string>>;
      assert.deepEqual(people.map(({ name, email, role }) => [name, email, role]), [
        ["Asha", "asha@example.com", "owner"],
        ["Dev", "dev@example.com", "member"],
      ]);
      assert.ok(people.every(({ lastSeenAt }) => Date.now() - Date.parse(lastSeenAt ?? "") < 60_000));
      const [ashaId, devId] = people.map(({ id }) => id);
      await asha.send("POST", "/api/invites");
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM account_links WHERE kind = 'invite'");

      for (const [method, route] of [
        ["GET", "/api/people"],
        ["POST", "/api/invites"],
        ["DELETE", `/api/invites/${rows[0]?.id}`],
        ["POST", `/api/people/${devId}/reset-link`],
        ["DELETE", `/api/people/${ashaId}`],
        ["DELETE", `/api/people/${devId}`],
      ] as const) {
        const refused = await dev.send(method, route);
        assert.deepEqual([refused.status, refused.body.error?.code], [403, "FORBIDDEN"], `${method} ${route}`);
      }
      for (const route of [`/api/people/${ashaId}`, `/api/people/${randomUUID()}`, "/api/people/x"]) {
        assert.equal((await asha.send("DELETE", route)).status, 404, route);
      }
      assert.equal((await asha.send("POST", `/api/people/${ashaId}/reset-link`)).status, 404);
      assert.equal(await count(pool, "users"), 2);

      const link = (await asha.send("POST", `/api/people/${devId}/reset-link`)).body as { token?: string };
      const phone = browser();
      const reset = await phone.send("POST", "/api/reset", { token: link.token, password: "a new one for Dev" });
      assert.deepEqual([reset.status, reset.body.user?.name], [200, "Dev"]);
      assert.equal(await dev.who(), undefined, "the browser from before is signed out");
      assert.equal(await asha.who(), "Asha");
    });
  },
);
