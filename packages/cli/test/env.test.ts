import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { serverUrl, withDotEnv } from "../src/env";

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

