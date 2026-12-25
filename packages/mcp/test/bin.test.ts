import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// These tests run the package's command, bin/reincarn8-mcp.js, which loads
// the built dist/main.js, as an MCP client does.
const BIN = path.resolve("bin/reincarn8-mcp.js");
const KEY = "at_test_key_never_printed";
const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

function environment(settings: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !["REINCARN8_API_KEY", "REINCARN8_BASE_URL", "PORT"].includes(name)) env[name] = value;
  }
  return { ...env, ...settings };
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the command with `input` on its stdin, which then ends. */
function run(args: string[], settings: Record<string, string> = {}, input = ""): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: environment(settings) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("--help, --version and an unknown argument", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /REINCARN8_API_KEY {4}an API key[^]*REINCARN8_BASE_URL {3}the server/);
  assert.deepEqual(await run(["--version"]), { code: 0, stdout: `${version}\n`, stderr: "" });
  const unknown = await run(["serve"]);
  assert.deepEqual([unknown.code, unknown.stdout], [2, ""]);
  assert.match(unknown.stderr, /unknown argument "serve"/);
});

test("only the protocol is on stdout, the key is on neither stream, and it exits when the client goes", async () => {
  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  };
  const served = await run([], { REINCARN8_API_KEY: KEY, PORT: "4321" }, `${JSON.stringify(initialize)}\n`);
  assert.equal(served.code, 0);
  const messages = served.stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as { id: number; result: { serverInfo: unknown } });
  assert.deepEqual(messages.map(({ id, result }) => [id, result.serverInfo]), [[1, { name: "reincarn8", version }]]);
  assert.equal(served.stderr.trim(), `reincarn8-mcp ${version}: reading traces from http://127.0.0.1:4321`);
  assert.equal(`${served.stdout}${served.stderr}`.includes(KEY), false);
});

test("an MCP client starts it, and its tools read the server the environment names", async (t) => {
  const seen: Array<string | undefined> = [];
  const http = createServer((request, response) => {
    seen.push(request.url, request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ traces: [], nextCursor: null }));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const client = new Client({ name: "test", version: "0" });
  t.after(async () => {
    await client.close();
    http.close();
  });
  const env = environment({
    REINCARN8_API_KEY: ` ${KEY} `,
    REINCARN8_BASE_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}/`,
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env, stderr: "ignore" }));
  assert.equal((await client.listTools()).tools.length, 5);
  assert.deepEqual((await client.callTool({ name: "list_traces", arguments: {} })).content, [
    { type: "text", text: "No runs are recorded in this project." },
  ]);
  assert.deepEqual(seen, ["/v1/traces?limit=20", `Bearer ${KEY}`]);
});

test("with a setting missing or wrong it still starts, and the first call says which", async () => {
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_traces", arguments: {} } },
  ];
  const input = requests.map((request) => `${JSON.stringify(request)}\n`).join("");
  for (const [settings, problem] of [
    [{}, /REINCARN8_API_KEY is not set/],
    [{ REINCARN8_API_KEY: KEY, REINCARN8_BASE_URL: "http://user:secret@example.com" }, /REINCARN8_BASE_URL [^]*is not an http\(s\) URL/],
  ] as Array<[Record<string, string>, RegExp]>) {
    const { stdout, stderr } = await run([], settings, input);
    const answered = stdout.trimEnd().split("\n").map((line) => JSON.parse(line) as { id: number; result: { isError?: boolean; content?: Array<{ text: string }> } });
    const result = answered.find(({ id }) => id === 2)?.result;
    assert.equal(result?.isError, true);
    assert.match(result.content?.[0]?.text ?? "", problem);
    assert.match(stderr, problem);
    assert.equal(`${stdout}${stderr}`.includes("secret"), false);
  }
});
