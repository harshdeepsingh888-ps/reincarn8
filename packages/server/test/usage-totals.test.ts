import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { convertExportRequest } from "../src/modules/otlp/otlp-convert";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import type { IngestSpan } from "../src/modules/tracing/types";
import { usageTotalFlags, usageTotals, type UsageSpan } from "../src/modules/tracing/usage-totals";

/**
 * A trace's token and cost totals count each model call once: a span's
 * usage counts unless a span below it reports usage of the same kind.
 */

function span(
  spanId: string,
  parentSpanId: string | null,
  usage: { input?: number; output?: number; cost?: number } = {},
): UsageSpan {
  return {
    spanId,
    parentSpanId,
    inputTokens: usage.input ?? null,
    outputTokens: usage.output ?? null,
    costUsd: usage.cost ?? null,
  };
}

test("usage an agent span reports as the sum of its model calls is counted once", () => {
  const spans = [
    span("agent", null, { input: 100, output: 20 }),
    span("chat1", "agent", { input: 50, output: 10 }),
    span("tool", "agent"),
    span("chat2", "agent", { input: 50, output: 10 }),
  ];
  assert.deepEqual(usageTotals(spans), { inputTokens: 100, outputTokens: 20, costUsd: null });
  const flags = usageTotalFlags(spans);
  assert.equal(flags.get("agent")?.tokensIncludeChildren, true);
  assert.equal(flags.get("chat1")?.tokensIncludeChildren, false);
  assert.equal(flags.get("tool")?.tokensIncludeChildren, false);
});

test("usage reported only on the agent span counts", () => {
  const spans = [span("agent", null, { input: 100, output: 20, cost: 0.002 }), span("tool", "agent")];
  assert.deepEqual(usageTotals(spans), { inputTokens: 100, outputTokens: 20, costUsd: 0.002 });
});

test("the lowest usage on each path counts, at any depth, and siblings add up", () => {
  const spans = [
    span("root", null, { input: 999, output: 999 }),
    span("step1", "root", { input: 30, output: 3 }),
    span("call1", "step1", { input: 10, output: 1 }),
    span("call2", "step1", { input: 20, output: 2 }),
    span("step2", "root"),
    span("deep", "step2"),
    span("call3", "deep", { input: 5, output: 1 }),
    // A step that reports usage with nothing below it counts.
    span("step3", "root", { input: 7, output: 0 }),
  ];
  assert.deepEqual(usageTotals(spans), { inputTokens: 42, outputTokens: 4, costUsd: null });
});

test("a cost a source reports on an agent span over priced model calls is counted once", () => {
  const spans = [
    span("agent", null, { input: 100, output: 20, cost: 0.00036 }),
    span("chat1", "agent", { input: 50, output: 10, cost: 0.00018 }),
    span("chat2", "agent", { input: 50, output: 10, cost: 0.00018 }),
  ];
  assert.deepEqual(usageTotals(spans), { inputTokens: 100, outputTokens: 20, costUsd: 0.00036 });
});

test("tokens and cost follow the rule each on their own", () => {
  // The model calls report tokens but no price; the agent reports the cost of the run.
  const spans = [
    span("agent", null, { input: 100, output: 20, cost: 0.00036 }),
    span("chat1", "agent", { input: 50, output: 10 }),
    span("chat2", "agent", { input: 50, output: 10 }),
  ];
  assert.deepEqual(usageTotals(spans), { inputTokens: 100, outputTokens: 20, costUsd: 0.00036 });
  assert.deepEqual(usageTotalFlags(spans).get("agent"), { tokensIncludeChildren: true, costIncludesChildren: false });
});

test("only the spans present count: a child arriving in a later batch brings the totals right", () => {
  const first = [span("agent", null, { input: 100, output: 20 }), span("chat1", "agent", { input: 50, output: 10 })];
  // Before the second call arrives the agent still has usage below it: only the call counts so far.
  assert.deepEqual(usageTotals(first), { inputTokens: 50, outputTokens: 10, costUsd: null });
  const both = [...first, span("chat2", "agent", { input: 50, output: 10 })];
  assert.deepEqual(usageTotals(both), { inputTokens: 100, outputTokens: 20, costUsd: null });

  // The child first, its parent in a later batch: an orphan counts among the spans present.
  const orphan = [span("chat1", "agent", { input: 50, output: 10 })];
  assert.deepEqual(usageTotals(orphan), { inputTokens: 50, outputTokens: 10, costUsd: null });
  const withParent = [...orphan, span("agent", null, { input: 50, output: 10 })];
  assert.deepEqual(usageTotals(withParent), { inputTokens: 50, outputTokens: 10, costUsd: null });
});

test("parent links that form a cycle end the walk", () => {
  const spans = [span("a", "b", { input: 1, output: 1 }), span("b", "a", { input: 2, output: 2 })];
  // Each is below the other: neither counts, and the walk ends.
  assert.deepEqual(usageTotals(spans), { inputTokens: null, outputTokens: null, costUsd: null });
});

test("no usage anywhere gives null totals, as SQL sum() does", () => {
  assert.deepEqual(usageTotals([span("a", null), span("b", "a")]), {
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
  });
});

// ---------------------------------------------------------------------------
// The documented OTLP sources, shaped like real captures: each framework run
// against a mock model that answers twice (50 in / 10 out each) with one tool
// call between. Every trace's correct totals are 100 / 20.

type AttributeValue = string | number | { json: number };
type Attribute = { key: string; value: Record<string, unknown> };
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

/**
 * An OTLP JSON attribute. A number is an int64 the way most exporters
 * write it, as a string ("50"); { json: n } is one written as a JSON number,
 * as @ai-sdk/otel does.
 */
function attribute(key: string, value: AttributeValue): Attribute {
  if (typeof value === "string") return { key, value: { stringValue: value } };
  if (typeof value === "number") return { key, value: { intValue: String(value) } };
  return { key, value: { intValue: value.json } };
}

/** An OTLP span: [id, parent id, name, attributes]; ids are two hex digits. */
type Shape = [string, string | null, string, Record<string, AttributeValue>];

function otlpRequest(scope: string, shapes: readonly Shape[]): Record<string, unknown> {
  const id = (suffix: string) => `aa000000000000${suffix}`;
  const start = 1_780_000_000_000_000_000n;
  return {
    resourceSpans: [
      {
        resource: { attributes: [attribute("service.name", "weather")] },
        scopeSpans: [
          {
            scope: { name: scope },
            spans: shapes.map(([spanId, parent, name, attributes], index) => ({
              traceId: TRACE_ID,
              spanId: id(spanId),
              ...(parent === null ? {} : { parentSpanId: id(parent) }),
              name,
              kind: 1,
              startTimeUnixNano: String(start + BigInt(index) * 1_000_000n),
              endTimeUnixNano: String(start + BigInt(100 - index) * 1_000_000n),
              attributes: Object.entries(attributes).map(([key, value]) => attribute(key, value)),
              status: { code: 1 },
            })),
          },
        ],
      },
    ],
  };
}

function ingested(request: unknown): IngestSpan[] {
  const converted = convertExportRequest(request);
  assert.ok(converted.ok, converted.ok ? "" : converted.message);
  const result = validateSpanBatch({ spans: converted.spans });
  assert.ok(result.ok, result.ok ? "" : JSON.stringify(result.issues));
  return result.spans;
}

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(__dirname, "fixtures", "otlp", name), "utf8"));
}

const op = (name: string) => ({ "gen_ai.operation.name": name });

/** Agent Framework's chat span (Python OTel: ints as strings). */
const MAF_CHAT = {
  ...op("chat"),
  "gen_ai.provider.name": "openai",
  "gen_ai.request.model": "gpt-4.1",
  "gen_ai.usage.input_tokens": 50,
  "gen_ai.usage.output_tokens": 10,
  "gen_ai.usage.cache_read.input_tokens": 0,
  "gen_ai.usage.reasoning.output_tokens": 0,
};

/** The AI SDK 7 + @ai-sdk/otel chat span: GenAI semconv only, ints as JSON numbers. */
const AI_SDK_CHAT = {
  ...op("chat"),
  "gen_ai.provider.name": "openai",
  "gen_ai.request.model": "gpt-4.1",
  "gen_ai.response.model": "gpt-4.1",
  "gen_ai.response.id": "resp_1",
  "gen_ai.usage.input_tokens": { json: 50 },
  "gen_ai.usage.output_tokens": { json: 10 },
  "gen_ai.usage.cache_read.input_tokens": { json: 0 },
};

/** Mastra's chat span inside an agent step: the only span with usage. */
const MASTRA_CHAT = {
  ...op("chat"),
  "gen_ai.provider.name": "openai",
  "gen_ai.request.model": "gpt-4.1",
  "gen_ai.usage.input_tokens": 50,
  "gen_ai.usage.output_tokens": 10,
  "gen_ai.usage.reasoning.output_tokens": 0,
  "gen_ai.usage.cache_read.input_tokens": 0,
};

const ADK_CALL = {
  ...op("generate_content"),
  "gen_ai.system": "gcp.vertex.agent",
  "gen_ai.request.model": "gpt-4.1",
  "gen_ai.usage.input_tokens": 50,
  "gen_ai.usage.output_tokens": 10,
};

/** An OpenInference LLM span with usage. */
const OI_LLM = {
  "openinference.span.kind": "LLM",
  "llm.model_name": "gpt-4.1",
  "llm.token_count.prompt": 50,
  "llm.token_count.completion": 10,
  "llm.token_count.total": 60,
  "llm.token_count.prompt_details.cache_read": 0,
  "llm.token_count.completion_details.reasoning": 0,
};
const oi = (kind: string) => ({ "openinference.span.kind": kind });

const SOURCES: Array<{ source: string; request: unknown; totals: [number, number]; aggregates: string[] }> = [
  {
    // invoke_agent carries gen_ai.usage summed over its chat calls.
    source: "Microsoft Agent Framework",
    request: otlpRequest("agent_framework", [
      ["01", null, "invoke_agent 7c9e6679-7425-40de-944b-e07fc1f90ae7", {
        ...op("invoke_agent"),
        "gen_ai.agent.id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 20,
        "gen_ai.usage.cache_read.input_tokens": 0,
        "gen_ai.usage.reasoning.output_tokens": 0,
      }],
      ["02", "01", "chat gpt-4.1", MAF_CHAT],
      ["03", "01", "execute_tool get_weather", { ...op("execute_tool"), "gen_ai.tool.name": "get_weather" }],
      ["04", "01", "chat gpt-4.1", MAF_CHAT],
    ]),
    totals: [100, 20],
    aggregates: ["invoke_agent 7c9e6679-7425-40de-944b-e07fc1f90ae7"],
  },
  {
    // invoke_agent carries the run's usage; the chat calls sit under agent_step spans.
    source: "Vercel AI SDK 7 with @ai-sdk/otel",
    request: otlpRequest("gen_ai", [
      ["01", null, "invoke_agent gpt-4.1", {
        ...op("invoke_agent"),
        "gen_ai.provider.name": "openai",
        "gen_ai.request.model": "gpt-4.1",
        "gen_ai.agent.name": "weather",
        "gen_ai.usage.input_tokens": { json: 100 },
        "gen_ai.usage.output_tokens": { json: 20 },
        "gen_ai.usage.cache_read.input_tokens": { json: 0 },
      }],
      ["02", "01", "step 1", op("agent_step")],
      ["03", "02", "chat gpt-4.1", AI_SDK_CHAT],
      ["04", "02", "execute_tool get_weather", {
        ...op("execute_tool"),
        "gen_ai.tool.name": "get_weather",
        "gen_ai.tool.call.id": "call_1",
        "gen_ai.tool.type": "function",
        "gen_ai.tool.call.arguments": "{\"city\":\"Oslo\"}",
        "gen_ai.tool.call.result": "{\"forecast\":\"rain\"}",
      }],
      ["05", "01", "step 2", op("agent_step")],
      ["06", "05", "chat gpt-4.1", AI_SDK_CHAT],
    ]),
    totals: [100, 20],
    aggregates: ["invoke_agent gpt-4.1"],
  },
  {
    // The older ai.* telemetry: ai.generateText carries ai.usage summed over its doGenerate calls.
    source: "Vercel AI SDK ai.* telemetry",
    request: fixture("vercel-ai-sdk.json"),
    totals: [260, 42],
    aggregates: ["ai.generateText"],
  },
  {
    // Usage only on chat; model_generation, agent_step, processor_run and model_chunk carry none.
    source: "Mastra",
    request: otlpRequest("mastra", [
      ["01", null, "invoke_agent weather", { ...op("invoke_agent"), "gen_ai.agent.name": "weather" }],
      ["02", "01", "generic weather", op("generic")],
      ["03", "02", "model_generation gpt-4.1", { ...op("model_generation"), "gen_ai.request.model": "gpt-4.1" }],
      ["04", "03", "agent_step weather", op("agent_step")],
      ["05", "04", "processor_run input", op("processor_run")],
      ["06", "04", "processor_run output", op("processor_run")],
      ["07", "04", "chat gpt-4.1", MASTRA_CHAT],
      ["08", "04", "model_chunk", op("model_chunk")],
      ["09", "04", "execute_tool get_weather", { ...op("execute_tool"), "gen_ai.tool.name": "get_weather" }],
      ["0a", "04", "model_chunk", op("model_chunk")],
      ["0b", "03", "agent_step weather", op("agent_step")],
      ["0c", "0b", "processor_run input", op("processor_run")],
      ["0d", "0b", "processor_run output", op("processor_run")],
      ["0e", "0b", "chat gpt-4.1", MASTRA_CHAT],
      ["0f", "0b", "model_chunk", op("model_chunk")],
    ]),
    totals: [100, 20],
    aggregates: [],
  },
  {
    source: "Google ADK",
    request: otlpRequest("gcp.vertex.agent", [
      ["01", null, "invoke_workflow forecaster", op("invoke_workflow")],
      ["02", "01", "invoke_agent forecaster", { ...op("invoke_agent"), "gen_ai.agent.name": "forecaster" }],
      ["03", "02", "generate_content gpt-4.1", ADK_CALL],
      ["04", "02", "execute_tool get_weather", { ...op("execute_tool"), "gen_ai.tool.name": "get_weather" }],
      ["05", "02", "generate_content gpt-4.1", ADK_CALL],
    ]),
    totals: [100, 20],
    aggregates: [],
  },
  {
    source: "OpenAI Agents SDK via OpenInference",
    request: otlpRequest("openinference.instrumentation.openai_agents", [
      ["01", null, "Agent workflow", oi("AGENT")],
      ["02", "01", "Agent workflow", oi("CHAIN")],
      ["03", "02", "forecaster", oi("AGENT")],
      ["04", "03", "turn", oi("CHAIN")],
      ["05", "04", "response", OI_LLM],
      ["06", "04", "get_weather", { ...oi("TOOL"), "tool.name": "get_weather" }],
      ["07", "03", "turn", oi("CHAIN")],
      ["08", "07", "response", OI_LLM],
    ]),
    totals: [100, 20],
    aggregates: [],
  },
  {
    // _prepare_chat_with_tools is marked LLM with no usage and no model.
    source: "LlamaIndex via OpenInference",
    request: otlpRequest("openinference.instrumentation.llama_index", [
      ["01", null, "AgentWorkflow.run", oi("CHAIN")],
      ["02", "01", "FunctionAgent.take_step", oi("AGENT")],
      ["03", "02", "OpenAI._prepare_chat_with_tools", oi("LLM")],
      ["04", "02", "OpenAI.astream_chat", OI_LLM],
      ["05", "01", "FunctionTool.acall", { ...oi("TOOL"), "tool.name": "get_weather" }],
      ["06", "01", "FunctionAgent.take_step", oi("AGENT")],
      ["07", "06", "OpenAI._prepare_chat_with_tools", oi("LLM")],
      ["08", "06", "OpenAI.astream_chat", OI_LLM],
    ]),
    totals: [100, 20],
    aggregates: [],
  },
  {
    source: "LangGraph via OpenInference",
    request: otlpRequest("openinference.instrumentation.langchain", [
      ["01", null, "LangGraph", oi("CHAIN")],
      ["02", "01", "agent", oi("CHAIN")],
      ["03", "02", "ChatOpenAI", OI_LLM],
      ["04", "01", "tools", oi("CHAIN")],
      ["05", "04", "get_weather", { ...oi("TOOL"), "tool.name": "get_weather" }],
      ["06", "01", "agent", oi("CHAIN")],
      ["07", "06", "ChatOpenAI", OI_LLM],
    ]),
    totals: [100, 20],
    aggregates: [],
  },
];

for (const { source, request, totals, aggregates } of SOURCES) {
  test(`${source}: each model call is counted once in the trace totals`, () => {
    const spans = ingested(request);
    const { inputTokens, outputTokens } = usageTotals(spans);
    assert.deepEqual([inputTokens, outputTokens], totals);
    const flags = usageTotalFlags(spans);
    assert.deepEqual(
      spans.filter((each) => flags.get(each.spanId)?.tokensIncludeChildren === true).map((each) => each.name),
      aggregates,
    );
  });
}
