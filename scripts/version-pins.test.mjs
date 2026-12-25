// scripts/version-pins.mjs, which CI and release.yml run: a version left
// behind in any place it knows is found, and so is a place that is gone.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { mismatches, PLACES, reader, versionsOf } from "./version-pins.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHECK = join(root, "scripts", "version-pins.mjs");

/** A tree at npm 1.4.2 and Python 2.7.1, in which every place agrees. */
const TREE = {
  "packages/sdk/package.json": '{\n  "name": "@reincarn8/sdk",\n  "version": "1.4.2"\n}\n',
  "packages/cli/package.json": '{\n  "name": "@reincarn8/cli",\n  "version": "1.4.2"\n}\n',
  "packages/mcp/package.json": '{\n  "version": "1.4.2",\n  "dependencies": { "zod": "4.6.7" }\n}\n',
  "packages/sdk/src/version.ts": 'export const SDK_VERSION = "1.4.2";\n',
  "examples/basic-agent/package.json": '{\n  "version": "0.1.0",\n  "dependencies": {\n    "@reincarn8/sdk": "1.4.2"\n  }\n}\n',
  "examples/study-agent/package.json": '{\n  "version": "0.1.0",\n  "dependencies": {\n    "@reincarn8/sdk": "1.4.2"\n  }\n}\n',
  "packages/web/src/lib/repo.ts": 'export const DOCS_REF = "v1.4.2";\n',
  "README.md": "- uses: actions/checkout@v7\n- uses: o/r/actions/replay-tests@v1.4.2\n\n`@v1.4.2` is the release; `@master` follows changes.\n",
  "actions/replay-tests/README.md": "Pinned to `@v1.4.2`, the release.\n\n      - uses: actions/setup-node@v7\n      - uses: o/r/actions/replay-tests@v1.4.2\n",
  "docs/SELF_HOSTING.md": "| `latest` | The latest release |\n| `1.4.2`, `1.4` | One release, or the latest one of its line |\n",
  "docker-compose.image.yml": "    # REINCARN8_IMAGE_TAG picks another (edge, 1.4.2): see docs/SELF_HOSTING.md.\n",
  "packages/cli/README.md": "ok    versions: @reincarn8/cli 1.4.2, Node 22.12.0\n",
  "python/pyproject.toml": '[project]\nname = "reincarn8"\nversion = "2.7.1"\n',
  "python/src/reincarn8/_version.py": 'SDK_VERSION = "2.7.1"\nUSER_AGENT = f"reincarn8-sdk-python/{SDK_VERSION}"\n',
  "python/README.md": "  ok    versions: reincarn8 2.7.1, Python 3.12.10\n",
};

/** One version left behind, in each place: the text changed, and the line and version reported. */
const LEFT_BEHIND = [
  ["packages/cli/package.json", '"version": "1.4.2"', '"version": "1.3.0"', 3, "1.3.0"],
  ["packages/mcp/package.json", '"version": "1.4.2"', '"version": "1.3.0"', 2, "1.3.0"],
  ["packages/sdk/src/version.ts", "1.4.2", "1.3.0", 1, "1.3.0"],
  ["examples/basic-agent/package.json", "1.4.2", "1.3.0", 4, "1.3.0"],
  ["examples/study-agent/package.json", "1.4.2", "1.3.0", 4, "1.3.0"],
  ["packages/web/src/lib/repo.ts", "v1.4.2", "v1.3.0", 1, "1.3.0"],
  ["README.md", "replay-tests@v1.4.2", "replay-tests@v1.3.0", 2, "1.3.0"],
  ["README.md", "`@v1.4.2` is", "`@v1.3.0` is", 4, "1.3.0"],
  ["actions/replay-tests/README.md", "`@v1.4.2`", "`@v1.3.0`", 1, "1.3.0"],
  ["actions/replay-tests/README.md", "replay-tests@v1.4.2", "replay-tests@v1.3.0", 4, "1.3.0"],
  ["docs/SELF_HOSTING.md", "`1.4.2`", "`1.3.0`", 2, "1.3.0"],
  ["docs/SELF_HOSTING.md", "`1.4`", "`1.3`", 2, "1.3"],
  ["docker-compose.image.yml", "1.4.2", "1.3.0", 1, "1.3.0"],
  ["packages/cli/README.md", "1.4.2", "1.3.0", 1, "1.3.0"],
  ["python/src/reincarn8/_version.py", "2.7.1", "2.6.0", 1, "2.6.0"],
  ["python/README.md", "2.7.1", "2.6.0", 1, "2.6.0"],
];

const readerOf = (tree) => (file) => tree[file] ?? null;

function changed(file, from, to) {
  assert.equal(TREE[file].split(from).length, 2, `${from} is once in ${file}`);
  return { ...TREE, [file]: TREE[file].replace(from, to) };
}

test("a tree in which every place agrees passes, with LF and CRLF line endings", () => {
  assert.deepEqual(versionsOf(readerOf(TREE)), { npm: "1.4.2", python: "2.7.1" });
  assert.deepEqual(mismatches(readerOf(TREE)), []);
  const crlf = Object.fromEntries(Object.entries(TREE).map(([file, text]) => [file, text.replaceAll("\n", "\r\n")]));
  assert.deepEqual(mismatches(readerOf(crlf)), []);
});

for (const [file, from, to, line, found] of LEFT_BEHIND) {
  test(`${file}: ${to} left behind is the one place reported`, () => {
    const wrong = mismatches(readerOf(changed(file, from, to)));
    assert.deepEqual(wrong.map((place) => [place.path, place.line, place.found]), [[file, line, found]]);
  });
}

test("every place has a case above", () => {
  assert.deepEqual([...new Set(PLACES.map((place) => place.path))].sort(), [...new Set(LEFT_BEHIND.map(([file]) => file))].sort());
});

test("a place whose line or file is gone is reported, not passed over", () => {
  for (const { path: file } of PLACES) {
    const places = PLACES.filter((place) => place.path === file).map((place) => [file, place.what, null]);
    for (const text of ["Reworded.\n", undefined]) {
      const wrong = mismatches(readerOf({ ...TREE, [file]: text }));
      assert.deepEqual(wrong.map((place) => [place.path, place.what, place.found]), places);
    }
  }
});

test("a new version in the source alone reports every other place of that release, and none of the other", () => {
  const npm = mismatches(readerOf(changed("packages/sdk/package.json", "1.4.2", "1.5.0")));
  assert.deepEqual(new Set(npm.map((place) => place.path)), new Set(PLACES.filter((place) => place.release === "npm").map((place) => place.path)));
  assert.deepEqual([...new Set(npm.map((place) => place.expected))].sort(), ["1.5", "1.5.0"]);
  const python = mismatches(readerOf(changed("python/pyproject.toml", "2.7.1", "2.8.0")));
  assert.deepEqual(python.map((place) => place.path), ["python/src/reincarn8/_version.py", "python/README.md"]);
});

test("a source without a version is an error, not a pass", () => {
  assert.throws(() => mismatches(readerOf({ ...TREE, "python/pyproject.toml": "[project]\n" })), /no version found in python\/pyproject\.toml/);
});

test("the command exits 0 when every place agrees, and 1 with an annotation when one does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "reincarn8-pins-"));
  const run = () => execFileSync(process.execPath, [CHECK, dir], { encoding: "utf8", stdio: "pipe" });
  try {
    for (const [file, text] of Object.entries(TREE)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    assert.equal(run().trim(), "Every place that names a version agrees: npm 1.4.2, Python 2.7.1.");
    writeFileSync(join(dir, "packages/web/src/lib/repo.ts"), 'export const DOCS_REF = "v1.3.0";\n');
    assert.throws(run, (error) =>
      error.status === 1 && error.stdout.includes("::error file=packages/web/src/lib/repo.ts,line=1::DOCS_REF is 1.3.0, expected 1.4.2"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("this repository's versions agree", () => {
  assert.deepEqual(mismatches(reader(root)), []);
});
