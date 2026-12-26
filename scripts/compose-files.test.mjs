// The two self-hosting compose files give the server the same environment.
//
// docker-compose.image.yml runs the published image and docker-compose.full.yml
// builds it from a clone; one replaces the other on the same database, so a
// setting one passes on and the other drops would change a server's behavior
// on the switch. Every REINCARN8_* setting they pass on must also be in the
// table of docs/SELF_HOSTING.md. The files are read as text, line by line: no
// YAML parser.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILES = ["docker-compose.image.yml", "docker-compose.full.yml"];

/** The variable names under the server service's `environment:`, in order. */
export function serverEnvironment(text) {
  const lines = text.split(/\r?\n/);
  const server = lines.indexOf("  server:");
  assert.notEqual(server, -1, "no server service");
  let i = server + 1;
  while (i < lines.length && lines[i] !== "    environment:") {
    assert.ok(!/^ {0,2}\S/.test(lines[i]), "the server service has no environment:");
    i += 1;
  }
  const names = [];
  for (i += 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const entry = /^ {6}([A-Z0-9_]+):/.exec(line);
    if (!entry) break;
    names.push(entry[1]);
  }
  return names;
}

const environments = COMPOSE_FILES.map((file) => serverEnvironment(readFileSync(join(root, file), "utf8")));

test("both compose files give the server the same variables", () => {
  assert.ok(environments[0].length > 0);
  assert.deepEqual(environments[1], environments[0]);
});

test("every REINCARN8_* variable they pass on is in SELF_HOSTING.md's table", () => {
  const docs = readFileSync(join(root, "docs", "SELF_HOSTING.md"), "utf8");
  for (const name of environments[0].filter((name) => name.startsWith("REINCARN8_"))) {
    assert.ok(docs.includes(`| \`${name}\` |`), `${name} is not in docs/SELF_HOSTING.md's table`);
  }
});

test("serverEnvironment reads only the server's list, skipping comments", () => {
  const text = [
    "services:",
    "  postgres:",
    "    environment:",
    "      POSTGRES_DB: x",
    "  server:",
    "    image: x",
    "    environment:",
    "      # a comment",
    "      A: \"1\"",
    "",
    "      B:",
    "    ports:",
    "      - \"1:1\"",
  ].join("\n");
  assert.deepEqual(serverEnvironment(text), ["A", "B"]);
});
