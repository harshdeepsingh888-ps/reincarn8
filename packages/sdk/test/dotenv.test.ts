import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { dotEnvHasApiKey, dotEnvTextHasApiKey } from "../src/dotenv";
import { resolveConfig } from "../src/options";
import { dotenvKeyHint } from "../src/replay/messages";
import type { FetchLike, ProblemType } from "../src/types";

/**
 * The "disabled: no API key" message says when ./.env holds the key, which
 * the CLI reads and the SDK doesn't. The SDK never loads the file and never
 * shows the value.
 */

const NO_KEY = "Reincarn8 is disabled: no API key. Pass apiKey or set REINCARN8_API_KEY. Nothing is recorded";
const HINTED = `${NO_KEY}. ${dotenvKeyHint()}`;
/** Long and distinctive, so it can't appear in a message by chance. */
const SECRET = "at_dotenv_value_9f3c1e7b5a2d4c6e8f0a1b3c5d7e9f1a3b5c7d9e_never_shown";

interface DotEnvCase {
  name: string;
  dotenv: string | null;
  env: Record<string, string>;
  expect: Record<string, string>;
}

// The CLIs' shared cases (packages/cli/test/env.test.ts, python/tests/test_cli_parity.py). Where the shell has no
// REINCARN8_API_KEY, what the CLI takes from the file is what this reader must see.
const cases = (
  JSON.parse(readFileSync(path.resolve(__dirname, "..", "..", "..", "fixtures", "cli-dotenv-cases.json"), "utf8")) as DotEnvCase[]
).filter((entry) => entry.dotenv !== null && entry.env.REINCARN8_API_KEY === undefined);

test("the CLIs' .env cases are read the same for REINCARN8_API_KEY", () => {
  assert.ok(cases.length >= 18, String(cases.length));
  for (const entry of cases) {
    const value = entry.expect.REINCARN8_API_KEY ?? "";
    assert.equal(dotEnvTextHasApiKey(entry.dotenv as string), value !== "", entry.name);
  }
  // The case where the shell wins: the file still has the key.
  assert.equal(dotEnvTextHasApiKey("REINCARN8_API_KEY=at_file\n"), true);
  assert.equal(dotEnvTextHasApiKey("REINCARN8_API_KEY=''\n"), false);
  assert.equal(dotEnvTextHasApiKey("REINCARN8_API_KEY=at_first\nREINCARN8_API_KEY=\n"), false, "a later line wins");
  assert.equal(dotEnvTextHasApiKey("OTHER_REINCARN8_API_KEY=x\n"), false);
});

const home = process.cwd();
const shellKey = process.env.REINCARN8_API_KEY;
let dir = "";
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "reincarn8-dotenv-"));
  process.chdir(dir);
  delete process.env.REINCARN8_API_KEY;
});
after(() => {
  process.chdir(home);
  rmSync(dir, { recursive: true, force: true });
  if (shellKey !== undefined) {
    process.env.REINCARN8_API_KEY = shellKey;
  }
});

const noFetch: FetchLike = () => Promise.reject(new Error("not used"));

/** createReincarn8's configuration, with the .env in the current folder holding text (none for null). */
function resolveWith(dotenv: string | null, env: Record<string, string> = {}) {
  rmSync(path.join(dir, ".env"), { force: true });
  if (dotenv !== null) {
    writeFileSync(path.join(dir, ".env"), dotenv);
  }
  const problems: Array<{ type: ProblemType; message: string }> = [];
  const config = resolveConfig({ fetch: noFetch }, env, (type, message) => problems.push({ type, message }));
  return { config, problems };
}

test("a key in ./.env: the no-key message says the SDK reads only the environment, and how to load the file", () => {
  const { config, problems } = resolveWith(`# the CLI reads this\nREINCARN8_API_KEY=${SECRET}\n`);
  assert.equal(config.enabled, false);
  assert.deepEqual(problems, [{ type: "disabled", message: HINTED }]);
  assert.equal(
    HINTED,
    "Reincarn8 is disabled: no API key. Pass apiKey or set REINCARN8_API_KEY. Nothing is recorded. REINCARN8_API_KEY " +
      "is in ./.env, but the SDK reads only the environment: load the file first (node --env-file=.env, or " +
      "python-dotenv's load_dotenv()), or pass apiKey/api_key.",
  );
});

test("the value is never in the message, and the SDK doesn't load the file", () => {
  for (const line of [`REINCARN8_API_KEY=${SECRET}`, `export REINCARN8_API_KEY="${SECRET}"`, `REINCARN8_API_KEY='${SECRET}' # mine`]) {
    const { problems } = resolveWith(`${line}\n`);
    assert.equal(problems.length, 1);
    assert.equal(problems[0]?.message.includes(SECRET), false, line);
    assert.equal(problems[0]?.message.includes("at_dotenv"), false, line);
    assert.equal(process.env.REINCARN8_API_KEY, undefined, "the file is not loaded into the environment");
  }
});

test("an empty value, a commented line, no file, or an odd file: the plain message", () => {
  for (const dotenv of ["REINCARN8_API_KEY=\n", 'REINCARN8_API_KEY=""\n', `# REINCARN8_API_KEY=${SECRET}\n`, "PORT=4300\n", "\u0000￿=\n", null]) {
    assert.deepEqual(resolveWith(dotenv).problems, [{ type: "disabled", message: NO_KEY }], JSON.stringify(dotenv));
  }
});

test("a .env that can't be read (a folder): no hint, and nothing thrown", () => {
  rmSync(path.join(dir, ".env"), { force: true });
  mkdirSync(path.join(dir, ".env"));
  try {
    assert.equal(dotEnvHasApiKey(), false);
    const problems: string[] = [];
    resolveConfig({ fetch: noFetch }, {}, (_type, message) => problems.push(message));
    assert.deepEqual(problems, [NO_KEY]);
  } finally {
    rmSync(path.join(dir, ".env"), { recursive: true, force: true });
  }
});

test("a key in the environment: the SDK is enabled and says nothing, whatever ./.env holds", () => {
  const { config, problems } = resolveWith(`REINCARN8_API_KEY=${SECRET}\n`, { REINCARN8_API_KEY: "at_env" });
  assert.equal(config.enabled, true);
  assert.equal(config.apiKey, "at_env");
  assert.deepEqual(problems, []);
  assert.deepEqual(resolveWith(`REINCARN8_API_KEY=${SECRET}\n`, {}).config.enabled, false);
});

test("enabled: false never looks at ./.env", () => {
  rmSync(path.join(dir, ".env"), { force: true });
  writeFileSync(path.join(dir, ".env"), `REINCARN8_API_KEY=${SECRET}\n`);
  const problems: string[] = [];
  const config = resolveConfig({ fetch: noFetch, enabled: false }, {}, (_type, message) => problems.push(message));
  assert.deepEqual(problems, []);
  assert.equal(config.disabledNotice, "Reincarn8 is disabled (enabled: false): nothing is recorded");
});
