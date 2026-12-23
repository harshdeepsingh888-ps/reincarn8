import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// Run from packages/cli, as npm test does.
const root = path.resolve();

/**
 * Every flag, command alias and environment variable of the CLI, read from src/cli.ts as text (no build): the
 * help's, the long forms of parseArgs' options, and the words main() compares the command with.
 */
function cliWords(): string[] {
  const source = readFileSync(path.join(root, "src", "cli.ts"), "utf8");
  const help = /const HELP = `([^`]*)`;/.exec(source)?.[1];
  assert.ok(help !== undefined, "src/cli.ts has no HELP template");
  const words = new Set<string>();
  for (const [, flag] of help.matchAll(/(?<![\w-])(--?[a-z][\w-]*)/g)) words.add(flag!);
  for (const [, name] of help.matchAll(/\b(REINCARN8_\w+|PORT)\b/g)) words.add(name!);
  for (const [, long, short] of source.matchAll(/(\w+): \{ type: "string", short: "(\w)" \}/g)) {
    words.add(`--${long}`);
    words.add(`-${short}`);
  }
  for (const [, command] of source.matchAll(/command === "([^"]+)"/g)) words.add(command!);
  return [...words].sort();
}

test("every flag, command and environment variable of the CLI is in README.md", () => {
  const words = cliWords();
  for (const expected of ["--output", "-o", "--version", "-v", "-h", "help", "pull", "inspect", "PORT", "REINCARN8_API_KEY"]) {
    assert.ok(words.includes(expected), `${expected} was not read from src/cli.ts: ${words.join(" ")}`);
  }
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  const missing = words.filter((word) => !new RegExp(`(?<![\\w-])${word.replace(/[-]/g, "\\-")}(?![\\w-])`).test(readme));
  assert.deepEqual(missing, [], "in the CLI, but not in packages/cli/README.md");
});
