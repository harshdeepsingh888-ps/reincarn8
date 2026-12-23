// Every test file is run by the command CI runs.
//
// Most workspaces' "test" scripts name each test file (tsx --test a.test.ts
// b.test.ts ...), so a new file left out of the list would never run in npm
// test or CI. For each such workspace, every *.test.{ts,mjs,js} under its
// test/ directory must be named in the script, and every file the script
// names must exist. A workspace whose script names no test file runs a
// runner that finds its files itself (packages/web: vitest's include glob),
// so it is skipped.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_FILE = /\.test\.(ts|mjs|js)$/;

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

for (const workspace of workspaces) {
  test(`${workspace}: its test script runs every test file`, (t) => {
    const dir = join(root, workspace);
    const script = readJson(join(dir, "package.json")).scripts?.test;
    const named = typeof script === "string"
      ? script.split(/\s+/).map((word) => word.replace(/\\/g, "/").replace(/^\.\//, "")).filter((word) => TEST_FILE.test(word))
      : [];
    if (named.length === 0) {
      t.skip("its test script names no file: the runner finds the files itself");
      return;
    }
    assert.deepEqual(named.filter((file) => !existsSync(join(dir, file))), [], "named in the script, not on disk");
    const listed = new Set(named);
    assert.deepEqual(
      testFiles(join(dir, "test"), dir).filter((file) => !listed.has(file)),
      [],
      `test files missing from ${workspace}/package.json's test script`,
    );
  });
}
