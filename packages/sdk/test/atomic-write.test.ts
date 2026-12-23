import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { writeFileAtomic } from "../src/atomic-write";
import { saveCassette } from "../src/testing";

const scratch = mkdtempSync(path.join(tmpdir(), "reincarn8-atomic-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function folder(name: string): string {
  return mkdtempSync(path.join(scratch, `${name}-`));
}

test("a write that throws part-way leaves the file that was there, and no temporary file", () => {
  const dir = folder("throws");
  const file = path.join(dir, "weather.cassette.json");
  writeFileSync(file, '{"good": true}\n');
  assert.throws(
    () =>
      writeFileAtomic(file, (write) => {
        write('{"half": ');
        throw new Error("disk full");
      }),
    /disk full/,
  );
  assert.equal(readFileSync(file, "utf8"), '{"good": true}\n');
  assert.deepEqual(readdirSync(dir), ["weather.cassette.json"]);
});

test("a write that throws part-way, with no file there before, leaves nothing", () => {
  const dir = folder("new");
  assert.throws(() =>
    writeFileAtomic(path.join(dir, "new.json"), (write) => {
      write("{");
      throw new Error("killed");
    }),
  );
  assert.deepEqual(readdirSync(dir), []);
});

test("a write that succeeds leaves exactly the target, its pieces joined", () => {
  const dir = folder("ok");
  const file = path.join(dir, "weather.cassette.json");
  writeFileSync(file, "old\n");
  writeFileAtomic(file, (write) => {
    write("{\n");
    write('  "new": "🌧"\n');
    write("}\n");
  });
  assert.equal(readFileSync(file, "utf8"), '{\n  "new": "🌧"\n}\n');
  assert.deepEqual(readdirSync(dir), ["weather.cassette.json"]);
});

test("saveCassette: an invalid cassette throws before anything is written, and the old one stays", () => {
  const dir = folder("save");
  const file = path.join(dir, "weather.cassette.json");
  writeFileSync(file, "the good one\n");
  assert.throws(() => saveCassette(file, { format: "nope" } as never));
  assert.equal(readFileSync(file, "utf8"), "the good one\n");
  assert.deepEqual(readdirSync(dir), ["weather.cassette.json"]);
});
