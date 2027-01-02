import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { readCassette, renderTree } from "../../cli/src/cassette";
// The SDK from source, as an application would use it.
import { createReincarn8 } from "../../sdk/src/index";
import { replaySnippet } from "../../web/src/lib/replay";

// The whole way: runs recorded with the SDK, stored by the real server on
// PostgreSQL, and read by the built command over stdio.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;
const SERVER_DIR = path.resolve("..", "server");
const BIN = path.resolve("bin/reincarn8-mcp.js");

interface RunningServer {
  baseUrl: string;
  apiKey: string;
}

/** The server on a free port of this machine, and a key of a new project. Set up with the server's own scripts. */
async function startServer(t: TestContext): Promise<RunningServer> {
  const env = { ...process.env, DATABASE_URL: TEST_DATABASE_URL, REINCARN8_FIRST_KEY: "off" };
  const script = (...args: string[]) =>
    execFileSync(process.execPath, ["--import", "tsx", ...args], { cwd: SERVER_DIR, env, encoding: "utf8" });
  script("src/config/migrate.ts");
  const project = `mcp-${randomUUID()}`;
  const apiKey = /^\s*(at_[A-Za-z0-9_-]{20,})\s*$/m.exec(script("src/scripts/create-key.ts", "--project", project))?.[1];
  assert.ok(apiKey !== undefined, "keys:create printed no key");

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");

  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: SERVER_DIR,
    env: { ...env, HOST: "127.0.0.1", PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  server.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, "exit");
    }
    // The project's key, traces and spans go with it. Run from the server's folder, which has pg.
    const remove = `const { Client } = require("pg"); const client = new Client({ connectionString: process.env.DATABASE_URL });
      client.connect().then(() => client.query("DELETE FROM projects WHERE name = $1", [process.argv[1]])).then(({ rowCount }) => {
        console.log(rowCount);
        return client.end();
      });`;
    const removed = execFileSync(process.execPath, ["-e", remove, project], { cwd: SERVER_DIR, env, encoding: "utf8" });
    assert.equal(removed.trim(), "1", "the test's project was removed");
  });
  const deadline = Date.now() + 30_000;
  while (!output.includes("Reincarn8 listening on")) {
    if (server.exitCode !== null || Date.now() > deadline) {
      throw new Error(`The server did not start:\n${output}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { baseUrl: `http://127.0.0.1:${port}`, apiKey };
}

test(
  "a coding agent finds a recorded failure on the real server, over stdio",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set" : false, timeout: 90_000 },
  async (t) => {
    const { baseUrl, apiKey } = await startServer(t);
    const r8 = createReincarn8({ baseUrl, apiKey });
    const plan = r8.wrap(async (question: string) => ({ city: question.includes("Oslo") ? "Oslo" : "Paris" }), { name: "plan", kind: "llm" });
    let calls = 0;
    const weather = r8.wrap(
      async (city: string) => {
        calls += 1;
        // The first run's first call fails and is tried again; the second run's always fails.
        if (calls !== 2) throw new Error(`weather API timed out for ${city}`);
        return { city, temperatureC: 4 };
      },
      { name: "get_weather", kind: "tool" },
    );
    const agent = (retry: boolean) =>
      r8.trace("weather agent", { kind: "agent" }, async () => {
        const { city } = await plan("Do I need a coat in Oslo?");
        return retry ? weather(city).catch(() => weather(city)) : weather(city);
      });
    assert.deepEqual(await agent(true), { city: "Oslo", temperatureC: 4 });
    await assert.rejects(agent(false), /timed out for Oslo/);
    await r8.flush();

    const client = new Client({ name: "test", version: "0" });
    t.after(() => client.close());
    const env = { ...(process.env as Record<string, string>), REINCARN8_BASE_URL: baseUrl, REINCARN8_API_KEY: apiKey };
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env, stderr: "ignore" }));
    const call = async (name: string, args: Record<string, unknown>): Promise<string[]> => {
      const result = await client.callTool({ name, arguments: args });
      const texts = (result.content as Array<{ text: string }>).map(({ text }) => text);
      assert.notEqual(result.isError, true, texts.join("\n"));
      return texts;
    };

    const [both = ""] = await call("list_traces", {});
    assert.equal(both.split("\n").length, 2);
    const [failed = ""] = await call("list_traces", { status: "error", name: "WEATHER" });
    const traceId = /^([0-9a-f]{32}) {2}weather agent {2}error {2}\S+Z {2}\d+ ms {2}3 spans$/.exec(failed)?.[1] ?? "";
    assert.notEqual(traceId, "", failed);

    const [found = ""] = await call("list_traces", { contains: "TIMED OUT for oslo" });
    assert.match(found, new RegExp(`^${traceId} [^\\n]*\\n {2}get_weather \\[[0-9a-f]{16}\\], error: .*timed out for Oslo`));

    const [failure = ""] = await call("find_failure", { traceId });
    const spanId = /^The run failed at get_weather \[([0-9a-f]{16})\]\./.exec(failure)?.[1] ?? "";
    assert.match(failure, /\nError:\nError: weather API timed out for Oslo\n/);

    const [step = ""] = await call("get_span", { traceId, spanId });
    assert.match(step, /^tool {2}get_weather {2}error [^]*\nInput:\n[^]*Oslo[^]*\nOutput:\n\(not recorded\)/);

    // The recovered run failed nowhere, and its tree is what `reincarn8 inspect` prints of its cassette.
    const recovered = both.split("\n").find((line) => !line.startsWith(traceId))?.slice(0, 32) ?? "";
    assert.match((await call("find_failure", { traceId: recovered })).join(), /did not fail[^]*recovered from:\n- get_weather \[/);
    for (const id of [traceId, recovered]) {
      const response = await fetch(`${baseUrl}/v1/traces/${id}/cassette`, { headers: { authorization: `Bearer ${apiKey}` } });
      const cassette = readCassette(await response.json());
      assert.ok(typeof cassette !== "string", String(cassette));
      assert.deepEqual(await call("get_trace", { traceId: id }), [renderTree(cassette).join("\n")]);
    }

    // A check says that the recovered run, which ended without an error, was wrong all the same.
    assert.equal(await r8.score(recovered, { name: "right city", good: false, value: 0.2, note: "Oslo, not Pune" }), true);
    assert.match((await call("list_traces", { score: "bad" })).join(), new RegExp(`^${recovered} {2}weather agent {2}ok [^\\n]* scored bad$`));
    assert.equal((await call("get_trace", { traceId: recovered }))[1], "The run is scored bad:\n- right city: bad (0.2): Oslo, not Pune");
    assert.match((await call("list_traces", { score: "none" })).join(), new RegExp(`^${traceId} [^\\n]*$`));

    const [script, notes = ""] = await call("replay_snippet", { traceId, spanId });
    assert.equal(script, replaySnippet(traceId, spanId));
    assert.match(notes, /^1 step before this span is served from the recording/);

    // The fix, and its replay from the step that failed: found, compared with the failure, and made a test.
    assert.match((await call("test_snippet", { traceId })).join(), new RegExp(`^This run failed, [^]*get_weather \\[${spanId}\\]`));
    calls = 1;
    const replay = await r8.replay({ sourceTraceId: traceId, fromSpanId: spanId, liveTools: ["get_weather"] }, () => agent(false));
    assert.deepEqual(replay.outcome, { ok: true, value: { city: "Oslo", temperatureC: 4 } });
    await r8.flush();
    const [fixed = ""] = await call("list_traces", { replayOf: traceId });
    assert.match(fixed, new RegExp(`^${replay.traceId} {2}weather agent {2}ok [^\\n]* replay of ${traceId}$`));
    const [compared = ""] = await call("compare_traces", { base: traceId, head: replay.traceId });
    assert.match(compared, /\nThe head is a replay of the base: 1 step was served from the recording[^\n]*\.\nThey first go apart at get_weather: ok in one run and failed in the other/);
    assert.match(compared, new RegExp(`\\n- status: tool {2}get_weather {2}other [^\\n]* {2}base \\[${spanId}\\], head \\[[0-9a-f]{16}\\]`));
    const [file = "", steps = ""] = await call("test_snippet", { traceId: replay.traceId });
    assert.match(file, /toolCalled\("get_weather"\)/);
    assert.ok(steps.includes(`npx reincarn8 pull ${replay.traceId} -o test/cassettes/weather-agent-`), steps);
  },
);
