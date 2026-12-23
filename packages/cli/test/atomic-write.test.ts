import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { WriteInterrupted, writeFileAtomic } from "../src/atomic-write";

const scratch = mkdtempSync(path.join(tmpdir(), "reincarn8-atomic-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function folder(name: string): string {
  return mkdtempSync(path.join(scratch, `${name}-`));
}

test("a write that throws part-way leaves the file that was there, and no temporary file", async () => {
  const dir = folder("throws");
  const file = path.join(dir, "weather.cassette.json");
  writeFileSync(file, '{"good": true}\n');
  function* pieces(): Generator<string> {
    yield '{"half": ';
    throw new Error("disk full");
  }
  await assert.rejects(writeFileAtomic(file, pieces()), /disk full/);
  assert.equal(readFileSync(file, "utf8"), '{"good": true}\n');
  assert.deepEqual(readdirSync(dir), ["weather.cassette.json"]);
});

test("a write that throws part-way, with no file there before, leaves nothing", async () => {
  const dir = folder("new");
  function* pieces(): Generator<string> {
    yield "{";
    throw new Error("killed");
  }
  await assert.rejects(writeFileAtomic(path.join(dir, "new.json"), pieces()));
  assert.deepEqual(readdirSync(dir), []);
});

test("a write that succeeds leaves exactly the target, its pieces joined", async () => {
  const dir = folder("ok");
  const file = path.join(dir, "weather.cassette.json");
  writeFileSync(file, "old\n");
  await writeFileAtomic(file, ["{\n", '  "new": "🌧"\n', "}\n"]);
  assert.equal(readFileSync(file, "utf8"), '{\n  "new": "🌧"\n}\n');
  assert.deepEqual(readdirSync(dir), ["weather.cassette.json"]);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} part-way stops the write: the old file stays, no temporary file, the handlers are removed`, async () => {
    const dir = folder(signal);
    const file = path.join(dir, "weather.cassette.json");
    writeFileSync(file, "the good one\n");
    const listeners = process.listenerCount(signal);
    function* pieces(): Generator<string> {
      yield "{";
      // As the signal arrives while a piece is written (emitted, so this runs on Windows too).
      process.emit(signal, signal);
      yield '"more": true}\n';
    }
    const error = await writeFileAtomic(file, pieces()).then(
      () => assert.fail("expected the write to stop"),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof WriteInterrupted);
    assert.equal(error.signal, signal);
    assert.equal(readFileSync(file, "utf8"), "the good one\n");
    assert.deepEqual(readdirSync(dir), ["weather.cassette.json"]);
    assert.equal(process.listenerCount(signal), listeners);
  });
}

test("after a write, its signal handlers are gone", async () => {
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  await writeFileAtomic(path.join(folder("handlers"), "a.json"), ["{}\n"]);
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
});
