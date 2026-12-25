#!/usr/bin/env node
// Stops a release while the repository still says it isn't released.
//
// Every note that is true only until the packages are published (an
// install-from-a-clone step, "not on npm yet") has a marker on the line
// before it, naming what it waits for:
//
//   <!-- pre-release-note: npm -->          in Markdown
//   # pre-release-note: pypi                in YAML, shell or Python
//   // pre-release-note: npm pypi           in TypeScript and JavaScript
//   {/* pre-release-note: npm pypi */}      in JSX
//
// npm is @reincarn8/sdk, @reincarn8/cli and @reincarn8/mcp (release.yml), pypi
// the Python SDK (release-python.yml). A release removes its notes with their markers.
//
//   node scripts/release-guard.mjs <npm|pypi> [repository root]
//
// checks every file git tracks, so the published READMEs and every page they
// link, and exits 1, listing each marker, if any names that release. A
// malformed marker (no release named, or a name other than npm and pypi, such
// as a typo) fails the guard for either release, so it cannot let a note
// through.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASES = ["npm", "pypi"];
/** A line that means to be a marker: a comment opener, then pre-release-note. */
const MARKER_START = /^\s*(?:<!--|\/\/|#|\{\/\*)\s*pre-release-note/;
/** A well-formed marker: pre-release-note:, the releases it waits for, and the comment's closer if it has one. */
const MARKER = /^\s*(?:<!--|\/\/|#|\{\/\*)\s*pre-release-note:([a-z ]*?)\s*(?:-->|\*\/\})?\s*$/;

/** The releases a marker line names, or null when the line is a malformed marker. */
function markerReleases(text) {
  const match = MARKER.exec(text);
  const names = match === null ? [] : match[1].trim().split(/\s+/).filter((name) => name !== "");
  return names.length > 0 && names.every((name) => RELEASES.includes(name)) ? names : null;
}

/** Each line in files that starts as a marker but names no release, or a name other than npm and pypi. */
export function malformedMarkers(files) {
  const found = [];
  for (const file of files) {
    file.text.split(/\r?\n/).forEach((text, index) => {
      if (MARKER_START.test(text) && markerReleases(text) === null) {
        found.push({ path: file.path, line: index + 1, text: text.trim() });
      }
    });
  }
  return found;
}

/** Each marker line in files ({ path, text }) that names release, as { path, line, text }. */
export function preReleaseNotes(files, release) {
  if (!RELEASES.includes(release)) {
    throw new Error(`unknown release ${JSON.stringify(release)}: expected one of ${RELEASES.join(", ")}`);
  }
  const found = [];
  for (const file of files) {
    file.text.split(/\r?\n/).forEach((text, index) => {
      const releases = MARKER_START.test(text) ? markerReleases(text) : null;
      if (releases !== null && releases.includes(release)) {
        found.push({ path: file.path, line: index + 1, text: text.trim() });
      }
    });
  }
  return found;
}

/** The text files git tracks under root, as { path, text }; binary files (with a NUL byte) are left out. */
export function trackedFiles(root) {
  const names = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((name) => name !== "");
  const files = [];
  for (const name of names) {
    let buffer;
    try {
      buffer = readFileSync(path.join(root, name));
    } catch {
      continue; // deleted in the working tree
    }
    if (!buffer.includes(0)) {
      files.push({ path: name, text: buffer.toString("utf8") });
    }
  }
  return files;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [release, root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")] = process.argv.slice(2);
  if (!RELEASES.includes(release ?? "")) {
    console.error(`usage: node scripts/release-guard.mjs <${RELEASES.join("|")}> [repository root]`);
    process.exit(2);
  }
  const files = trackedFiles(root);
  const malformed = malformedMarkers(files);
  for (const marker of malformed) {
    console.log(`::error file=${marker.path},line=${marker.line}::A malformed pre-release-note marker: name npm, pypi or both`);
    console.log(`${marker.path}:${marker.line}: ${marker.text}`);
  }
  const notes = preReleaseNotes(files, release);
  for (const note of notes) {
    console.log(`::error file=${note.path},line=${note.line}::A note for before the ${release} release: remove it, with its marker, before releasing`);
    console.log(`${note.path}:${note.line}: ${note.text}`);
  }
  if (malformed.length > 0) {
    console.error(`${malformed.length} malformed pre-release-note marker(s).`);
  }
  if (notes.length > 0) {
    console.error(`${notes.length} pre-release note(s) for ${release} remain.`);
  }
  if (malformed.length > 0 || notes.length > 0) {
    process.exit(1);
  }
  console.log(`No pre-release notes for ${release}.`);
}
