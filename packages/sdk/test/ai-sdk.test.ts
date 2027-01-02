import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  APICallError,
  type LanguageModelV4GenerateResult,
  type LanguageModelV4Middleware,
  type LanguageModelV4StreamPart,
  type LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { generateText, jsonSchema, Output, stepCountIs, streamText, tool, wrapLanguageModel, type ToolSet } from "ai";
import { version as aiVersion } from "ai/package.json";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";

import { OUTPUT_SOURCE_ATTRIBUTE, REPLAY_MODE_ATTRIBUTE } from "../src/attributes";
import { AI_SDK_ERROR_RETRYABLE_ATTRIBUTE, AI_SDK_STRUCTURED_OUTPUT_ATTRIBUTE } from "../src/ai-sdk";
import { reincarn8Middleware, ReplaySetupError, traceTools } from "../src/index";
import type { Cassette, CassetteSpan } from "../src/replay/types";
import type { Reincarn8, ExportedSpan } from "../src/types";
import { toCassette } from "./helpers/cassette";
import { createTestTrace, only } from "./helpers/test-trace";

/**
 * The Vercel AI SDK integration, against the real `ai` package and its
 * mock model: what model calls and tool executions record, and how they
 * replay. The lockfile has ai 7. .github/workflows/newest-clients.yml runs
 * this file against ai 6 as well, whose names say V3 where ai 7's say V4.
 */
const AI_6 = aiVersion.startsWith("6.");

// The middleware fits the types of both: the typecheck checks it.
const middleware: LanguageModelV4Middleware = reincarn8Middleware();
const middlewareOf6: import("@ai-sdk/provider").LanguageModelV3Middleware = reincarn8Middleware();
void [middleware, middlewareOf6];

const TIMESTAMP = new Date("2026-03-04T05:06:07.000Z");

function usage(input: number, output: number): LanguageModelV4Usage {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  };
}

function askWeather(id: string, ...cities: string[]): LanguageModelV4GenerateResult {
  return {
    content: cities.map((city, index) => ({
      type: "tool-call" as const,
      toolCallId: `${id}-${index}`,
      toolName: "weather",
      // Not JSON.stringify's spacing: the text is kept as the model sent it.
      input: `{"city": "${city}"}`,
    })),
    finishReason: { unified: "tool-calls", raw: "tool_calls" },
    usage: usage(10, 5),
    response: { id: `resp-${id}`, modelId: "mock-model-1", timestamp: TIMESTAMP },
    warnings: [],
  };
}

function answer(text: string): LanguageModelV4GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: usage(20, 7),
    response: { id: "resp-answer", modelId: "mock-model-1", timestamp: TIMESTAMP },
    warnings: [],
  };
}

function mockModel(options: ConstructorParameters<typeof MockLanguageModelV4>[0]): MockLanguageModelV4 {
  return new MockLanguageModelV4({ provider: "mock.chat", modelId: "mock-model-1", ...options });
}

/** The weather tool; `ran` lists the cities it really ran for. */
function weatherTool(ran: string[]) {
  return tool({
    description: "The current weather in a city",
    inputSchema: jsonSchema<{ city: string }>({
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    }),
    execute: async ({ city }: { city: string }) => {
      ran.push(city);
      return `${city}: 12C`;
    },
  });
}

function tracedTools(ran: string[], at: Reincarn8) {
  return traceTools(
    {
      weather: weatherTool(ran),
      // No execute: left as it is.
      handOff: tool({ description: "Hand the question to a person", inputSchema: jsonSchema({ type: "object" }) }),
    },
    { reincarn8: at },
  );
}

function traced(model: MockLanguageModelV4, at: Reincarn8) {
  return wrapLanguageModel({ model, middleware: reincarn8Middleware({ reincarn8: at }) });
}

/** The agent: asks about Oslo, with up to three model calls. */
function weatherAgent(at: Reincarn8, model: MockLanguageModelV4, tools: ToolSet) {
  return at.trace("agent", async () => {
    const result = await generateText({
      model: traced(model, at),
      tools,
      prompt: "What is the weather in Oslo?",
      stopWhen: stepCountIs(3),
    });
    return at.span("finish", () => result.text);
  });
}

function ofKind(spans: readonly ExportedSpan[], kind: string): ExportedSpan[] {
  return spans.filter((span) => span.kind === kind).sort((a, b) => a.sequence - b.sequence);
}

async function record(model: MockLanguageModelV4, ran: string[] = []): Promise<{ cassette: Cassette; spans: ExportedSpan[] }> {
  const recorder = createTestTrace();
  await weatherAgent(recorder.at, model, tracedTools(ran, recorder.at));
  const spans = await recorder.sent();
  return { cassette: toCassette(spans), spans };
}

function spanNamed(cassette: Cassette, name: string, index = 0): CassetteSpan {
  const span = cassette.spans.filter((candidate) => candidate.name === name)[index];
  assert.ok(span, `no recorded span ${name}`);
  return span;
}

describe("reincarn8Middleware and traceTools", () => {
  test("generateText records one llm span per model call and a tool span per execution, in the trace", async () => {
    const ran: string[] = [];
    const { spans } = await record(mockModel({ doGenerate: [askWeather("call-1", "Oslo"), answer("12C in Oslo.")] }), ran);

    const agent = only(spans, "agent");
    const [first, second] = ofKind(spans, "llm");
    const weather = only(spans, "weather");
    assert.ok(first && second);
    assert.deepEqual(ran, ["Oslo"]);
    for (const span of [first, weather, second]) {
      assert.equal(span.parentSpanId, agent.spanId);
      assert.equal(span.traceId, agent.traceId);
    }
    assert.ok(first.sequence < weather.sequence && weather.sequence < second.sequence);

    assert.equal(first.name, "chat mock-model-1");
    assert.equal(first.model, "mock-model-1");
    assert.equal(first.provider, "mock");
    assert.equal(first.inputTokens, 10);
    assert.equal(first.outputTokens, 5);
    assert.equal(second.inputTokens, 20);
    assert.deepEqual(first.output, [
      { type: "tool-call", toolCallId: "call-1-0", toolName: "weather", input: '{"city": "Oslo"}' },
    ]);
    assert.deepEqual(second.output, [{ type: "text", text: "12C in Oslo." }]);
    assert.deepEqual(first.attributes?.["reincarn8.ai_sdk.finish_reason"], { unified: "tool-calls", raw: "tool_calls" });
    assert.deepEqual(first.attributes?.["reincarn8.ai_sdk.response"], {
      id: "resp-call-1",
      modelId: "mock-model-1",
      timestamp: TIMESTAMP.toISOString(),
    });
    assert.deepEqual(first.attributes?.["gen_ai.response.finish_reasons"], ["tool-calls"]);

    // The input: the prompt and the tools as the model is told them.
    const input = first.input as Record<string, unknown>;
    assert.ok(Array.isArray(input.prompt));
    assert.deepEqual(input.tools, [
      {
        name: "weather",
        description: "The current weather in a city",
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
      { name: "handOff", description: "Hand the question to a person", inputSchema: { type: "object" } },
    ]);
    assert.equal("headers" in input, false);

    assert.deepEqual(weather.input, { city: "Oslo" });
    assert.equal(weather.output, "Oslo: 12C");
  });

  test("bytes in a prompt are recorded as their size and hash, and headers never", async () => {
    const recorder = createTestTrace();
    const model = mockModel({ doGenerate: [answer("A cat.")] });
    await recorder.at.trace("agent", () =>
      generateText({
        model: traced(model, recorder.at),
        headers: { authorization: "Bearer secret" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is this?" },
              { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) },
            ],
          },
        ],
      }),
    );
    const llm = ofKind(await recorder.sent(), "llm")[0];
    const text = JSON.stringify(llm?.input);
    assert.match(text, /"reincarn8\.bytes":3,"sha256":"039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81"/);
    assert.doesNotMatch(text, /secret|authorization/);
  });

  test("streamText read after the trace returned: its tools and next model call stay in the trace", async () => {
    const recorder = createTestTrace();
    const ran: string[] = [];
    const model = mockModel({
      doStream: [
        { stream: convertArrayToReadableStream(toolCallParts("call-1", "Oslo")) },
        { stream: convertArrayToReadableStream(answerParts("12C in Oslo.")) },
      ],
    });
    const at = recorder.at;
    // The trace returns the stream; it is read once the trace is over.
    const result = await at.trace("agent", () =>
      streamText({
        model: traced(model, at),
        tools: tracedTools(ran, at),
        prompt: "What is the weather in Oslo?",
        stopWhen: stepCountIs(3),
      }),
    );
    assert.equal(await result.text, "12C in Oslo.");

    const spans = await recorder.sent();
    const agent = only(spans, "agent");
    const [first, second] = ofKind(spans, "llm");
    const weather = only(spans, "weather");
    assert.deepEqual(ran, ["Oslo"]);
    for (const span of [first, weather, second]) {
      assert.equal(span?.traceId, agent.traceId);
      assert.equal(span?.parentSpanId, agent.spanId);
    }
    assert.equal(first?.inputTokens, 10);
    assert.deepEqual(first?.output, [
      { type: "tool-call", toolCallId: "call-1", toolName: "weather", input: '{"city": "Oslo"}' },
    ]);
    assert.deepEqual(second?.output, [
      { type: "reasoning", text: "Looked it up." },
      { type: "text", text: "12C in Oslo." },
    ]);
  });

  test("a tool run where its model call's context is lost still joins that call's trace", async () => {
    const recorder = createTestTrace();
    const at = recorder.at;
    const ran: string[] = [];
    const tools = tracedTools(ran, at);
    const { stream } = await at.trace("agent", () =>
      reincarn8Middleware({ reincarn8: at }).wrapStream({
        doStream: async () => ({ stream: convertArrayToReadableStream(toolCallParts("call-9", "Oslo")) }),
        params: { prompt: [] },
        model: mockModel({}),
      }),
    );
    // The stream is read, and the tool run, outside the trace.
    const reader = stream.getReader();
    while (!(await reader.read()).done) {
      // Read to the end.
    }
    const execute = tools.weather.execute;
    assert.ok(execute);
    await execute({ city: "Oslo" }, { toolCallId: "call-9", messages: [] } as unknown as Parameters<typeof execute>[1]);

    const spans = await recorder.sent();
    assert.deepEqual(ran, ["Oslo"]);
    assert.equal(only(spans, "weather").parentSpanId, only(spans, "agent").spanId);
    assert.equal(only(spans, "chat mock-model-1").parentSpanId, only(spans, "agent").spanId);
  });

  test("a replay from the tool serves the model call before it, runs the tool, and blocks a new tool call after it", async () => {
    const { cassette } = await record(mockModel({ doGenerate: [askWeather("call-1", "Oslo"), answer("12C in Oslo.")] }));

    const replayer = createTestTrace();
    const ran: string[] = [];
    // After the replay point the model asks for another city.
    const model = mockModel({ doGenerate: [askWeather("call-2", "Bergen"), answer("Done.")] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "weather").spanId }, () =>
      weatherAgent(replayer.at, model, tracedTools(ran, replayer.at)),
    );

    assert.equal(result.outcome.ok, true);
    // The first model call was served: the model was first called after the tool ran.
    assert.equal(model.doGenerateCalls.length, 2);
    assert.match(JSON.stringify(model.doGenerateCalls[0]?.prompt), /Oslo: 12C/);
    assert.deepEqual(ran, ["Oslo"]);
    assert.deepEqual(
      result.steps.map((step) => [step.name, step.mode]),
      [
        ["agent", "live"],
        ["chat mock-model-1", "cached"],
        ["weather", "live"],
        ["chat mock-model-1", "live"],
        ["weather", "blocked"],
        ["chat mock-model-1", "live"],
        ["finish", "live"],
      ],
    );
    const blocked = (await replayer.sent()).find((span) => span.name === "weather" && span.status === "error");
    assert.equal(blocked?.error?.type, "ReplayBlockedError");
    const served = ofKind(await replayer.sent(), "llm")[0];
    assert.equal(served?.attributes?.[REPLAY_MODE_ATTRIBUTE], "cached");
    assert.equal(served?.inputTokens, undefined);
  });

  test("parallel tool calls are served by their input, whatever order they start in", async () => {
    const { cassette } = await record(
      mockModel({ doGenerate: [askWeather("call-1", "Oslo", "Bergen"), answer("12C in both.")] }),
    );

    const replayer = createTestTrace();
    const ran: string[] = [];
    const tools = tracedTools(ran, replayer.at);
    const execute = tools.weather.execute;
    assert.ok(execute);
    // In the replay, Oslo's call starts after Bergen's.
    const reordered = {
      ...tools,
      weather: {
        ...tools.weather,
        execute: async (input: { city: string }, options: Parameters<typeof execute>[1]) => {
          if (input.city === "Oslo") {
            await delay(20);
          }
          return execute(input, options);
        },
      },
    };
    const model = mockModel({ doGenerate: [] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      weatherAgent(replayer.at, model, reordered),
    );

    assert.equal(result.outcome.ok, true);
    assert.deepEqual(result.divergences, []);
    assert.deepEqual(ran, []);
    assert.equal(model.doGenerateCalls.length, 0);
    const outputs = (await replayer.sent())
      .filter((span) => span.name === "weather")
      .map((span) => [span.input, span.output, span.attributes?.[REPLAY_MODE_ATTRIBUTE]]);
    assert.deepEqual(outputs, [
      [{ city: "Bergen" }, "Bergen: 12C", "cached"],
      [{ city: "Oslo" }, "Oslo: 12C", "cached"],
    ]);
  });

  test("the text a provider names for the structured output is served again, apart from the drafts before it", { skip: AI_6 && "ai 7 added it" }, async () => {
    const agent = (at: Reincarn8, model: MockLanguageModelV4) =>
      at.trace("agent", async () => {
        const output = Output.object({ schema: jsonSchema<{ city: string }>({ type: "object" }) });
        return (await generateText({ model: traced(model, at), prompt: "Where?", output })).output;
      });
    const text = (...texts: string[]) => texts.map((one) => ({ type: "text" as const, text: one }));
    const source = { type: "source" as const, sourceType: "url" as const, id: "1", url: "https://example.test" };
    const draft = { type: "text" as const, text: 'Maybe {"city":"Bergen"}.' };
    for (const [content, structuredOutputText, parts] of [
      // The final answer alone, and one in two parts with a source between them.
      [[draft, ...text('{"city":"Oslo"}')], '{"city":"Oslo"}', [1]],
      [[draft, ...text('{"city":'), source, ...text('"Oslo"}')], '{"city":"Oslo"}', [1, 3]],
      // Said twice: the last one is the answer. Without drafts, every part is it.
      [text('{"city":"Oslo"}', '{"city":"Oslo"}'), '{"city":"Oslo"}', [1]],
      [text('{"city":"Oslo"}'), undefined, undefined],
    ] as const) {
      const recorder = createTestTrace();
      const reply = { ...answer(""), content: [...content], ...(structuredOutputText === undefined ? {} : { structuredOutputText }) };
      assert.deepEqual(await agent(recorder.at, mockModel({ doGenerate: [reply] })), { city: "Oslo" });
      const spans = await recorder.sent();
      assert.deepEqual(ofKind(spans, "llm")[0]?.attributes?.[AI_SDK_STRUCTURED_OUTPUT_ATTRIBUTE], parts);
      const replayer = createTestTrace();
      const replay = await replayer.at.replay({ cassette: toCassette(spans) }, () => agent(replayer.at, mockModel({})));
      assert.deepEqual(replay.outcome, { ok: true, value: { city: "Oslo" } });
    }
  });

  test("a structured output text that is in no part, or empty", { skip: AI_6 && "ai 7 added it" }, async () => {
    for (const [structuredOutputText, parts] of [["elsewhere", undefined], ["", []]] as const) {
      const recorder = createTestTrace();
      const reply = Object.assign(answer("12C"), { structuredOutputText });
      const model = traced(mockModel({ doGenerate: [reply] }), recorder.at);
      const call = (at: Reincarn8, of: typeof model) => at.trace("agent", async () => (await of.doGenerate({ prompt: [] })) as unknown);
      await call(recorder.at, model);
      const spans = await recorder.sent();
      assert.deepEqual(ofKind(spans, "llm")[0]?.attributes?.[AI_SDK_STRUCTURED_OUTPUT_ATTRIBUTE], parts);
      const replayer = createTestTrace();
      const replay = await replayer.at.replay({ cassette: toCassette(spans) }, () => call(replayer.at, traced(mockModel({}), replayer.at)));
      assert.ok(replay.outcome.ok);
      assert.equal((replay.outcome.value as { structuredOutputText?: string }).structuredOutputText, parts === undefined ? undefined : "");
    }
  });

  test("a streamed call replays as the stream it was", async () => {
    const recorder = createTestTrace();
    const at = recorder.at;
    const agent = (trace: Reincarn8, model: MockLanguageModelV4, ran: string[]) =>
      trace.trace("agent", async () => {
        const result = streamText({
          model: traced(model, trace),
          tools: tracedTools(ran, trace),
          prompt: "What is the weather in Oslo?",
          stopWhen: stepCountIs(3),
        });
        const steps = await result.steps;
        return trace.span("finish", () => steps);
      });
    const live = await agent(
      at,
      mockModel({
        doStream: [
          { stream: convertArrayToReadableStream(toolCallParts("call-1", "Oslo")) },
          { stream: convertArrayToReadableStream(answerParts("12C in Oslo.")) },
        ],
      }),
      [],
    );
    const cassette = toCassette(await recorder.sent());

    const replayer = createTestTrace();
    const model = mockModel({ doStream: [] });
    const ran: string[] = [];
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      agent(replayer.at, model, ran),
    );
    assert.equal(result.outcome.ok, true);
    assert.equal(model.doStreamCalls.length, 0);
    assert.deepEqual(ran, []);
    const replayed = result.outcome.ok ? result.outcome.value : [];
    assert.deepEqual(replayed.map(stepSummary), live.map(stepSummary));
    assert.deepEqual(
      ofKind(await replayer.sent(), "llm").map((span) => span.output),
      cassette.spans.filter((span) => span.kind === "llm").map((span) => span.output),
    );
  });

  test("a model call's error is rethrown as recorded", async () => {
    const recorder = createTestTrace();
    const failing = mockModel({
      doGenerate: async () => {
        throw new Error("model overloaded");
      },
    });
    const run = (at: Reincarn8, model: MockLanguageModelV4) =>
      at.trace("agent", async () => {
        try {
          await generateText({ model: traced(model, at), prompt: "Hi", maxRetries: 0 });
          return "answered";
        } catch (error) {
          return at.span("finish", () => (error instanceof Error ? error.message : "?"));
        }
      });
    assert.equal(await run(recorder.at, failing), "model overloaded");
    const cassette = toCassette(await recorder.sent());
    const llm = cassette.spans.find((span) => span.kind === "llm");
    assert.equal(llm?.status, "error");

    const replayer = createTestTrace();
    const model = mockModel({ doGenerate: [] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      run(replayer.at, model),
    );
    assert.deepEqual(result.outcome, { ok: true, value: "model overloaded" });
    assert.equal(model.doGenerateCalls.length, 0);
  });
});

function toolCallParts(id: string, city: string): LanguageModelV4StreamPart[] {
  const input = `{"city": "${city}"}`;
  return [
    { type: "stream-start", warnings: [] },
    { type: "response-metadata", id: `resp-${id}`, modelId: "mock-model-1", timestamp: TIMESTAMP },
    { type: "tool-input-start", id, toolName: "weather" },
    { type: "tool-input-delta", id, delta: input.slice(0, 5) },
    { type: "tool-input-delta", id, delta: input.slice(5) },
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName: "weather", input },
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: usage(10, 5) },
  ];
}

function answerParts(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "response-metadata", id: "resp-answer", modelId: "mock-model-1", timestamp: TIMESTAMP },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "Looked " },
    { type: "reasoning-delta", id: "r1", delta: "it up." },
    { type: "reasoning-end", id: "r1" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: text.slice(0, 4) },
    { type: "text-delta", id: "t1", delta: text.slice(4) },
    { type: "text-end", id: "t1" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(20, 7) },
  ];
}

/** What a step of streamText gives its caller, without generated ids. */
function stepSummary(step: {
  text: string;
  reasoningText: string | undefined;
  toolCalls: ReadonlyArray<{ toolCallId: string; toolName: string; input: unknown }>;
  toolResults: ReadonlyArray<{ toolCallId: string; output: unknown }>;
  finishReason: unknown;
  usage: unknown;
  response: { id: string; modelId: string; timestamp: Date };
}) {
  return {
    text: step.text,
    reasoningText: step.reasoningText,
    toolCalls: step.toolCalls.map(({ toolCallId, toolName, input }) => ({ toolCallId, toolName, input })),
    toolResults: step.toolResults.map(({ toolCallId, output }) => ({ toolCallId, output })),
    finishReason: step.finishReason,
    usage: step.usage,
    response: { id: step.response.id, modelId: step.response.modelId, timestamp: step.response.timestamp },
  };
}

describe("cached prompt tokens and provider names", () => {
  function cachedUsage(
    total: number,
    cacheRead: number | undefined,
    cacheWrite: number | undefined,
  ): LanguageModelV4Usage {
    return {
      inputTokens: { total, noCache: total - (cacheRead ?? 0) - (cacheWrite ?? 0), cacheRead, cacheWrite },
      outputTokens: { total: 4, text: 4, reasoning: undefined },
    };
  }

  function reply(modelUsage: LanguageModelV4Usage): LanguageModelV4GenerateResult {
    return {
      content: [{ type: "text", text: "Sales rose." }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: modelUsage,
      response: { id: "resp-cache", modelId: "served-model", timestamp: TIMESTAMP },
      warnings: [],
    };
  }

  async function generate(provider: string, modelUsage: LanguageModelV4Usage) {
    const recorder = createTestTrace();
    const model = new MockLanguageModelV4({ provider, modelId: "the-model", doGenerate: [reply(modelUsage)] });
    const live = await recorder.at.trace("agent", async () => {
      const result = await generateText({ model: traced(model, recorder.at), prompt: "Summarize." });
      return recorder.at.span("finish", () => result.usage);
    });
    const spans = await recorder.sent();
    return { live, spans, llm: ofKind(spans, "llm")[0] as ExportedSpan };
  }

  test("the cache read and write counts become the gen_ai cache attributes; inputTokens is the total", async () => {
    const { llm } = await generate("anthropic.messages", cachedUsage(113, 100, 3));
    assert.equal(llm.provider, "anthropic");
    assert.equal(llm.inputTokens, 113);
    assert.equal(llm.attributes?.["gen_ai.usage.cache_read.input_tokens"], 100);
    assert.equal(llm.attributes?.["gen_ai.usage.cache_creation.input_tokens"], 3);
  });

  test("a count the provider does not report is left out; 0 is kept", async () => {
    const { llm } = await generate("openai.responses", cachedUsage(1500, 0, undefined));
    assert.equal(llm.provider, "openai");
    assert.equal(llm.inputTokens, 1500);
    assert.equal(llm.attributes?.["gen_ai.usage.cache_read.input_tokens"], 0);
    assert.equal("gen_ai.usage.cache_creation.input_tokens" in (llm.attributes ?? {}), false);
  });

  test("a streamed call records the counts of its finish part", async () => {
    const recorder = createTestTrace();
    const model = new MockLanguageModelV4({
      provider: "openai.chat",
      modelId: "the-model",
      doStream: [
        {
          stream: convertArrayToReadableStream<LanguageModelV4StreamPart>([
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Rainy." },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: cachedUsage(1100, 1024, undefined),
            },
          ]),
        },
      ],
    });
    await recorder.at.trace("agent", async () => {
      const result = streamText({ model: traced(model, recorder.at), prompt: "Weather?" });
      return result.text;
    });
    const llm = ofKind(await recorder.sent(), "llm")[0];
    assert.equal(llm?.provider, "openai");
    assert.equal(llm?.inputTokens, 1100);
    assert.equal(llm?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 1024);
  });

  test("a served call gives back the recorded usage, cache counts included, and its span records none", async () => {
    const { live, spans } = await generate("openai.chat", cachedUsage(2006, 1920, undefined));
    const cassette = toCassette(spans);
    const replayer = createTestTrace();
    const model = new MockLanguageModelV4({ provider: "openai.chat", modelId: "the-model", doGenerate: [] });
    const result = await replayer.at.replay({ cassette, fromSpanId: spanNamed(cassette, "finish").spanId }, () =>
      replayer.at.trace("agent", async () => {
        const replayed = await generateText({ model: traced(model, replayer.at), prompt: "Summarize." });
        return replayer.at.span("finish", () => replayed.usage);
      }),
    );
    assert.deepEqual(result.outcome, { ok: true, value: live });
    const served = ofKind(await replayer.sent(), "llm")[0];
    assert.equal(served?.attributes?.[REPLAY_MODE_ATTRIBUTE], "cached");
    assert.equal(served?.inputTokens, undefined);
    assert.equal("gen_ai.usage.cache_read.input_tokens" in (served?.attributes ?? {}), false);
  });

  test("@ai-sdk/openai-compatible: OpenAI's cache_write_tokens is recorded as the cache creation count", async () => {
    // The real provider package over a fake fetch: it maps prompt_tokens_details.cache_write_tokens
    // to inputTokens.cacheWrite. It does not pass on a TTL split, so none is recorded.
    const completion = {
      id: "chatcmpl-ai-sdk-write",
      object: "chat.completion",
      created: 1767225600,
      model: "gpt-5.6",
      choices: [{ index: 0, message: { role: "assistant", content: "Fine." }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 3000,
        completion_tokens: 2,
        total_tokens: 3002,
        prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 2800 },
      },
    };
    const provider = createOpenAICompatible({
      name: "openai",
      baseURL: "http://openai.test/v1",
      fetch: async () =>
        new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } }),
    });
    const recorder = createTestTrace();
    await recorder.at.trace("agent", async () => {
      const model = wrapLanguageModel({
        model: provider.chatModel("gpt-5.6"),
        middleware: reincarn8Middleware({ reincarn8: recorder.at }),
      });
      return (await generateText({ model, prompt: "Review the contract." })).text;
    });
    const llm = ofKind(await recorder.sent(), "llm")[0];
    assert.equal(llm?.provider, "openai");
    assert.equal(llm?.inputTokens, 3000);
    assert.equal(llm?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 100);
    // ai 6's package leaves it out.
    assert.equal(llm?.attributes?.["gen_ai.usage.cache_creation.input_tokens"], AI_6 ? undefined : 2800);
    const ttl = Object.keys(llm?.attributes ?? {}).filter((key) => key.startsWith("openai.usage."));
    assert.deepEqual(ttl, []);
  });

  test("provider ids: the part before the first dot, so OpenAI and Anthropic models name their vendor", async () => {
    const names: Record<string, string> = {};
    for (const id of ["openai.chat", "openai.responses", "anthropic.messages", "google.generative-ai", "ollama"]) {
      const { llm } = await generate(id, cachedUsage(10, undefined, undefined));
      names[id] = llm.provider ?? "";
    }
    assert.deepEqual(names, {
      "openai.chat": "openai",
      "openai.responses": "openai",
      "anthropic.messages": "anthropic",
      "google.generative-ai": "google",
      ollama: "ollama",
    });
  });
});

describe("Mastra's prompt metadata", () => {
  // @mastra/core 1.91.0 calls the model's doGenerate / doStream itself, with
  // its own metadata in providerOptions.mastra on messages and content parts,
  // including a createdAt timestamp that changes on every run.
  const prompt = (createdAt: number) => [
    { role: "system" as const, content: "You answer weather questions.", providerOptions: { mastra: { createdAt } } },
    {
      role: "user" as const,
      content: [
        {
          type: "text" as const,
          text: "What is the weather in Oslo?",
          providerOptions: { mastra: { createdAt }, openai: { cacheControl: "ephemeral" } },
        },
      ],
      providerOptions: { mastra: { createdAt, threadId: "t1" } },
    },
  ];
  const run = (at: Reincarn8, model: MockLanguageModelV4, createdAt: number) =>
    at.trace("agent", async () => {
      const result = await traced(model, at).doGenerate({ prompt: prompt(createdAt) });
      return result.content;
    });

  test("is left out of the recorded input, and only of it: the model still gets it", async () => {
    const model = mockModel({ doGenerate: [answer("12C in Oslo.")] });
    const recorder = createTestTrace();
    await run(recorder.at, model, 1_766_000_000_001);
    const llm = ofKind(await recorder.sent(), "llm")[0];

    assert.deepEqual((llm?.input as Record<string, unknown>).prompt, [
      { role: "system", content: "You answer weather questions." },
      {
        role: "user",
        content: [{ type: "text", text: "What is the weather in Oslo?", providerOptions: { openai: { cacheControl: "ephemeral" } } }],
      },
    ]);
    // The params reaching the model are unchanged.
    assert.deepEqual(model.doGenerateCalls[0]?.prompt, prompt(1_766_000_000_001));
  });

  test("two runs that differ only in it replay with no divergence", async () => {
    const recorder = createTestTrace();
    await run(recorder.at, mockModel({ doGenerate: [answer("12C in Oslo.")] }), 1_766_000_000_001);
    const cassette = toCassette(await recorder.sent());

    const { at } = createTestTrace();
    const model = mockModel({ doGenerate: [answer("live")] });
    const result = await at.replay({ cassette }, () => run(at, model, 1_766_000_009_999));

    assert.deepEqual(result.divergences, []);
    assert.deepEqual(result.outcome, { ok: true, value: [{ type: "text", text: "12C in Oslo." }] });
    assert.deepEqual(result.calls, { cached: 1, live: 1, blocked: 0 });
    assert.equal(model.doGenerateCalls.length, 0);
  });
});

describe("a served APICallError is retried as the live run retried it", () => {
  /**
   * A provider error as the AI SDK's providers throw it. Live, its
   * retry-after-ms of 0 keeps these tests fast; it is never recorded, so a
   * replay's wait comes from the served error alone.
   */
  function apiError(statusCode: number | undefined, isRetryable?: boolean): APICallError {
    return new APICallError({
      message: statusCode === undefined ? "Cannot connect to API" : `HTTP ${statusCode}`,
      url: "http://mock.test/v1/chat/completions",
      requestBodyValues: {},
      statusCode,
      responseHeaders: { "retry-after-ms": "0" },
      responseBody: "{}",
      ...(isRetryable === undefined ? {} : { isRetryable }),
    });
  }

  type Attempt = "ok" | APICallError;

  function scriptedModel(attempts: Attempt[]): MockLanguageModelV4 {
    const left = [...attempts];
    const next = () => {
      const attempt = left.shift();
      if (attempt === undefined) {
        throw new Error("no more attempts scripted");
      }
      if (attempt !== "ok") {
        throw attempt;
      }
    };
    return mockModel({
      doGenerate: async () => {
        next();
        return answer("12C in Oslo.");
      },
      doStream: async () => {
        next();
        return { stream: convertArrayToReadableStream(answerParts("12C in Oslo.")) };
      },
    });
  }

  function describeFailure(error: unknown): Record<string, unknown> {
    const fields = (value: unknown) => {
      const e = value as Record<string, unknown>;
      return {
        name: e.name,
        apiCallError: APICallError.isInstance(value),
        statusCode: e.statusCode,
        isRetryable: e.isRetryable,
      };
    };
    const e = error as Record<string, unknown>;
    const errors = Array.isArray(e.errors) ? e.errors.map(fields) : undefined;
    return { ...fields(error), message: e.message, reason: e.reason, errors };
  }

  /** Returns, rather than records, what the call gave: the replay's own outcome, not a served one. */
  function run(at: Reincarn8, model: MockLanguageModelV4, options: { stream?: boolean; maxRetries?: number } = {}) {
    return at.trace("agent", async () => {
      const call = { model: traced(model, at), prompt: "Weather in Oslo?", maxRetries: options.maxRetries };
      try {
        if (options.stream === true) {
          let failure: unknown;
          const result = streamText({ ...call, onError: ({ error }) => void (failure = error) });
          const text = await result.text;
          return failure === undefined ? { text } : { failed: describeFailure(failure) };
        }
        return { text: (await generateText(call)).text };
      } catch (error) {
        return { failed: describeFailure(error) };
      }
    });
  }

  async function recordRun(attempts: Attempt[], options: { stream?: boolean; maxRetries?: number } = {}) {
    const recorder = createTestTrace();
    const live = await run(recorder.at, scriptedModel(attempts), options);
    const spans = await recorder.sent();
    return { live, cassette: toCassette(spans), spans };
  }

  async function replayRun(cassette: Cassette, options: { stream?: boolean; maxRetries?: number } = {}) {
    const replayer = createTestTrace();
    const model = scriptedModel([]);
    const started = Date.now();
    const result = await replayer.at.replay({ cassette }, () => run(replayer.at, model, options));
    const elapsed = Date.now() - started;
    const spans = (await replayer.sent()).filter((span) => span.traceId === result.traceId);
    const modes = result.steps.filter((step) => step.kind === "llm").map((step) => step.mode);
    return { result, spans, modes, elapsed, modelCalls: model.doGenerateCalls.length + model.doStreamCalls.length };
  }

  /** What a span's error and retry attribute hold: a replay records them as the live run did. */
  function failures(spans: readonly ExportedSpan[]) {
    return ofKind(spans, "llm").map((span) => ({
      status: span.status,
      type: span.error?.type,
      message: span.error?.message,
      httpStatus: span.error?.status,
      retryable: span.attributes?.[AI_SDK_ERROR_RETRYABLE_ATTRIBUTE],
    }));
  }

  test("429, then an answer: the replay retries the served 429 at once and serves the answer", async () => {
    const { live, cassette, spans } = await recordRun([apiError(429), "ok"]);
    assert.deepEqual(live, { text: "12C in Oslo." });
    assert.deepEqual(failures(spans), [
      { status: "error", type: "AI_APICallError", message: "HTTP 429", httpStatus: 429, retryable: true },
      { status: "ok", type: undefined, message: undefined, httpStatus: undefined, retryable: undefined },
    ]);

    const replay = await replayRun(cassette);
    assert.deepEqual(replay.result.outcome, { ok: true, value: { text: "12C in Oslo." } });
    assert.deepEqual(replay.modes, ["cached", "cached"]);
    assert.deepEqual(replay.result.divergences, []);
    assert.equal(replay.modelCalls, 0);
    // The AI SDK would wait 2 s before its first retry: the served error's
    // retry-after-ms of 0 skips the wait, and only the wait.
    assert.ok(replay.elapsed < 1000, `the replay took ${replay.elapsed} ms`);
    // The replay's spans record the error as the recording did.
    assert.deepEqual(failures(replay.spans), failures(spans));
  });

  test("429 three times: the replay throws the AI SDK's own RetryError over three served APICallErrors", async () => {
    const { live, cassette, spans } = await recordRun([apiError(429), apiError(429), apiError(429)]);
    const expected = {
      name: "AI_RetryError",
      apiCallError: false,
      statusCode: undefined,
      isRetryable: undefined,
      message: `Failed after 3 attempts. Last error: ${AI_6 ? "" : "AI_APICallError: "}HTTP 429`,
      reason: "maxRetriesExceeded",
      errors: Array.from({ length: 3 }, () => ({ name: "AI_APICallError", apiCallError: true, statusCode: 429, isRetryable: true })),
    };
    assert.deepEqual(live, { failed: expected });

    const replay = await replayRun(cassette);
    assert.deepEqual(replay.result.outcome, { ok: true, value: { failed: expected } });
    assert.deepEqual(replay.modes, ["cached", "cached", "cached"]);
    assert.deepEqual(replay.result.divergences, []);
    assert.equal(replay.modelCalls, 0);
    assert.ok(replay.elapsed < 1000, `the replay took ${replay.elapsed} ms`);
    assert.deepEqual(failures(replay.spans), failures(spans));
  });

  test("400: not retried, live or served; the APICallError itself is thrown", async () => {
    const { live, cassette, spans } = await recordRun([apiError(400)]);
    const expected = {
      name: "AI_APICallError",
      apiCallError: true,
      statusCode: 400,
      isRetryable: false,
      message: "HTTP 400",
      reason: undefined,
      errors: undefined,
    };
    assert.deepEqual(live, { failed: expected });
    assert.equal(ofKind(spans, "llm").length, 1);

    const replay = await replayRun(cassette);
    assert.deepEqual(replay.result.outcome, { ok: true, value: { failed: expected } });
    assert.deepEqual(replay.modes, ["cached"]);
    assert.deepEqual(replay.result.divergences, []);
    assert.deepEqual(failures(replay.spans), failures(spans));
  });

  test("a failed fetch, with no status but retryable: the recorded isRetryable decides", async () => {
    const { live, cassette, spans } = await recordRun([apiError(undefined, true), "ok"]);
    assert.deepEqual(live, { text: "12C in Oslo." });
    assert.deepEqual(failures(spans)[0], {
      status: "error",
      type: "AI_APICallError",
      message: "Cannot connect to API",
      httpStatus: undefined,
      retryable: true,
    });

    const replay = await replayRun(cassette);
    assert.deepEqual(replay.result.outcome, { ok: true, value: { text: "12C in Oslo." } });
    assert.deepEqual(replay.modes, ["cached", "cached"]);
    assert.deepEqual(replay.result.divergences, []);
  });

  test("a retry the recording does not have diverges, and the divergence is not retried", async () => {
    // Recorded without retries; replayed with the default two.
    const { live, cassette } = await recordRun([apiError(429)], { maxRetries: 0 });
    assert.equal((live as { failed: { name: string } }).failed.name, "AI_APICallError");

    const replayer = createTestTrace();
    const model = scriptedModel([]);
    let thrown: unknown;
    const result = await replayer.at.replay({ cassette }, () =>
      replayer.at.trace("agent", async () => {
        try {
          await generateText({ model: traced(model, replayer.at), prompt: "Weather in Oslo?" });
        } catch (error) {
          thrown = error;
        }
      }),
    );
    assert.ok(result.outcome.ok);
    assert.equal(model.doGenerateCalls.length, 0);
    const failure = thrown as { name: string; reason: string; errors: unknown[] };
    assert.equal(failure.name, "AI_RetryError");
    assert.equal(failure.reason, "errorNotRetryable");
    assert.equal(failure.errors.length, 2);
    assert.ok(APICallError.isInstance(failure.errors[0]));
    const divergence = failure.errors[1] as { name: string; isRetryable: unknown };
    assert.equal(divergence.name, "ReplayDivergenceError");
    assert.equal(divergence.isRetryable, false);
    assert.equal(APICallError.isInstance(divergence), false);
  });

  test("streamText: a 429 before the stream starts is retried and the stream served", async () => {
    const { live, cassette, spans } = await recordRun([apiError(429), "ok"], { stream: true });
    assert.deepEqual(live, { text: "12C in Oslo." });

    const replay = await replayRun(cassette, { stream: true });
    assert.deepEqual(replay.result.outcome, { ok: true, value: { text: "12C in Oslo." } });
    assert.deepEqual(replay.modes, ["cached", "cached"]);
    assert.deepEqual(replay.result.divergences, []);
    assert.equal(replay.modelCalls, 0);
    assert.ok(replay.elapsed < 1000, `the replay took ${replay.elapsed} ms`);
    assert.deepEqual(failures(replay.spans), failures(spans));
  });

  test("a recording with neither the status nor isRetryable: the served error is not retried", async () => {
    const { cassette } = await recordRun([apiError(429), "ok"]);
    const failed = cassette.spans.find((span) => span.kind === "llm" && span.status === "error") as CassetteSpan;
    delete failed.attributes[AI_SDK_ERROR_RETRYABLE_ATTRIBUTE];
    if (failed.error !== undefined) {
      delete failed.error.status;
    }

    const replay = await replayRun(cassette);
    assert.deepEqual(replay.result.outcome, {
      ok: true,
      value: {
        failed: {
          name: "AI_APICallError",
          apiCallError: true,
          statusCode: undefined,
          isRetryable: false,
          message: "HTTP 429",
          reason: undefined,
          errors: undefined,
        },
      },
    });
    assert.deepEqual(replay.modes, ["cached"]);
    assert.deepEqual(
      replay.result.divergences.map((divergence) => divergence.kind),
      ["missing_call"],
    );
  });
});

describe("a tool that streams its result: execute returns an async iterable", () => {
  type Mode = "generateText" | "streamText";
  type Execute = (input: { city: string }, at: Reincarn8) => unknown;
  const MODES: readonly Mode[] = ["generateText", "streamText"];

  const pause = () => delay(1);

  async function* loadThenAnswer({ city }: { city: string }) {
    yield { status: "loading" };
    await pause();
    yield { status: "ok", text: `${city}: 12C` };
  }

  async function* loadThenFail() {
    yield { status: "loading" };
    await pause();
    throw new RangeError("boom");
  }

  interface RunOptions {
    /** How many model calls the agent may make. */
    steps?: number;
    /** How many of them a replay serves: the mock model answers from the next one. */
    served?: number;
  }

  /** The agent: what its caller gets, and the prompt of each call the model got. */
  async function run(at: Reincarn8, mode: Mode, execute: Execute, { steps = 2, served = 0 }: RunOptions = {}) {
    const model = mockModel({
      doGenerate: [askWeather("call-1", "Oslo"), answer("12C in Oslo.")].slice(served),
      doStream: [toolCallParts("call-1", "Oslo"), answerParts("12C in Oslo.")]
        .slice(served)
        .map((parts) => ({ stream: convertArrayToReadableStream(parts) })),
    });
    const preliminary: unknown[] = [];
    const value = await at.trace("agent", async () => {
      const options = {
        model: traced(model, at),
        tools: traceTools(
          {
            weather: tool({
              inputSchema: jsonSchema<{ city: string }>({ type: "object" }),
              execute: (input: { city: string }) => execute(input, at),
            }),
          },
          { reincarn8: at },
        ),
        prompt: "What is the weather in Oslo?",
        stopWhen: stepCountIs(steps),
      };
      if (mode === "generateText") {
        const result = await generateText(options);
        return { text: result.text, results: toolResults(result.steps) };
      }
      const result = streamText(options);
      for await (const part of result.fullStream) {
        if (part.type === "tool-result" && part.preliminary === true) {
          preliminary.push(part.output);
        }
      }
      return { text: await result.text, results: toolResults(await result.steps) };
    });
    const calls = mode === "generateText" ? model.doGenerateCalls : model.doStreamCalls;
    return { value, preliminary, prompts: calls.map((call) => call.prompt) };
  }

  /** Each tool call's result as the app gets it: its output, or the error it failed with. */
  function toolResults(steps: ReadonlyArray<{ content: ReadonlyArray<{ type: string; output?: unknown; error?: unknown }> }>) {
    return steps
      .flatMap((step) => step.content)
      .filter((part) => part.type === "tool-result" || part.type === "tool-error")
      .map((part) =>
        part.error instanceof Error
          ? { type: part.type, error: `${part.error.name}: ${part.error.message}` }
          : { type: part.type, output: part.output },
      );
  }

  async function recordRun(mode: Mode, execute: Execute, steps?: number) {
    const recorder = createTestTrace();
    const live = await run(recorder.at, mode, execute, { steps });
    const spans = await recorder.sent();
    assert.deepEqual(recorder.problems, []);
    return { live, spans, weather: only(spans, "weather"), cassette: toCassette(spans) };
  }

  /** Replays the run; `ran` counts the tool's real executions. */
  async function replayRun(
    cassette: Cassette,
    mode: Mode,
    execute: Execute,
    { fromSpanId, ...options }: RunOptions & { fromSpanId?: string } = {},
  ) {
    const replayer = createTestTrace();
    let ran = 0;
    let replayed: Awaited<ReturnType<typeof run>> | undefined;
    const counted: Execute = (input, at) => {
      ran += 1;
      return execute(input, at);
    };
    const result = await replayer.at.replay({ cassette, ...(fromSpanId === undefined ? {} : { fromSpanId }) }, async () => {
      replayed = await run(replayer.at, mode, counted, options);
      return replayed.value;
    });
    assert.ok(replayed);
    return { result, replayed, ran, spans: await replayer.sent() };
  }

  /** The replay is refused before it runs anything, for the one span and with the reason. */
  async function refused(replay: Promise<unknown>, spanId: string, reason: string) {
    await assert.rejects(replay, (error) => {
      assert.ok(error instanceof ReplaySetupError, String(error));
      assert.equal(error.code, "not_replayable");
      assert.deepEqual(error.spanIds, [spanId]);
      assert.ok(error.message.endsWith(`: ${reason}`), error.message);
      return true;
    });
  }

  for (const mode of MODES) {
    for (const steps of [1, 2]) {
      const which = `${mode}, ${steps === 1 ? "the tool's result ends the run" : "the model is called again"}`;

      test(`${which}: the output is the last value, and a full replay serves it`, async () => {
        const { live, weather, cassette } = await recordRun(mode, loadThenAnswer, steps);
        const last = { status: "ok", text: "Oslo: 12C" };
        assert.deepEqual(live.value.results, [{ type: "tool-result", output: last }]);
        assert.equal(weather.status, "ok");
        assert.deepEqual(weather.output, last);
        assert.equal(weather.attributes?.["reincarn8.stream.incomplete"], undefined);

        const { result, replayed, ran } = await replayRun(cassette, mode, loadThenAnswer, { steps });
        assert.deepEqual(result.outcome, { ok: true, value: live.value });
        assert.deepEqual(result.divergences, []);
        assert.equal(ran, 0);
        // A live streamText passes every value on; a served tool has only its result.
        assert.deepEqual(live.preliminary, mode === "streamText" ? [{ status: "loading" }, last] : []);
        assert.deepEqual(replayed.preliminary, []);
      });

      test(`${which}: a throw is the span's error, and a full replay throws it again`, async () => {
        const { live, weather, cassette } = await recordRun(mode, loadThenFail, steps);
        assert.deepEqual(live.value.results, [{ type: "tool-error", error: "RangeError: boom" }]);
        assert.equal(weather.status, "error");
        assert.equal(weather.error?.type, "RangeError");
        assert.equal(weather.error?.message, "boom");
        assert.equal("output" in weather, false);

        const { result, ran } = await replayRun(cassette, mode, loadThenFail, { steps });
        assert.deepEqual(result.outcome, { ok: true, value: live.value });
        assert.deepEqual(result.divergences, []);
        assert.equal(ran, 0);
      });
    }

    test(`${mode}: a replay from the next model call sends it the prompt the live run did`, async () => {
      for (const execute of [loadThenAnswer, loadThenFail]) {
        const { live, spans, cassette } = await recordRun(mode, execute);
        const secondCall = ofKind(spans, "llm")[1];
        assert.ok(secondCall);
        const { result, replayed, ran } = await replayRun(cassette, mode, execute, {
          fromSpanId: secondCall.spanId,
          served: 1,
        });
        assert.deepEqual(result.outcome, { ok: true, value: live.value });
        assert.deepEqual(result.divergences, []);
        assert.equal(ran, 0);
        assert.equal(live.prompts.length, 2);
        assert.deepEqual(replayed.prompts, [live.prompts[1]]);
      }
    });

    test(`${mode}: a replay from the tool runs it, and records it the same way`, async () => {
      const { live, weather, cassette } = await recordRun(mode, loadThenAnswer);
      const { result, replayed, ran, spans } = await replayRun(cassette, mode, loadThenAnswer, {
        fromSpanId: weather.spanId,
        served: 1,
      });
      assert.deepEqual(result.outcome, { ok: true, value: live.value });
      assert.deepEqual(result.divergences, []);
      assert.equal(ran, 1);
      assert.deepEqual(replayed.preliminary, live.preliminary);
      assert.deepEqual(only(spans, "weather").output, { status: "ok", text: "Oslo: 12C" });
    });

    test(`${mode}: a span opened in the generator is the tool's child, and the tool's span ends after it`, async () => {
      const execute: Execute = async function* ({ city }, at) {
        await at.span("before the first value", pause);
        yield { status: "loading" };
        await at.span("between two values", pause);
        yield `${city}: 12C`;
        await at.span("after the last value", pause);
      };
      const { spans, weather, cassette } = await recordRun(mode, execute);
      for (const name of ["before the first value", "between two values", "after the last value"]) {
        const child = only(spans, name);
        assert.equal(child.parentSpanId, weather.spanId);
        assert.ok(spans.indexOf(child) < spans.indexOf(weather), `${name} ended after its parent`);
      }
      assert.equal(weather.parentSpanId, only(spans, "agent").spanId);
      const { result } = await replayRun(cassette, mode, execute);
      assert.deepEqual(result.divergences, []);
    });
  }

  for (const [how, aborted] of [
    ["is aborted while the tool runs: the AI SDK (not ai 6) closes the tool's generator, so the span is marked incomplete", true],
    ["is no longer read while the tool runs: the AI SDK still reads the tool to its end, so the span is whole", false],
  ] as const) {
    test(`a streamText that ${how}`, async () => {
      const recorder = createTestTrace();
      const at = recorder.at;
      const abort = new AbortController();
      let resume = () => {};
      const stopped = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let finish = () => {};
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const tools = traceTools(
        {
          weather: tool({
            inputSchema: jsonSchema<{ city: string }>({ type: "object" }),
            execute: async function* () {
              try {
                yield { status: "loading" };
                await stopped;
                yield { status: "halfway" };
                yield { status: "ok" };
              } finally {
                finish();
              }
            },
          }),
        },
        { reincarn8: at },
      );
      const model = mockModel({ doStream: [{ stream: convertArrayToReadableStream(toolCallParts("call-1", "Oslo")) }] });
      await at.trace("agent", async () => {
        const { fullStream } = streamText({ model: traced(model, at), tools, prompt: "Oslo?", abortSignal: abort.signal });
        for await (const part of fullStream) {
          if (part.type !== "tool-result") {
            continue;
          }
          if (aborted) {
            abort.abort();
          }
          break;
        }
        resume();
        await finished;
        await pause();
      });
      const spans = await recorder.sent();
      const weather = only(spans, "weather");
      assert.equal(weather.status, "ok");
      // Aborted, the value after the abort is the last one the AI SDK read. ai 6 reads on to the end.
      const cutShort = aborted && !AI_6;
      assert.deepEqual(weather.output, { status: cutShort ? "halfway" : "ok" });
      assert.equal(weather.attributes?.["reincarn8.stream.incomplete"], cutShort ? true : undefined);

      // The live run never had "halfway" as the tool's result, so a replay does not give it one.
      const replay = createTestTrace().at.replay({ cassette: toCassette(spans) }, () => "ran");
      if (cutShort) {
        await refused(
          replay,
          weather.spanId,
          "its streamed result was cut short (the run stopped reading it), so what the caller got was not recorded",
        );
      } else {
        assert.deepEqual((await replay).outcome, { ok: true, value: "ran" });
      }
    });
  }

  test("a caller that stops reading ends the span as an abandoned stream's: ok, and marked incomplete", async () => {
    const recorder = createTestTrace();
    const tools = traceTools({ weather: { execute: loadThenAnswer } }, { reincarn8: recorder.at });
    await recorder.at.trace("agent", async () => {
      for await (const value of tools.weather.execute({ city: "Oslo" })) {
        assert.deepEqual(value, { status: "loading" });
        break;
      }
    });
    const weather = only(await recorder.sent(), "weather");
    assert.equal(weather.status, "ok");
    assert.deepEqual(weather.output, { status: "loading" });
    assert.equal(weather.attributes?.["reincarn8.stream.incomplete"], true);
  });

  test("other async iterables: a ReadableStream, one that yields nothing, one with a next() of its own", async () => {
    const values = ["loading", "Oslo: 12C"];
    const iterables: Array<[make: () => unknown, output: unknown]> = [
      [() => convertArrayToReadableStream([...values]), "Oslo: 12C"],
      [() => convertArrayToReadableStream([]), undefined],
      [
        () => ({
          next: () => Promise.reject(new Error("not what for await reads")),
          [Symbol.asyncIterator]: () => convertArrayToReadableStream([...values])[Symbol.asyncIterator](),
        }),
        "Oslo: 12C",
      ],
    ];
    for (const [make, output] of iterables) {
      const { live, weather, cassette } = await recordRun("generateText", make);
      assert.deepEqual(live.value.results, [{ type: "tool-result", output }]);
      assert.equal(weather.status, "ok");
      assert.deepEqual(weather.output, output);
      const { result } = await replayRun(cassette, "generateText", make);
      assert.deepEqual(result.outcome, { ok: true, value: live.value });
      assert.deepEqual(result.divergences, []);
    }
  });

  test("a frozen generator cannot be followed: the AI SDK gets its result, the span none, and a replay is refused", async () => {
    // With data of its own: what the AI SDK takes as the result is still the last value.
    const execute: Execute = (input) => Object.freeze(Object.assign(loadThenAnswer(input), { city: input.city }));
    const { live, weather, cassette } = await recordRun("generateText", execute);
    assert.deepEqual(live.value.results, [{ type: "tool-result", output: { status: "ok", text: "Oslo: 12C" } }]);
    assert.equal(weather.status, "ok");
    assert.equal("output" in weather, false);
    assert.equal(weather.attributes?.[OUTPUT_SOURCE_ATTRIBUTE], "async_iterable");
    await refused(
      createTestTrace().at.replay({ cassette }, () => "ran"),
      weather.spanId,
      "it returned an async iterable, whose values were not recorded",
    );
  });

  const notStreamed: Array<[what: string, execute: Execute]> = [
    [
      "a plain generator",
      function* () {
        yield "loading";
        yield "Oslo: 12C";
      },
    ],
    ["a promise of an async generator", async (input) => loadThenAnswer(input)],
  ];
  for (const [what, execute] of notStreamed) {
    // ai 6 fails such a tool by itself: it cannot clone the generator.
    test(`${what} is not streamed: the AI SDK takes the generator object as the result, so the output is {}`, { skip: AI_6 }, async () => {
      const { live, weather, cassette } = await recordRun("generateText", execute);
      // What the model was told is what the span says.
      assert.match(JSON.stringify(live.prompts[1]), /"output":\{"type":"json","value":\{\}\}/);
      assert.deepEqual(weather.output, {});
      assert.equal(weather.attributes?.[OUTPUT_SOURCE_ATTRIBUTE], undefined);
      const { result, ran } = await replayRun(cassette, "generateText", execute);
      assert.deepEqual(result.divergences, []);
      assert.equal(ran, 0);
    });
  }
});
