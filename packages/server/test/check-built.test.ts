import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

// Run from packages/server, as npm test does.
const SCRIPT = path.resolve("scripts", "check-built.mjs");

function check(folder: string) {
  return spawnSync(process.execPath, [SCRIPT, folder], { encoding: "utf8" });
}

test("prestart: without dist/server.js it says to build, on stderr, and exits 1", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "reincarn8-check-built-"));
  try {
    const missing = check(folder);
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    assert.equal(missing.stderr, "Reincarn8 is not built yet: run npm run build in the repository root, then npm start.\n");

    mkdirSync(path.join(folder, "dist"));
    writeFileSync(path.join(folder, "dist", "server.js"), "");
    const built = check(folder);
    assert.equal(built.status, 0, built.stderr);
    assert.equal(built.stdout + built.stderr, "");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("prestart runs the check before npm start", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  assert.equal(manifest.scripts.prestart, "node scripts/check-built.mjs");
  assert.equal(manifest.scripts.start, "node dist/server.js");
});
