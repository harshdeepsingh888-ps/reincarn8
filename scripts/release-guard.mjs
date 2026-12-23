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
// npm is @reincarn8/sdk and @reincarn8/cli (release.yml), pypi the Python SDK
// (release-python.yml). A release removes its notes with their markers.
//
//   node scripts/release-guard.mjs <npm|pypi> [repository root]
//
// checks every file git tracks, so the published READMEs and every page they
// link, and exits 1, listing each marker, if any names that release.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASES = ["npm", "pypi"];
/** A marker: the line starts with a comment opener, then pre-release-note: and the releases it waits for. */
const MARKER = /^\s*(?:<!--|\/\/|#|\{\/\*)\s*pre-release-note:([a-z ]*?)\s*(?:-->|\*\/\})?\s*$/;

/** Each marker line in files ({ path, text }) that names release, as { path, line, text }. */
export function preReleaseNotes(files, release) {
  if (!RELEASES.includes(release)) {
    throw new Error(`unknown release ${JSON.stringify(release)}: expected one of ${RELEASES.join(", ")}`);
  }
  const found = [];
  for (const file of files) {
    file.text.split(/\r?\n/).forEach((text, index) => {
      const match = MARKER.exec(text);
      if (match !== null && match[1].trim().split(/\s+/).includes(release)) {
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
  const notes = preReleaseNotes(trackedFiles(root), release);
  for (const note of notes) {
    console.log(`::error file=${note.path},line=${note.line}::A note for before the ${release} release: remove it, with its marker, before releasing`);
    console.log(`${note.path}:${note.line}: ${note.text}`);
  }
  if (notes.length > 0) {
    console.error(`${notes.length} pre-release note(s) for ${release} remain.`);
    process.exit(1);
  }
  console.log(`No pre-release notes for ${release}.`);
}
