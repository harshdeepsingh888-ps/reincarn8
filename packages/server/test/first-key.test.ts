import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

import { Pool } from "pg";

import { runMigrations } from "../src/config/migrate";
import { revokeApiKeys, createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { createApiKeyForProject, findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createAccountsRepository } from "../src/modules/accounts/accounts.repo";
import { createAccountsService } from "../src/modules/accounts/accounts.service";
import { setupLinkMessage } from "../src/modules/accounts/setup-link";
import {
  browserOrigin,
  createFirstKeyIfNone,
  describeFirstKeyError,
  FIRST_KEY_PROJECT,
  firstKeyMessage,
  parseFirstKeySetting,
} from "../src/modules/auth/first-key";

const KEY = "at_0123456789abcdef0123456789abcdef";

test("REINCARN8_FIRST_KEY: on unless off; anything else is a startup error", () => {
  for (const value of [undefined, "", " ", "on", "ON"]) {
    assert.equal(parseFirstKeySetting(value), true, String(value));
  }
  for (const value of ["off", "OFF", " off "]) {
    assert.equal(parseFirstKeySetting(value), false, value);
  }
  for (const value of ["0", "false", "no", "of"]) {
    assert.throws(() => parseFirstKeySetting(value), /REINCARN8_FIRST_KEY must be "on" or "off"/);
  }
});

test("the browser origin: localhost for 127.0.0.1, 0.0.0.0 and ::; other hosts as they are, IPv6 in brackets", () => {
  assert.equal(browserOrigin("127.0.0.1", 4000).href, "http://localhost:4000/");
  assert.equal(browserOrigin("0.0.0.0", 4000).href, "http://localhost:4000/");
  assert.equal(browserOrigin("::", 4100).href, "http://localhost:4100/");
  assert.equal(browserOrigin("::1", 4000).href, "http://[::1]:4000/");
  assert.equal(browserOrigin("fd00::5", 4000).href, "http://[fd00::5]:4000/");
  assert.equal(browserOrigin("reincarn8.internal", 4000).href, "http://reincarn8.internal:4000/");
  assert.equal(browserOrigin("10.0.0.7", 8080).href, "http://10.0.0.7:8080/");
});

test("the first-key lines: the key, then the connect link when the UI is served", () => {
  assert.deepEqual(firstKeyMessage(KEY, "0.0.0.0", 4000, true), [
    `Reincarn8: your first API key (shown once, save it now): ${KEY}`,
    `Open the UI already connected: http://localhost:4000/connect#key=${KEY}`,
  ]);
  assert.deepEqual(firstKeyMessage(KEY, "::1", 4000, true)[1], `Open the UI already connected: http://[::1]:4000/connect#key=${KEY}`);
  assert.deepEqual(firstKeyMessage(KEY, "127.0.0.1", 4000, false), [
    `Reincarn8: your first API key (shown once, save it now): ${KEY}`,
  ]);
});

test("the account's lines: its page, the code in the fragment, and what to do at another address", () => {
  assert.deepEqual(setupLinkMessage("C0de-_", "0.0.0.0", 4100), [
    "Create your account on this server: http://localhost:4100/create-account#C0de-_",
    "(It works once, for 7 days. If you open Reincarn8 at another address, put that address in front of /create-account.)",
  ]);
});

test("a failed check says what to do, with the error's message only", () => {
  const missing = Object.assign(new Error('relation "api_keys" does not exist'), { code: "42P01" });
  assert.match(describeFirstKeyError(missing), /no api_keys table yet\. Run the migrations/);
  // The root script that runs them.
  assert.match(describeFirstKeyError(missing), /\(npm run db:migrate, or MIGRATE_ON_START=1\)/);
  assert.equal(
    describeFirstKeyError(new Error("connect ECONNREFUSED 127.0.0.1:5432")),
    "Reincarn8: could not check for a first API key: connect ECONNREFUSED 127.0.0.1:5432. Create one with npm run keys:create.",
  );
});

// --- On PostgreSQL ---

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

/**
 * A database of its own, migrated: the shared test database always holds
 * other tests' keys. Dropped without FORCE (see rename-migration.integration.test.ts).
 */
async function emptyDatabase(t: TestContext): Promise<{ url: string; pool: () => Pool }> {
  const admin = new Pool({ connectionString: TEST_DATABASE_URL });
  const database = `reincarn8_first_key_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${database}`);
  const url = new URL(TEST_DATABASE_URL ?? "");
  url.pathname = `/${database}`;
  const pools: Pool[] = [];
  // One hook: the pools end before the database is dropped.
  t.after(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
    await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  });
  await runMigrations(url.href);
  return {
    url: url.href,
    pool: () => {
      const pool = new Pool({ connectionString: url.href });
      pools.push(pool);
      return pool;
    },
  };
}

const keyCount = async (pool: Pool) =>
  Number((await pool.query<{ count: string }>("SELECT count(*) FROM api_keys")).rows[0]?.count);

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A whole API key: "at_" and 43 base64url characters. */
const WHOLE_KEY = /at_[A-Za-z0-9_-]{43}/;

/**
 * Starts the real server on `databaseUrl` and returns its output, then
 * stops it: once `until` matches the output (within 30 s), or, without
 * `until`, 2 s after it listened, time to have made a first key.
 */
async function runServer(databaseUrl: string, env: NodeJS.ProcessEnv = {}, until?: RegExp): Promise<string> {
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), "reincarn8-ui-"));
  fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html>");
  const port = await freePort();
  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, DATABASE_URL: databaseUrl, HOST: "127.0.0.1", PORT: String(port), REINCARN8_UI_DIR: uiDir, ...env },
  });
  let output = "";
  server.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  try {
    const deadline = Date.now() + 30_000;
    while (!output.includes("Reincarn8 listening on")) {
      if (server.exitCode !== null || Date.now() > deadline) {
        throw new Error(`The server did not start:\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (until === undefined) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return output;
    }
    while (!until.test(output)) {
      if (server.exitCode !== null || Date.now() > deadline) {
        throw new Error(`The server did not print ${until}:\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return output;
  } finally {
    // Exited, so its connections are closed before the database is dropped.
    const exited = new Promise((resolve) => server.once("exit", resolve));
    if (server.exitCode === null) {
      server.kill();
      await exited;
    }
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
}

describe(
  "the first API key, on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the first-key PostgreSQL tests" : false },
  () => {
    test("with no key at all, one is made for the default project, and it works; a second call makes none", async (t) => {
      const pool = (await emptyDatabase(t)).pool();
      const issued = await createFirstKeyIfNone(pool);
      assert.ok(issued !== null);
      assert.match(issued.key, /^at_/);
      const repository = createApiKeysRepository(pool);
      assert.equal(await findProjectIdByApiKey(issued.key, { repository }), issued.projectId);
      const { rows } = await pool.query<{ name: string }>("SELECT name FROM projects WHERE id = $1", [issued.projectId]);
      assert.equal(rows[0]?.name, FIRST_KEY_PROJECT);
      assert.equal(await createFirstKeyIfNone(pool), null);
      assert.equal(await keyCount(pool), 1);
    });

    test("none is made when a key exists, a revoked one included", async (t) => {
      const pool = (await emptyDatabase(t)).pool();
      const repository = createApiKeysRepository(pool);
      const existing = await createApiKeyForProject("mine", { repository, generateKey: () => generateApiKey() });
      await revokeApiKeys(pool, existing.keyPrefix, { all: false });
      assert.equal(await createFirstKeyIfNone(pool), null);
      assert.equal(await keyCount(pool), 1);
    });

    test("servers starting at once make exactly one key", async (t) => {
      const database = await emptyDatabase(t);
      const pools = Array.from({ length: 8 }, () => database.pool());
      const results = await Promise.all(pools.map((pool) => createFirstKeyIfNone(pool)));
      assert.equal(results.filter((issued) => issued !== null).length, 1);
      assert.equal(await keyCount(pools[0] as Pool), 1);
    });

    test("the server prints the key once, and a link that makes the owner's account until there is one", async (t) => {
      const database = await emptyDatabase(t);
      const printsLink = /Create your account on this server: http:\/\/localhost:\d+\/create-account#([\w-]{43})\r?\n/;
      const first = await runServer(database.url, {}, printsLink);
      const lines = first.split(/\r?\n/).filter((line) => WHOLE_KEY.test(line));
      assert.equal(lines.length, 2, first);
      const key = /^Reincarn8: your first API key \(shown once, save it now\): (at_[A-Za-z0-9_-]{43})$/.exec(lines[0] ?? "")?.[1];
      assert.ok(key !== undefined, first);
      assert.match(lines[1] ?? "", new RegExp(`^Open the UI already connected: http://localhost:\\d+/connect#key=${key}$`));
      assert.equal(first.split(key).length - 1, 2, "the key is printed in those two lines only");

      const restart = await runServer(database.url, {}, printsLink);
      assert.doesNotMatch(restart, WHOLE_KEY);
      assert.doesNotMatch(restart, /first API key/);
      const pool = database.pool();
      assert.equal(await keyCount(pool), 1);

      // The link of the first start still works; with an account there, no other is printed.
      const code = printsLink.exec(first)?.[1] ?? "";
      assert.notEqual(code, printsLink.exec(restart)?.[1]);
      const service = createAccountsService(createAccountsRepository(pool));
      await service.createOwner({ code, name: "Asha", email: "asha@example.com", password: "correct horse battery" });
      assert.doesNotMatch(await runServer(database.url), /Create your account|create-account/);
    });

    test("REINCARN8_FIRST_KEY=off: no key and nothing printed of one", async (t) => {
      const database = await emptyDatabase(t);
      const output = await runServer(database.url, { REINCARN8_FIRST_KEY: "off" }, /Create your account on this server/);
      assert.doesNotMatch(output, WHOLE_KEY);
      assert.doesNotMatch(output, /first API key/);
      assert.equal(await keyCount(database.pool()), 0);
    });
  },
);
