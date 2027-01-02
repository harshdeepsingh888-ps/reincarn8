import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// Run from packages/mcp, as npm test does. The sources are read as text (no build).
const read = (...file: string[]) => readFileSync(path.resolve(...file), "utf8");

test("every flag, environment variable, tool and argument is in README.md", () => {
  const help = /const HELP = `([^`]*)`;/.exec(read("src", "main.ts"))?.[1];
  assert.ok(help !== undefined, "src/main.ts has no HELP template");
  const words = new Set<string>(["-h", "-v"]);
  for (const [word] of help.matchAll(/(?<![\w-])--[a-z]+|\bREINCARN8_\w+|\bPORT\b/g)) words.add(word);
  const server = read("src", "server.ts");
  const tools = [...server.matchAll(/registerTool\(\s*"(\w+)"/g)].map(([, name]) => name!);
  assert.deepEqual(tools, ["list_traces", "get_trace", "get_span", "find_failure", "replay_snippet", "compare_traces", "test_snippet"]);
  for (const word of [...tools, "status", "score", "name", "limit", "replayOf", "base", "head", "traceId", "spanId", "language"]) words.add(word);
  assert.ok(["--help", "--version", "PORT", "REINCARN8_API_KEY", "REINCARN8_BASE_URL"].every((word) => words.has(word)), [...words].join(" "));
  const readme = read("README.md");
  const missing = [...words].filter((word) => !new RegExp(`(?<![\\w-])${word}(?![\\w-])`).test(readme));
  assert.deepEqual(missing, [], "in the MCP server, but not in packages/mcp/README.md");
});

test("the setup commands name the scoped package, never the bare command, which nobody has reserved", () => {
  assert.doesNotMatch(read("README.md"), /npx (?:-y )?reincarn8/);
});
