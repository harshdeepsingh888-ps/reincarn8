// Every test file is run by the command CI runs.
//
// Most workspaces' "test" scripts name each test file (tsx --test a.test.ts
// b.test.ts ...), so a new file left out of the list would never run in npm
// test or CI. For every workspace, every *.test.{ts,mjs,js} under its test/
// directory must be named in the script, and every file the script names
// must exist; a workspace with no test files and no names passes. Only the
// workspaces in FINDS_ITS_OWN_FILES are skipped: their runner finds the
// files itself.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_FILE = /\.test\.(ts|mjs|js)$/;

/**
 * Workspaces whose test runner finds its files by a glob, not by name. A
 * workspace that merely names no file is NOT one: it is checked like the
 * rest, so removing its last name fails.
 */
const FINDS_ITS_OWN_FILES = new Set([
  // vitest run: vite.config.ts's test.include is src/**/*.test.{ts,tsx}.
  "packages/web",
]);

/** The test files under dir missing from the script, and the names in it that are no file. */
function unwired(script, files, exists) {
  const named = typeof script === "string"
    ? script.split(/\s+/).map((word) => word.replace(/\\/g, "/").replace(/^\.\//, "")).filter((word) => TEST_FILE.test(word))
    : [];
  const listed = new Set(named);
  return {
    missing: files.filter((file) => !listed.has(file)),
    absent: named.filter((file) => !exists(file)),
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The test files under dir, recursively, as paths relative to base with "/" separators. */
function testFiles(dir, base) {
  if (!existsSync(dir)) {
    return [];
  }
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        found.push(...testFiles(path, base));
      }
    } else if (TEST_FILE.test(entry.name)) {
      found.push(relative(base, path).split(sep).join("/"));
    }
  }
  return found.sort();
}

const workspaces = readJson(join(root, "package.json")).workspaces ?? [];

test("the root package lists workspaces", () => {
  assert.ok(Array.isArray(workspaces) && workspaces.length > 0);
});

test("a workspace that names no file is still checked", () => {
  // Its last test file dropped from the script: missing, not skipped.
  assert.deepEqual(unwired("tsup && tsx --test", ["test/cli.test.ts"], () => true).missing, ["test/cli.test.ts"]);
  assert.deepEqual(unwired(undefined, ["test/a.test.ts"], () => true).missing, ["test/a.test.ts"]);
  // No test files and no names: nothing to run, nothing missing.
  assert.deepEqual(unwired("node build.mjs", [], () => true), { missing: [], absent: [] });
  assert.deepEqual(unwired("tsx --test test\\a.test.ts ./test/b.test.ts", ["test/a.test.ts", "test/b.test.ts"], () => true),
    { missing: [], absent: [] });
  assert.deepEqual(unwired("tsx --test test/gone.test.ts", [], () => false).absent, ["test/gone.test.ts"]);
});

for (const workspace of workspaces) {
  test(`${workspace}: its test script runs every test file`, (t) => {
    const dir = join(root, workspace);
    const script = readJson(join(dir, "package.json")).scripts?.test;
    if (FINDS_ITS_OWN_FILES.has(workspace)) {
      t.skip("its test runner finds its files itself (FINDS_ITS_OWN_FILES)");
      return;
    }
    const { missing, absent } = unwired(script, testFiles(join(dir, "test"), dir), (file) => existsSync(join(dir, file)));
    assert.deepEqual(absent, [], "named in the script, not on disk");
    assert.deepEqual(missing, [], `test files missing from ${workspace}/package.json's test script`);
  });
}
