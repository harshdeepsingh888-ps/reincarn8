import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTest, outputCheck } from "../../../packages/web/src/lib/make-test";

// The viewer's "Make this a test" for this agent's recording, used the way
// its panel says: save the test file, put the cassette where it reads it,
// fill in the TODOs, run it. It must pass.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const recording = path.join(root, "test", "cassettes", "weather.cassette.json");

interface CassetteSpan {
  spanId: string;
  parentSpanId: string | null;
  kind: string;
  name: string;
  output?: unknown;
  attributes: Record<string, unknown>;
}

test("the test the viewer makes for this agent's run passes, once its TODOs are filled in", (t) => {
  const cassette = JSON.parse(readFileSync(recording, "utf8")) as { trace: { traceId: string }; spans: CassetteSpan[] };
  const rootSpan = cassette.spans.find((span) => span.parentSpanId === null);
  assert.ok(rootSpan);
  // The agent's own tool calls, as the panel lists them.
  const tools = [...new Set(cassette.spans.filter((span) => span.parentSpanId === rootSpan.spanId && span.kind === "tool").map((span) => span.name))];
  const output = outputCheck(rootSpan.output as never, rootSpan.attributes as never);
  // runAgent returns { answer, traceId } but sets { answer } as the output: no check of either.
  assert.equal(output, null);
  const { typescript } = makeTest({ traceId: cassette.trace.traceId, name: "weather-agent", tools, output });

  // What a user fills in: the agent's real entry point and arguments.
  const filled = [
    ['import { runAgent } from "../src/agent";', 'import { createFixedWeatherApi, runAgent } from "../src/agent";\nimport { createFakeOpenAI } from "../src/fake-openai";'],
    ["run: () => runAgent(r8),", "run: () => runAgent(r8, createFakeOpenAI(), { weatherApi: createFixedWeatherApi() }),"],
  ].reduce((code, [todo, done]) => {
    assert.ok(code.includes(todo as string), `the generated test has no ${todo}`);
    return code.replace(todo as string, done as string);
  }, typescript.code);

  const testFile = path.join(root, typescript.fileName);
  const cassetteFile = path.join(root, typescript.cassettePath);
  t.after(() => {
    rmSync(testFile, { force: true });
    rmSync(cassetteFile, { force: true });
  });
  writeFileSync(testFile, filled, "utf8");
  copyFileSync(recording, cassetteFile);

  // Its own test run, offline; not this run's child test context.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.REINCARN8_RECORD;
  delete env.REINCARN8_API_KEY;
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const run = spawnSync(process.execPath, [tsx, "--test", "--test-reporter=tap", typescript.fileName], { cwd: root, env, encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /# pass 1\b/);
  assert.match(run.stdout, /# fail 0\b/);
});
