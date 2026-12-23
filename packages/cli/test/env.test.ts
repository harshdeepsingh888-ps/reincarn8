import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { readDotEnv, serverUrl, withDotEnv } from "../src/env";

interface DotEnvCase {
  name: string;
  /** The .env file's text; null for no file. */
  dotenv: string | null;
  /** The shell's variables. */
  env: Record<string, string>;
  /** REINCARN8_API_KEY, REINCARN8_BASE_URL and PORT after merging, where set. */
  expect: Record<string, string>;
  /** serverUrl of the merged environment. */
  baseUrl: string;
}

const KEYS = ["REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT"] as const;

// Run from packages/cli, as npm test does. The same cases python/tests/test_cli_parity.py runs on the Python CLI's loader.
const cases = JSON.parse(
  readFileSync(path.resolve("..", "..", "fixtures", "cli-dotenv-cases.json"), "utf8"),
) as DotEnvCase[];

test("the shared .env cases are read", () => {
  assert.ok(cases.length >= 20, String(cases.length));
});

for (const entry of cases) {
  test(`.env: ${entry.name}`, () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reincarn8-cli-env-"));
    try {
      if (entry.dotenv !== null) {
        writeFileSync(path.join(dir, ".env"), entry.dotenv);
      }
      const merged = withDotEnv({ ...entry.env }, dir);
      const got = Object.fromEntries(KEYS.filter((key) => merged[key] !== undefined).map((key) => [key, merged[key]]));
      assert.deepEqual(got, entry.expect);
      assert.equal(serverUrl(merged), entry.baseUrl);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("without util.parseEnv (Node before 20.12), a .env that is there is not read, and it says so", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reincarn8-noparse-"));
  try {
    writeFileSync(path.join(dir, ".env"), "REINCARN8_API_KEY=at_from_file\n");
    const warnings: string[] = [];
    const merged = readDotEnv({ PATH: "x" }, dir, undefined, (line) => warnings.push(line));
    assert.deepEqual(merged, { PATH: "x" });
    assert.deepEqual(warnings, [
      `reincarn8: .env was not read: reading it needs Node 20.12 or later (this is Node ${process.version}); set the variables in the shell instead\n`,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without util.parseEnv and without a .env, nothing is said", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reincarn8-noparse-"));
  try {
    const warnings: string[] = [];
    assert.deepEqual(readDotEnv({ PATH: "x" }, dir, undefined, (line) => warnings.push(line)), { PATH: "x" });
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with a parser, a .env is read and nothing is said", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reincarn8-parse-"));
  try {
    writeFileSync(path.join(dir, ".env"), "REINCARN8_API_KEY=at_from_file\n");
    const warnings: string[] = [];
    const parse = (text: string) => Object.fromEntries([text.trim().split("=") as [string, string]]);
    assert.equal(readDotEnv({}, dir, parse, (line) => warnings.push(line)).REINCARN8_API_KEY, "at_from_file");
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
