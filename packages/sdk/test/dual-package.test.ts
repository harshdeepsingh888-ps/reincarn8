import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { FakeFetch } from "./helpers/fake-fetch";

/**
 * The published builds, CommonJS (dist/*.js) and ESM (dist/*.mjs), loaded
 * in one process, as a CommonJS project does when a .mts script imports the
 * SDK and its .ts agent code requires it. What one build starts, the other
 * must see: a replay started from one serves a call the other wrapped.
 * Needs the build (npm run build), which CI runs before the tests.
 */

const dist = path.join(__dirname, "..", "dist");
const built = ["index.js", "index.mjs", "testing.js", "testing.mjs"].every((file) => existsSync(path.join(dist, file)));

interface Reincarn8Like {
  trace<T>(name: string, fn: () => Promise<T>): Promise<T>;
}
interface Sdk {
  createReincarn8(options: {
    enabled?: boolean;
    apiKey?: string;
    baseUrl?: string;
    fetch?: FakeFetch["fetch"];
    logger?: () => void;
  }): Reincarn8Like & { flush(): Promise<void> };
  wrapOpenAI<T>(client: T, options?: { reincarn8?: Reincarn8Like }): T;
  reincarn8Middleware(options: { reincarn8: Reincarn8Like }): {
    wrapStream(options: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown[] };
      model: unknown;
    }): Promise<{ stream: ReadableStream<unknown> }>;
  };
  traceTools<T>(tools: T, options: { reincarn8: Reincarn8Like }): T;
}
interface Testing {
  cassetteTest(options: {
    reincarn8: Reincarn8Like;
    cassette: string;
    run: () => Promise<unknown>;
    record?: "all" | "none";
  }): Promise<{ recorded: boolean; value: unknown; replay?: { calls: { cached: number; live: number; blocked: number } } }>;
}

const COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  model: "gpt-test-2026-01-01",
  choices: [{ index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
};

/** A client whose create answers COMPLETION, counting the real calls. */
function fakeClient() {
  const made = { calls: 0 };
  const client = {
    chat: {
      completions: {
        create: async (_request: unknown) => {
          made.calls += 1;
          return COMPLETION;
        },
      },
    },
  };
  return { client, made };
}

async function load(): Promise<{ cjs: Sdk; esm: Sdk; cjsTesting: Testing; esmTesting: Testing }> {
  const importEsm = (file: string): Promise<unknown> => import(pathToFileURL(path.join(dist, file)).href);
  return {
    // The CommonJS build, as a CommonJS project loads it.
    cjs: require(path.join(dist, "index.js")) as Sdk,
    esm: (await importEsm("index.mjs")) as Sdk,
    cjsTesting: require(path.join(dist, "testing.js")) as Testing,
    esmTesting: (await importEsm("testing.mjs")) as Testing,
  };
}

test(
  "a replay started from one build serves the calls a client wrapped by the other made",
  { skip: built ? false : "the SDK is not built: run npm run build -w @reincarn8/sdk" },
  async (t) => {
    const { cjs, esm, cjsTesting, esmTesting } = await load();
    assert.notEqual(cjs.wrapOpenAI, esm.wrapOpenAI, "two builds, as in a CommonJS project");
    const dir = mkdtempSync(path.join(tmpdir(), "reincarn8-dual-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const cases = [
      // The agent's module wraps with the CommonJS build and no reincarn8 (the default: the latest one created);
      // the script creates it with the ESM build and runs the test with the ESM testing entry.
      { name: "cjs-wraps-default", wrap: cjs, create: esm, testing: esmTesting, explicit: false },
      // The other way round, with the Reincarn8 passed to the wrapper.
      { name: "esm-wraps-explicit", wrap: esm, create: cjs, testing: cjsTesting, explicit: true },
    ];
    for (const each of cases) {
      const { client, made } = fakeClient();
      // Wrapped first, at import time, as agent modules do.
      let r8: Reincarn8Like | undefined;
      const openai = each.explicit ? undefined : each.wrap.wrapOpenAI(client);
      r8 = each.create.createReincarn8({ enabled: false, logger: () => {} });
      const wrapped = openai ?? each.wrap.wrapOpenAI(client, { reincarn8: r8 });
      const at = r8;
      const run = () =>
        at.trace("agent", async () => {
          const completion = (await wrapped.chat.completions.create({ model: "gpt-test", messages: [] })) as typeof COMPLETION;
          return completion.choices[0]?.message.content;
        });
      const cassette = path.join(dir, `${each.name}.cassette.json`);

      const recorded = await each.testing.cassetteTest({ reincarn8: at, cassette, run, record: "all" });
      assert.deepEqual([recorded.recorded, recorded.value, made.calls], [true, "Hello!", 1], each.name);

      const replayed = await each.testing.cassetteTest({ reincarn8: at, cassette, run, record: "none" });
      assert.equal(replayed.value, "Hello!", each.name);
      // The model call came from the cassette: it was recorded and served, not made again.
      assert.deepEqual(replayed.replay?.calls, { cached: 1, live: 1, blocked: 0 }, each.name);
      assert.equal(made.calls, 1, each.name);
    }
  },
);

test(
  "a tool traced by one build joins the model call the other build's middleware streamed, outside the trace",
  { skip: built ? false : "the SDK is not built: run npm run build -w @reincarn8/sdk" },
  async () => {
    const { cjs, esm } = await load();
    for (const [middlewareSdk, toolsSdk, name] of [
      [esm, cjs, "esm-middleware"],
      [cjs, esm, "cjs-middleware"],
    ] as const) {
      const transport = new FakeFetch();
      const r8 = middlewareSdk.createReincarn8({
        apiKey: "at_test_key",
        baseUrl: "http://reincarn8.test",
        fetch: transport.fetch,
        logger: () => {},
      });
      const ran: string[] = [];
      const tools = toolsSdk.traceTools(
        {
          weather: {
            execute: async ({ city }: { city: string }, _options: { toolCallId: string; messages: unknown[] }) => {
              ran.push(city);
              return `${city}: 12C`;
            },
          },
        },
        { reincarn8: r8 },
      );
      const id = `call-${name}`;
      const input = '{"city": "Oslo"}';
      const parts = [
        { type: "stream-start", warnings: [] },
        { type: "tool-call", toolCallId: id, toolName: "weather", input },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
        },
      ];
      const { stream } = await r8.trace("agent", () =>
        middlewareSdk.reincarn8Middleware({ reincarn8: r8 }).wrapStream({
          doStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                for (const part of parts) controller.enqueue(part);
                controller.close();
              },
            }),
          }),
          params: { prompt: [] },
          model: { specificationVersion: "v4", provider: "mock.chat", modelId: "mock-model-1" },
        }),
      );
      // The stream is read, and the tool run, after the trace returned.
      const reader = stream.getReader();
      while (!(await reader.read()).done) {
        // Read to the end.
      }
      await tools.weather.execute({ city: "Oslo" }, { toolCallId: id, messages: [] });
      await r8.flush();

      assert.deepEqual(ran, ["Oslo"], name);
      const spans = transport.spans;
      const agent = spans.find((span) => span.name === "agent");
      const weather = spans.find((span) => span.name === "weather");
      assert.ok(agent !== undefined && weather !== undefined, name);
      assert.equal(weather.traceId, agent.traceId, name);
      assert.equal(weather.parentSpanId, agent.spanId, name);
    }
  },
);

test("a build of another version sharing the state warns once", async () => {
  const { sharedState } = await import("../src/shared-state");
  const key = Symbol.for("reincarn8.sdk.state");
  const holder = globalThis as unknown as Record<symbol, unknown>;
  const saved = Object.getOwnPropertyDescriptor(holder, key);
  try {
    delete holder[key];
    const warnings: string[] = [];
    const first = sharedState((message) => warnings.push(message));
    assert.equal(warnings.length, 0, "the first build to load makes it, silently");
    // As if the other build, of another version, had made it.
    delete holder[key];
    Object.defineProperty(holder, key, { value: { ...first, version: "0.0.1", warned: new Set<string>() }, configurable: true });
    const shared = sharedState((message) => warnings.push(message));
    sharedState((message) => warnings.push(message));
    assert.equal(shared.version, "0.0.1");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /Two versions of @reincarn8\/sdk are loaded in this process \(0\.0\.1 and \d+\.\d+\.\d+\)/);

    // Made by an older build, with no tool call contexts yet: they are added, and kept.
    delete holder[key];
    const { toolCallContexts: _dropped, ...older } = first;
    Object.defineProperty(holder, key, { value: { ...older, version: "0.0.1", warned: new Set<string>(["0.0.0"]) }, configurable: true });
    const upgraded = sharedState(() => {});
    assert.ok(upgraded.toolCallContexts instanceof Map);
    assert.equal(sharedState(() => {}).toolCallContexts, upgraded.toolCallContexts);
  } finally {
    delete holder[key];
    if (saved !== undefined) {
      Object.defineProperty(holder, key, saved);
    }
  }
});
