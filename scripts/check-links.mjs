#!/usr/bin/env node
// Checks the relative links in the repository's Markdown: README.md, CONTRIBUTING.md, SECURITY.md,
// python/README.md, packages/*/README.md, examples/*/README.md, docs/**/*.md
// and actions/**/*.md, as git tracks them.
//
// - [text](path), ![alt](path) and [label]: path must name a file or folder
//   that exists;
// - path#anchor and #anchor, into a Markdown file, must match one of its
//   headings by GitHub's slug rule (see slug below), or an <a id>/<a name>.
//
// http(s), mailto and other schemes are not checked, nor is anything in a
// fenced code block or inline code.
//
//   node scripts/check-links.mjs [root]
//
// Prints each broken link as file:line and exits 1, or prints how many links
// it checked and exits 0. No dependencies.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The Markdown files checked, by git path (forward slashes). */
export function checkedFile(file) {
  return (
    /^(README|CONTRIBUTING|SECURITY)\.md$/.test(file) ||
    file === "python/README.md" ||
    /^packages\/[^/]+\/README\.md$/.test(file) ||
    /^examples\/[^/]+\/README\.md$/.test(file) ||
    /^(docs|actions)\/.+\.md$/.test(file)
  );
}

/**
 * GitHub's heading anchor: the heading's text (markup removed: links keep
 * their text, code keeps its content, tags go), lowercased, every character
 * that is not a letter, digit, space, - or _ dropped, then each space turned
 * into -. Not trimmed or collapsed: "A / B" is "a--b".
 */
export function slug(heading) {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/`/g, "");
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** The text with fenced code blocks blanked, line for line, so line numbers stay. */
function withoutFences(text) {
  const lines = text.split("\n");
  let fence = null;
  return lines
    .map((line) => {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence === null) {
        if (open) {
          fence = open[1];
          return "";
        }
        return line;
      }
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        fence = null;
      }
      return "";
    })
    .join("\n");
}

/** Inline code spans blanked (same length), so links inside them are skipped. */
function withoutInlineCode(line) {
  return line.replace(/(`+)(.+?)\1/g, (match) => " ".repeat(match.length));
}

const anchorCache = new Map();

/** The anchors a Markdown file defines: its headings' slugs (repeats get -1, -2, …) and <a id|name>. */
export function anchorsOf(text) {
  const anchors = new Set();
  const counts = new Map();
  const lines = withoutFences(text.replace(/\r\n/g, "\n")).split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    let heading = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line)?.[1];
    if (heading === undefined && index + 1 < lines.length && line.trim() !== "" && /^ {0,3}(=+|-+)[ \t]*$/.test(lines[index + 1]) && !/^ {0,3}([-*+]|\d+[.)])[ \t]/.test(line) && !line.includes("|")) {
      heading = line.trim();
    }
    if (heading !== undefined) {
      const base = slug(heading);
      const seen = counts.get(base) ?? 0;
      counts.set(base, seen + 1);
      anchors.add(seen === 0 ? base : `${base}-${seen}`);
    }
    for (const match of line.matchAll(/<a\s[^>]*?(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
      anchors.add(match[1]);
    }
  }
  return anchors;
}

function anchorsOfFile(file) {
  if (!anchorCache.has(file)) {
    anchorCache.set(file, anchorsOf(readFileSync(file, "utf8")));
  }
  return anchorCache.get(file);
}

/** Every link target in a Markdown text, with its line: inline links and images, and reference definitions. */
export function linksOf(text) {
  const found = [];
  const lines = withoutFences(text.replace(/\r\n/g, "\n")).split("\n");
  lines.forEach((raw, index) => {
    const line = withoutInlineCode(raw);
    for (const match of line.matchAll(/!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]+(?:\([^)\s]*\)[^)\s]*)*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
      found.push({ target: match[1].replace(/^<|>$/g, ""), line: index + 1 });
    }
    const definition = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(line);
    if (definition) {
      found.push({ target: definition[1].replace(/^<|>$/g, ""), line: index + 1 });
    }
  });
  return found;
}

/** Whether a link target is relative, and so checked: not http(s), mailto or another scheme, nor //host. */
export function isRelative(target) {
  return !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("//");
}

/** The problem with one link from file (an absolute path), or null when it is fine or not checked. */
export function problemWith(file, target) {
  if (!isRelative(target)) {
    return null;
  }
  const hash = target.indexOf("#");
  const rawPath = hash === -1 ? target : target.slice(0, hash);
  const anchor = hash === -1 ? null : target.slice(hash + 1);
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath.split("?")[0]);
  } catch {
    return `${target}: not a valid path`;
  }
  const resolved = decoded === "" ? file : path.resolve(path.dirname(file), decoded);
  if (!existsSync(resolved)) {
    return `${target}: ${decoded} does not exist`;
  }
  if (anchor === null || anchor === "" || !resolved.toLowerCase().endsWith(".md") || statSync(resolved).isDirectory()) {
    return null;
  }
  let wanted = anchor;
  try {
    wanted = decodeURIComponent(anchor);
  } catch {
    // keep it as written
  }
  return anchorsOfFile(resolved).has(wanted)
    ? null
    : `${target}: no heading #${wanted} in ${path.basename(resolved)}`;
}

/** Every broken link in the checked files under root: [{ file, line, problem }], and how many links were checked. */
export function check(root) {
  const files = execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((file) => file !== "" && checkedFile(file));
  const broken = [];
  let checked = 0;
  for (const file of files) {
    const absolute = path.join(root, file);
    if (!existsSync(absolute)) {
      continue;
    }
    for (const { target, line } of linksOf(readFileSync(absolute, "utf8"))) {
      if (!isRelative(target)) {
        continue;
      }
      checked += 1;
      const problem = problemWith(absolute, target);
      if (problem !== null) {
        broken.push({ file, line, problem });
      }
    }
  }
  return { files: files.length, checked, broken };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const { files, checked, broken } = check(root);
  for (const { file, line, problem } of broken) {
    console.log(`${file}:${line}: ${problem}`);
  }
  if (broken.length > 0) {
    console.log(`${broken.length} broken link(s) in ${files} Markdown files.`);
    process.exit(1);
  }
  console.log(`${checked} relative links in ${files} Markdown files: all resolve.`);
}
