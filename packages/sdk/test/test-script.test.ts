import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * The "test" script names each test file, so a new file it leaves out
 * would never run in npm test or CI: every test/*.test.ts must be listed.
 */
test("the test script lists every test file", () => {
  const root = join(__dirname, "..");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { test?: unknown } };
  const script = manifest.scripts?.test;
  assert.equal(typeof script, "string");
  const listed = new Set(
    String(script)
      .split(/\s+/)
      .map((part) => part.replace(/\\/g, "/"))
      .filter((part) => part.endsWith(".test.ts")),
  );
  const files = readdirSync(join(root, "test"))
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => `test/${name}`)
    .sort();
  assert.ok(files.length > 0);
  assert.deepEqual(
    files.filter((file) => !listed.has(file)),
    [],
    "test files missing from package.json's test script",
  );
});
