#!/usr/bin/env node
// Every place that names a release's version agrees with the package it is about.
//
// A release changes the version in packages/sdk/package.json, or in
// python/pyproject.toml for the Python SDK. The same version is written in
// other places: the other packages, the viewer's docs links, the action's pin
// in the READMEs, a sample output. One left behind is published with the
// release, and a published README cannot be edited.
//
//   node scripts/version-pins.mjs [repository root]
//
// lists each place that differs and exits 1 if there is one. After changing the
// version, run it to see what else to change. A place whose line is not found
// fails too, so rewording that line cannot switch its check off.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The file that decides each release's version, and where it says it. */
export const SOURCES = {
  npm: { path: "packages/sdk/package.json", pattern: /^\s*"version": "([^"]+)"/ },
  python: { path: "python/pyproject.toml", pattern: /^version = "([^"]+)"/ },
};

/** @v1.2.3, or @v1.2.3-rc.1. Not another action's @v7, nor @master. */
const ACTION_PIN = /@v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g;

/** Each other place: its pattern's group is the version, or its X.Y when minor is set. */
export const PLACES = [
  { release: "npm", path: "packages/cli/package.json", what: "the CLI's version", pattern: /^\s*"version": "([^"]+)"/g },
  { release: "npm", path: "packages/mcp/package.json", what: "the MCP server's version", pattern: /^\s*"version": "([^"]+)"/g },
  { release: "npm", path: "packages/sdk/src/version.ts", what: "SDK_VERSION", pattern: /SDK_VERSION = "([^"]+)"/g },
  { release: "npm", path: "examples/basic-agent/package.json", what: "the example's SDK dependency", pattern: /"@reincarn8\/sdk": "([^"]+)"/g },
  { release: "npm", path: "examples/study-agent/package.json", what: "the example's SDK dependency", pattern: /"@reincarn8\/sdk": "([^"]+)"/g },
  { release: "npm", path: "packages/web/src/lib/repo.ts", what: "DOCS_REF", pattern: /DOCS_REF = "v([^"]+)"/g },
  { release: "npm", path: "README.md", what: "the replay-tests action's pin", pattern: ACTION_PIN },
  { release: "npm", path: "actions/replay-tests/README.md", what: "the replay-tests action's pin", pattern: ACTION_PIN },
  { release: "npm", path: "docs/SELF_HOSTING.md", what: "the image tag of one release", pattern: /^\| `([^`]+)`, `[^`]+` \| One release/g },
  { release: "npm", path: "docs/SELF_HOSTING.md", what: "the image tag of a release line", pattern: /^\| `[^`]+`, `([^`]+)` \| One release/g, minor: true },
  { release: "npm", path: "docker-compose.image.yml", what: "the example image tag", pattern: /REINCARN8_IMAGE_TAG picks another \(edge, ([^)]+)\)/g },
  { release: "npm", path: "packages/cli/README.md", what: "the version in doctor's sample output", pattern: /versions: @reincarn8\/cli ([^\s,]+)/g },
  { release: "python", path: "python/src/reincarn8/_version.py", what: "SDK_VERSION", pattern: /^SDK_VERSION = "([^"]+)"/g },
  { release: "python", path: "python/README.md", what: "the version in doctor's sample output", pattern: /versions: reincarn8 ([^\s,]+)/g },
];

/** The version each release's source file has. read gives a file's text, or null when there is none. */
export function versionsOf(read) {
  return Object.fromEntries(
    Object.entries(SOURCES).map(([release, source]) => {
      const line = (read(source.path) ?? "").split(/\r?\n/).find((text) => source.pattern.test(text));
      if (line === undefined) {
        throw new Error(`no version found in ${source.path}`);
      }
      return [release, source.pattern.exec(line)[1]];
    }),
  );
}

/** Each place that differs from its release's version, or whose line is gone (found is null). */
export function mismatches(read) {
  const versions = versionsOf(read);
  const wrong = [];
  for (const { release, path: file, what, pattern, minor = false } of PLACES) {
    const expected = minor ? versions[release].split(".").slice(0, 2).join(".") : versions[release];
    let matched = 0;
    (read(file) ?? "").split(/\r?\n/).forEach((text, index) => {
      for (const [, found] of text.matchAll(pattern)) {
        matched += 1;
        if (found !== expected) {
          wrong.push({ path: file, line: index + 1, what, found, expected });
        }
      }
    });
    if (matched === 0) {
      wrong.push({ path: file, line: 1, what, found: null, expected });
    }
  }
  return wrong;
}

/** Reads a file under root as text, or gives null when it does not exist. */
export function reader(root) {
  return (file) => {
    try {
      return readFileSync(path.join(root, file), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  };
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const read = reader(path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..")));
  const versions = versionsOf(read);
  const wrong = mismatches(read);
  for (const { path: file, line, what, found, expected } of wrong) {
    const problem = found === null
      ? `${what} is not found, expected ${expected}: if its line was reworded, change its pattern in scripts/version-pins.mjs`
      : `${what} is ${found}, expected ${expected}`;
    console.log(`::error file=${file},line=${line}::${problem}`);
    console.log(`${file}:${line}: ${problem}`);
  }
  if (wrong.length > 0) {
    console.error(`${wrong.length} version(s) differ from npm ${versions.npm} or Python ${versions.python}.`);
    process.exit(1);
  }
  console.log(`Every place that names a version agrees: npm ${versions.npm}, Python ${versions.python}.`);
}
