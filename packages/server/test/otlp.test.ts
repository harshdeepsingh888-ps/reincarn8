import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, test, type TestContext } from "node:test";

import { Pool } from "pg";

import { createApp, type V1Deps } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { anyValue, nanosToTimestamp } from "../src/modules/otlp/otlp-convert";
import { exceedsJsonDepth, MAX_JSON_DEPTH } from "../src/shared/json";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { getCassette, getTraceDetail, ingestSpans } from "../src/modules/tracing/tracing.service";
import type { IngestSpan } from "../src/modules/tracing/types";
import { anyOf, chatContent, genAiExport, INPUT_MESSAGES, OUTPUT_MESSAGES, SYSTEM_INSTRUCTIONS, TOOL_DEFINITIONS } from "./helpers/genai-v010";

const KEY = "at_test_otlp_key";
const PROJECT = "7b0c2f3e-0000-4000-8000-000000000001";

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(__dirname, "fixtures", "otlp", name), "utf8")) as Record<string, unknown>;
}

const notUsed = () => Promise.reject(new Error("not used"));

/** The app with fake auth and storage: every ingested batch is kept. */
async function startApp(t: TestContext, ingestMaxBodyBytes = 5 * 1024 * 1024) {
  const batches: IngestSpan[][] = [];
  const v1: V1Deps = {
    findProjectIdByApiKey: async (key) => (key === KEY ? PROJECT : null),
    ingestSpans: async (_projectId, spans) => {
      batches.push([...spans]);
      return { accepted: spans.length, duplicates: 0 };
    },
    listTraces: notUsed,
    getTraceDetail: notUsed,
    getTraceOutline: notUsed,
    getSpan: notUsed,
    getCassette: notUsed,
    getDiff: notUsed,
    ingestMaxBodyBytes,
  };
  const server = createApp({ v1 }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function post(body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
    const response = await fetch(`${baseUrl}/otlp/v1/traces`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...headers },
      body,
    });
    return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, unknown> };
  }
  return { batches, post };
}

test("GenAI semantic conventions map to span columns, as migration 002 documents", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(JSON.stringify(fixture("genai-semconv.json")));
  assert.deepEqual(response, { ...response, status: 200, body: {} });
  assert.equal(batches.length, 1);
  const [agent, chat, tool, plain] = batches[0] ?? [];

  assert.deepEqual(agent, {
    traceId: "5b8efff798038103d269b633813fc60c",
    spanId: "eee19b7ec3c1b174",
    parentSpanId: null,
    name: "invoke_agent support",
    kind: "agent",
    status: "ok",
    startTime: "2026-05-01T09:00:00.000Z",
    endTime: "2026-05-01T09:00:02.500Z",
    sequence: null,
    error: null,
    model: null,
    provider: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    costSource: null,
    costNote: null,
    attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support", "service.name": "support-bot" },
  });
  assert.equal(chat?.kind, "llm");
  assert.equal(chat?.parentSpanId, "eee19b7ec3c1b174");
  assert.equal(chat?.startTime, "2026-05-01T09:00:00.010Z", "milliseconds, as /v1/spans stores them");
  assert.equal(chat?.model, "gpt-4o-mini", "the request model wins");
  assert.equal(chat?.provider, "openai");
  assert.deepEqual([chat?.inputTokens, chat?.outputTokens], [120, 30]);
  assert.deepEqual(chat?.input, [{ role: "user", parts: [{ type: "text", content: "Where is order 42?" }] }]);
  assert.deepEqual(chat?.output, [{ role: "assistant", parts: [{ type: "tool_call", name: "lookup_order", arguments: { id: 42 } }] }]);
  assert.deepEqual(chat?.attributes, {
    "gen_ai.operation.name": "chat",
    "gen_ai.response.model": "gpt-4o-mini-2024-07-18",
    "gen_ai.request.temperature": 0.2,
    "service.name": "support-bot",
  });

  assert.equal(tool?.kind, "tool");
  assert.equal(tool?.status, "error");
  assert.deepEqual(tool?.input, { id: 42 });
  assert.deepEqual(tool?.error, {
    type: "TimeoutError",
    message: "orders API timed out after 400 ms",
    stack: "TimeoutError: orders API timed out\n    at lookup_order (tools.py:12)",
  });

  assert.equal(plain?.kind, "function");
  assert.equal(plain?.status, "ok");
  assert.deepEqual(plain?.attributes, { "reply.length": 58, "reply.tags": ["order", "delay"], cached: false, "service.name": "support-bot" });
  assert.ok(batches[0]?.every((span) => span.sequence === null), "OTLP spans have no sequence");
});

test("Vercel AI SDK telemetry: generateText, doGenerate and toolCall spans", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(JSON.stringify(fixture("vercel-ai-sdk.json")));
  assert.equal(response.status, 200);
  const spans = batches[0] ?? [];
  assert.deepEqual(
    spans.map((span) => [span.name, span.kind, span.model, span.provider, span.inputTokens, span.outputTokens]),
    [
      ["ai.generateText", "agent", "gpt-4o-mini", "openai.chat", 260, 42],
      ["ai.generateText.doGenerate", "llm", "gpt-4o-mini", "openai.chat", 120, 20],
      // A tool span's name gets the tool's name, when it does not have it.
      ["ai.toolCall weather", "tool", null, null, null, null],
      ["ai.generateText.doGenerate", "llm", "gpt-4o-mini", "openai.chat", 140, 22],
    ],
  );
  const [generate, firstCall, toolCall, secondCall] = spans;
  assert.deepEqual(generate?.input, { prompt: "Weather in Oslo?" });
  assert.equal(generate?.output, "Rain in Oslo; take an umbrella.");
  assert.deepEqual(firstCall?.input, [{ role: "user", content: [{ type: "text", text: "Weather in Oslo?" }] }]);
  assert.deepEqual(firstCall?.output, [{ toolCallType: "function", toolCallId: "call_1", toolName: "weather", args: '{"city":"Oslo"}' }]);
  assert.deepEqual(toolCall?.input, { city: "Oslo" });
  assert.deepEqual(toolCall?.output, { city: "Oslo", forecast: "rain" });
  assert.equal(toolCall?.attributes["ai.toolCall.name"], "weather");
  assert.equal(toolCall?.attributes["reincarn8.otlp.span_name"], "ai.toolCall");
  assert.equal(firstCall?.attributes["reincarn8.otlp.span_name"], undefined, "only tool spans are renamed");
  assert.equal(secondCall?.output, "Rain in Oslo; take an umbrella.");
  // The doGenerate span's provider came from gen_ai.system; ai.model.provider stays an attribute.
  assert.equal(firstCall?.attributes["ai.model.provider"], "openai.chat");
});

test("partial success: bad spans are rejected one by one, the rest are stored", async (t) => {
  const { batches, post } = await startApp(t);
  const good = (spanId: string, name: string) => ({
    traceId: "5b8efff798038103d269b633813fc60d",
    spanId,
    name,
    startTimeUnixNano: "1777626000000000000",
    endTimeUnixNano: "1777626001000000000",
  });
  const body = {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              good("1111111111111111", "kept"),
              { ...good("2222222222222222", "bad id"), traceId: "not-hex" },
              good("1111111111111111", "repeat"),
              { ...good("3333333333333333", "no end"), endTimeUnixNano: undefined },
            ],
          },
        ],
      },
    ],
  };
  const response = await post(JSON.stringify(body));
  assert.equal(response.status, 200);
  const partial = response.body.partialSuccess as { rejectedSpans: string; errorMessage: string };
  assert.equal(partial.rejectedSpans, "3");
  assert.match(partial.errorMessage, /^3 of 4 spans were rejected: span 1 \(bad id\): traceId /);
  assert.match(partial.errorMessage, /span 2 \(repeat\): repeats the traceId and spanId of an earlier span/);
  assert.match(partial.errorMessage, /span 3 \(no end\): endTime /);
  assert.deepEqual(
    batches.map((batch) => batch.map((span) => span.name)),
    [["kept"]],
  );
});

test("an empty export is a success; a malformed body is a 400 Status", async (t) => {
  const { batches, post } = await startApp(t);
  assert.deepEqual((await post("{}")).body, {});
  assert.deepEqual((await post(JSON.stringify({ resourceSpans: [] }))).body, {});

  const notOtlp = await post(JSON.stringify({ resourceSpans: 3 }));
  assert.equal(notOtlp.status, 400);
  assert.equal(notOtlp.body.code, 3);
  assert.match(String(notOtlp.body.message), /ExportTraceServiceRequest/);

  const badJson = await post("{ nope");
  assert.deepEqual(badJson, { ...badJson, status: 400, body: { code: 3, message: "Request body is not valid JSON" } });

  const tooMany = await post(
    JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: 1001 }, () => ({})) }] }] }),
  );
  assert.equal(tooMany.status, 400);
  assert.match(String(tooMany.body.message), /at most 1000 spans; got 1001/);
  assert.equal(batches.length, 0);
});

test("a wrong or missing key is a 401 Status, before the body is read", async (t) => {
  const { batches, post } = await startApp(t);
  const wrong = await post(JSON.stringify(fixture("genai-semconv.json")), { authorization: "Bearer at_wrong" });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, 16);
  assert.equal(wrong.headers.get("www-authenticate"), 'Bearer realm="reincarn8"');
  const missing = await post("{}", { authorization: "" });
  assert.equal(missing.status, 401);
  assert.equal(batches.length, 0);
});

test("an oversized body is a 413, the ingest limit of /v1/spans", async (t) => {
  const { batches, post } = await startApp(t, 2048);
  const response = await post(JSON.stringify(fixture("genai-semconv.json")));
  assert.equal(response.status, 413);
  assert.deepEqual(response.body, { code: 3, message: "Request body exceeds the 2048-byte limit" });
  assert.equal(batches.length, 0);
});

test("another Content-Type is a 415 in JSON that names the two protocols that work", async (t) => {
  const { batches, post } = await startApp(t);
  for (const contentType of ["application/grpc", "application/grpc+proto", "application/protobuf", "text/plain"]) {
    const response = await post("\n\u0002\b\u0001", { "content-type": contentType });
    assert.equal(response.status, 415, contentType);
    assert.equal(response.body.code, 3);
    assert.match(String(response.body.message), /OTEL_EXPORTER_OTLP_PROTOCOL=http\/protobuf or http\/json .+gRPC is not supported/);
  }
  assert.equal(batches.length, 0);
});

test("anyValue and nanosToTimestamp", () => {
  assert.equal(anyValue({ intValue: "9007199254740993" }), "9007199254740993", "too big for a number: kept as text");
  assert.equal(anyValue({ intValue: "-5" }), -5);
  assert.deepEqual(anyValue({ kvlistValue: { values: [{ key: "a", value: { boolValue: true } }] } }), { a: true });
  assert.equal(anyValue({ bytesValue: "AQID" }), "AQID");
  assert.equal(anyValue({}), null);
  assert.equal(nanosToTimestamp("1777626000123456789"), "2026-05-01T09:00:00.123456Z");
  assert.equal(nanosToTimestamp("0"), undefined);
  assert.equal(nanosToTimestamp("soon"), undefined);
});

/** An OTLP AnyValue of `depth` nested arrays, as JSON text. */
function nestedAnyValue(depth: number): string {
  return '{"arrayValue":{"values":['.repeat(depth) + '{"stringValue":"x"}' + "]}}".repeat(depth);
}

/**
 * An export with one span per entry, named `name`, whose attribute "deep"
 * is the AnyValue JSON text `value`. The values are spliced in as text:
 * JSON.stringify would overflow the stack on the deepest.
 */
function exportWithAttributes(entries: ReadonlyArray<{ name: string; value: string }>): string {
  const spans = entries.map(({ name }, index) => ({
    traceId: "5b8efff798038103d269b633813fc60c",
    spanId: (index + 1).toString(16).padStart(16, "0"),
    name,
    startTimeUnixNano: "1767225600000000000",
    endTimeUnixNano: "1767225601000000000",
    attributes: [{ key: "deep", value: `@VALUE${index}@` }],
  }));
  let text = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
  entries.forEach(({ value }, index) => {
    text = text.replace(`"@VALUE${index}@"`, () => value);
  });
  return text;
}

test("an attribute nested too deep rejects only its own span, at the limit /v1/spans has", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(
    exportWithAttributes([
      { name: "flat", value: '{"stringValue":"x"}' },
      { name: "127 levels", value: nestedAnyValue(127) },
      { name: "128 levels", value: nestedAnyValue(128) },
      { name: "129 levels", value: nestedAnyValue(129) },
      { name: "100,000 levels", value: nestedAnyValue(100_000) },
    ]),
  );
  assert.equal(response.status, 200);
  // The attributes object is a level too, as on /v1/spans: a value nested
  // 127 levels makes attributes 128 deep, the most a span may hold. The
  // message is the /v1/spans validator's own.
  const tooDeep = "attributes must not be nested more than 128 levels deep";
  assert.deepEqual(response.body, {
    partialSuccess: {
      rejectedSpans: "3",
      errorMessage: `3 of 5 spans were rejected: span 2 (128 levels): ${tooDeep}; span 3 (129 levels): ${tooDeep}; span 4 (100,000 levels): ${tooDeep}`,
    },
  });
  assert.deepEqual(
    batches.map((batch) => batch.map((span) => span.name)),
    [["flat", "127 levels"]],
  );
  const kept = batches[0]?.[1]?.attributes.deep;
  assert.equal(exceedsJsonDepth(kept, 127), false, "stored whole, all 127 levels");
  assert.equal(exceedsJsonDepth(kept, 126), true);
});

test("anyValue converts at most one level past the limit, so validation rejects a deeper value without walking it", () => {
  const atLimit = anyValue(JSON.parse(nestedAnyValue(MAX_JSON_DEPTH)) as unknown);
  assert.equal(exceedsJsonDepth(atLimit, MAX_JSON_DEPTH), false, "converted whole");
  assert.equal(exceedsJsonDepth(atLimit, MAX_JSON_DEPTH - 1), true);
  for (const depth of [MAX_JSON_DEPTH + 1, 100_000]) {
    const deeper = anyValue(JSON.parse(nestedAnyValue(depth)) as unknown);
    assert.equal(exceedsJsonDepth(deeper, MAX_JSON_DEPTH), true, `${depth} levels: too deep for any field`);
    assert.equal(exceedsJsonDepth(deeper, MAX_JSON_DEPTH + 1), false, `${depth} levels: cut one level past the limit`);
  }
});

test("a gzip body that inflates past the limit is a 413", async (t) => {
  const { batches, post } = await startApp(t, 64 * 1024);
  const response = await post(new Uint8Array(gzipSync(" ".repeat(8 * 1024 * 1024))), { "content-encoding": "gzip" });
  assert.equal(response.status, 413);
  assert.equal(response.body.code, 3);
  assert.equal(batches.length, 0);
});

test("a 500 is a fixed google.rpc.Status, without the error's message", async (t) => {
  t.mock.method(console, "error", () => {});
  const failure = new Error("syntax error at or near \"INSERT INTO spans\"");
  const server = createApp({
    v1: {
      findProjectIdByApiKey: async () => PROJECT,
      ingestSpans: () => Promise.reject(failure),
      listTraces: notUsed,
      getTraceDetail: notUsed,
      getTraceOutline: notUsed,
      getSpan: notUsed,
      getCassette: notUsed,
      getDiff: notUsed,
      ingestMaxBodyBytes: 1024 * 1024,
    },
  }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/otlp/v1/traces`, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify(fixture("genai-semconv.json")),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { code: 13, message: "Internal server error" });
});

/** One GenAI chat span per entry, each in its own instrumentation scope. */
function chatExport(spans: Array<{ scope?: Record<string, unknown>; attributes: Record<string, Record<string, unknown>> }>) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [] },
        scopeSpans: spans.map(({ scope = { name: "test" }, attributes }, index) => ({
          scope,
          spans: [
            {
              traceId: "5b8efff798038103d269b633813fc60c",
              spanId: `c0000000000000${String(index + 1).padStart(2, "0")}`,
              name: "chat",
              kind: 3,
              startTimeUnixNano: "1772359200000000000",
              endTimeUnixNano: "1772359201000000000",
              attributes: Object.entries({ "gen_ai.operation.name": { stringValue: "chat" }, ...attributes }).map(([key, value]) => ({
                key,
                value,
              })),
              status: {},
            },
          ],
        })),
      },
    ],
  };
}

const int = (value: number) => ({ intValue: String(value) });

test("other names for the cache counts and the served tier are copied to ours; ours win; the originals stay", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(
    JSON.stringify(
      chatExport([
        // Anthropic's own spans, and the GenAI conventions' new name.
        { attributes: { "gen_ai.usage.input_tokens": int(1000), "gen_ai.usage.cache_write.input_tokens": int(400) } },
        // Both names: ours wins.
        {
          attributes: {
            "gen_ai.usage.cache_write.input_tokens": int(400),
            "gen_ai.usage.cache_creation.input_tokens": int(300),
          },
        },
        // The AI SDK's LegacyOpenTelemetry; its older ai.usage.cachedInputTokens is not mapped.
        {
          attributes: {
            "ai.usage.inputTokens": int(1000),
            "ai.usage.inputTokenDetails.cacheReadTokens": int(600),
            "ai.usage.inputTokenDetails.cacheWriteTokens": int(200),
            "ai.usage.cachedInputTokens": int(600),
          },
        },
        { attributes: { "ai.usage.cachedInputTokens": int(600) } },
        // The registry's served tier, and its deprecated name; the requested tier is not the served one.
        { attributes: { "openai.response.service_tier": { stringValue: "priority" } } },
        { attributes: { "gen_ai.openai.response.service_tier": { stringValue: "flex" } } },
        {
          attributes: {
            "openai.response.service_tier": { stringValue: "priority" },
            "reincarn8.llm.service_tier": { stringValue: "default" },
          },
        },
        { attributes: { "openai.request.service_tier": { stringValue: "priority" } } },
        // A malformed count is copied as it is, so it still means no estimate.
        { attributes: { "gen_ai.usage.cache_write.input_tokens": { stringValue: "400" } } },
      ]),
    ),
  );
  assert.equal(response.status, 200);
  const spans = batches[0] ?? [];
  const attributesOf = (index: number) => spans[index]?.attributes;
  assert.equal(spans[0]?.inputTokens, 1000);
  assert.deepEqual(attributesOf(0), {
    "gen_ai.operation.name": "chat",
    "gen_ai.usage.cache_write.input_tokens": 400,
    "gen_ai.usage.cache_creation.input_tokens": 400,
  });
  assert.equal(attributesOf(1)?.["gen_ai.usage.cache_creation.input_tokens"], 300);
  assert.equal(attributesOf(1)?.["gen_ai.usage.cache_write.input_tokens"], 400);
  assert.equal(spans[2]?.inputTokens, 1000);
  assert.deepEqual(attributesOf(2), {
    "gen_ai.operation.name": "chat",
    "ai.usage.inputTokenDetails.cacheReadTokens": 600,
    "ai.usage.inputTokenDetails.cacheWriteTokens": 200,
    "ai.usage.cachedInputTokens": 600,
    "gen_ai.usage.cache_read.input_tokens": 600,
    "gen_ai.usage.cache_creation.input_tokens": 200,
  });
  assert.deepEqual(attributesOf(3), { "gen_ai.operation.name": "chat", "ai.usage.cachedInputTokens": 600 });
  assert.equal(attributesOf(4)?.["reincarn8.llm.service_tier"], "priority");
  assert.equal(attributesOf(4)?.["openai.response.service_tier"], "priority");
  assert.equal(attributesOf(5)?.["reincarn8.llm.service_tier"], "flex");
  assert.equal(attributesOf(6)?.["reincarn8.llm.service_tier"], "default");
  assert.equal(attributesOf(7)?.["reincarn8.llm.service_tier"], undefined);
  assert.equal(attributesOf(8)?.["gen_ai.usage.cache_creation.input_tokens"], "400");
});

test("OpenLLMetry's Anthropic spans: the cache parts are added to its input tokens, in the versions checked", async (t) => {
  const { batches, post } = await startApp(t);
  const traceloop = (version: string) => ({ name: "@traceloop/instrumentation-anthropic", version });
  const usage = {
    "gen_ai.usage.input_tokens": int(100),
    "gen_ai.usage.output_tokens": int(50),
    "gen_ai.usage.cache_read.input_tokens": int(600),
    "gen_ai.usage.cache_creation.input_tokens": int(300),
  };
  const response = await post(
    JSON.stringify(
      chatExport([
        { scope: traceloop("0.27.0"), attributes: usage },
        { scope: traceloop("0.23.0"), attributes: usage },
        // Not checked: taken as they are.
        { scope: traceloop("0.28.0"), attributes: usage },
        { scope: { name: "@traceloop/instrumentation-anthropic" }, attributes: usage },
        { scope: { name: "@traceloop/instrumentation-openai", version: "0.27.0" }, attributes: usage },
        // No cache parts, or a malformed one: nothing to add.
        { scope: traceloop("0.27.0"), attributes: { "gen_ai.usage.input_tokens": int(100) } },
        {
          scope: traceloop("0.27.0"),
          attributes: { ...usage, "gen_ai.usage.cache_read.input_tokens": { stringValue: "600" } },
        },
      ]),
    ),
  );
  assert.equal(response.status, 200);
  const spans = batches[0] ?? [];
  assert.deepEqual(
    spans.map((span) => span.inputTokens),
    [1000, 1000, 100, 100, 100, 100, 100],
  );
  // What the instrumentation reported stays on the span.
  assert.equal(spans[0]?.attributes?.["gen_ai.usage.input_tokens"], 100);
  assert.equal(spans[0]?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 600);
  assert.equal(spans[2]?.attributes?.["gen_ai.usage.input_tokens"], undefined);
  assert.equal(spans[5]?.attributes?.["gen_ai.usage.input_tokens"], undefined);
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

describe(
  "OTLP on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL OTLP test" : false },
  () => {
    let pool: Pool;
    let baseUrl: string;
    let key: string;
    let keyHash: string;
    let close: () => Promise<void>;

    before(async () => {
      const url = TEST_DATABASE_URL ?? "";
      await runMigrations(url);
      pool = new Pool({ connectionString: url });
      const tracing = { repository: createTracingRepository(pool) };
      const apiKeys = { repository: createApiKeysRepository(pool) };
      const generated = generateApiKey();
      await apiKeys.repository.createApiKey(`otlp-${randomUUID()}`, { keyHash: generated.keyHash, keyPrefix: generated.keyPrefix });
      key = generated.key;
      keyHash = generated.keyHash;
      const server = createApp({
        v1: {
          findProjectIdByApiKey: (candidate) => findProjectIdByApiKey(candidate, apiKeys),
          ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
          listTraces: notUsed,
          getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
          getTraceOutline: notUsed,
          getSpan: notUsed,
          getCassette: (projectId, traceId) => getCassette(projectId, traceId, tracing),
          getDiff: notUsed,
          ingestMaxBodyBytes: 5 * 1024 * 1024,
        },
      }).listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      close = async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await pool.end();
      };
    });
    after(async () => close());

    test("a /v1/spans input nested 100,000 levels deep is a 400, before it reaches PostgreSQL", async () => {
      const span = {
        traceId: randomUUID().replaceAll("-", ""),
        spanId: "a1b2c3d4e5f60718",
        name: "deep",
        kind: "function",
        status: "ok",
        startTime: "2026-01-01T00:00:00.000Z",
        endTime: "2026-01-01T00:00:01.000Z",
        input: "@NESTED@",
      };
      const body = JSON.stringify({ spans: [span] }).replace('"@NESTED@"', () => "[".repeat(100_000) + "]".repeat(100_000));
      const response = await fetch(`${baseUrl}/v1/spans`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body,
      });
      assert.equal(response.status, 400);
      const stored = await pool.query("SELECT 1 FROM spans WHERE trace_id = $1", [span.traceId]);
      assert.equal(stored.rowCount, 0);
    });

    test("stored once, read back as a trace, and not replayable (no sequence)", async () => {
      const body = JSON.stringify(fixture("vercel-ai-sdk.json"));
      const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        // The second export is a retry: idempotent, still a success.
        const response = await fetch(`${baseUrl}/otlp/v1/traces`, { method: "POST", headers, body });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {});
      }
      const traceId = "0af7651916cd43dd8448eb211c80319c";
      const { rows } = await pool.query<{ count: string }>(
        // This test's project only: the fixture's trace id repeats across runs.
        `SELECT count(*) FROM spans s JOIN api_keys k ON k.project_id = s.project_id
          WHERE k.key_hash = $2 AND s.trace_id = $1 AND s.sequence IS NULL`,
        [traceId, keyHash],
      );
      assert.equal(rows[0]?.count, "4");

      const detail = await fetch(`${baseUrl}/v1/traces/${traceId}`, { headers });
      assert.equal(detail.status, 200);
      const trace = (await detail.json()) as { trace: { name: string; spanCount: number; inputTokens: number | null } };
      assert.equal(trace.trace.name, "ai.generateText");
      assert.equal(trace.trace.spanCount, 4);

      const cassette = await fetch(`${baseUrl}/v1/traces/${traceId}/cassette`, { headers });
      assert.equal(cassette.status, 409);
      assert.equal(((await cassette.json()) as { error: { code: string } }).error.code, "not_replayable");
    });
  },
);

// --- OpenInference ---

test("OpenInference spans of a LangGraph run, written to the spec, map to span columns", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(JSON.stringify(fixture("openinference-langchain.json")));
  assert.deepEqual(response, { ...response, status: 200, body: {} });
  const [chain, agent, openai, tool, retriever, anthropic] = batches[0] ?? [];

  // CHAIN: a step, not a model call. JSON text with an application/json mime type is parsed.
  assert.equal(chain?.kind, "function");
  assert.deepEqual(chain?.input, { messages: [["user", "What is the weather in Paris?"]] });
  assert.deepEqual(chain?.output, { messages: [{ role: "assistant", content: "It is 18°C and sunny in Paris." }] });
  assert.deepEqual(chain?.attributes, {
    "openinference.span.kind": "CHAIN",
    "input.mime_type": "application/json",
    "output.mime_type": "application/json",
    metadata: '{"langgraph_step":1,"thread_id":"t-42"}',
    "service.name": "weather-graph",
  });

  assert.equal(agent?.kind, "agent");
  assert.equal(agent?.input, "What is the weather in Paris?");
  assert.equal(agent?.output, "It is 18°C and sunny in Paris.");

  // LLM: the flattened messages win over input.value and output.value, which stay.
  assert.equal(openai?.kind, "llm");
  assert.equal(openai?.model, "gpt-4o-2024-08-06");
  assert.equal(openai?.provider, "openai", "llm.provider first");
  assert.deepEqual([openai?.inputTokens, openai?.outputTokens], [1200, 25]);
  assert.deepEqual(openai?.input, [
    { role: "system", content: "You are a weather assistant. Use the tools." },
    { role: "user", content: "What is the weather in Paris?" },
  ]);
  assert.deepEqual(openai?.output, [
    {
      role: "assistant",
      tool_calls: [{ id: "call_9f2", type: "function", function: { name: "get_weather", arguments: '{"city": "Paris"}' } }],
    },
  ]);
  const openaiAttributes = openai?.attributes ?? {};
  assert.deepEqual(
    Object.keys(openaiAttributes).filter((key) => key.startsWith("llm.input_messages") || key.startsWith("llm.output_messages")),
    [],
    "the message leaves used are removed",
  );
  assert.deepEqual(openaiAttributes, {
    "openinference.span.kind": "LLM",
    "llm.system": "openai",
    "llm.invocation_parameters": '{"model":"gpt-4o","temperature":0}',
    "input.value": openaiAttributes["input.value"],
    "input.mime_type": "application/json",
    "output.value": openaiAttributes["output.value"],
    "output.mime_type": "application/json",
    "llm.tools.0.tool.json_schema": openaiAttributes["llm.tools.0.tool.json_schema"],
    "llm.token_count.total": 1225,
    "llm.token_count.prompt_details.cache_read": 1024,
    "gen_ai.usage.cache_read.input_tokens": 1024,
    "service.name": "weather-graph",
  });
  assert.equal(typeof openaiAttributes["input.value"], "string");

  // TOOL: input.value and output.value are the arguments and the result.
  assert.equal(tool?.kind, "tool");
  assert.deepEqual(tool?.input, { city: "Paris" });
  assert.equal(tool?.output, "18°C, sunny");
  assert.equal(tool?.attributes?.["tool.name"], "get_weather");

  // RETRIEVER: the query is the input; the documents stay in the attributes.
  assert.equal(retriever?.kind, "retrieval");
  assert.equal(retriever?.input, "Paris weather in December");
  assert.equal(retriever?.output, undefined);
  assert.equal(retriever?.attributes?.["retrieval.documents.0.document.score"], 0.83);

  // Tool calls and a tool result in the input; reasoning and text content items in the output.
  assert.equal(anthropic?.provider, "anthropic");
  assert.deepEqual([anthropic?.inputTokens, anthropic?.outputTokens], [1540, 40], "the prompt count already holds the cache parts");
  assert.deepEqual(anthropic?.input, [
    { role: "system", content: "You are a weather assistant. Use the tools." },
    { role: "user", content: "What is the weather in Paris?" },
    {
      role: "assistant",
      tool_calls: [{ id: "call_9f2", type: "function", function: { name: "get_weather", arguments: '{"city": "Paris"}' } }],
    },
    { role: "tool", name: "get_weather", tool_call_id: "call_9f2", content: "18°C, sunny" },
  ]);
  assert.deepEqual(anthropic?.output, [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "The tool says 18°C and sunny.", signature: "EuYBCkQYAiJA" },
        { type: "text", text: "It is 18°C and sunny in Paris." },
      ],
    },
  ]);
  assert.equal(anthropic?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 1000);
  assert.equal(anthropic?.attributes?.["gen_ai.usage.cache_creation.input_tokens"], 300);
  assert.equal(anthropic?.attributes?.["llm.token_count.prompt_details.cache_write"], 300, "the original stays");
});

/** One span per entry, with only the attributes given, in one scope. */
function spansExport(spans: Array<Record<string, Record<string, unknown>>>) {
  return {
    resourceSpans: [
      {
        scopeSpans: [
          {
            scope: { name: "openinference.instrumentation.test" },
            spans: spans.map((attributes, index) => ({
              traceId: "6c8efff798038103d269b633813fc60c",
              spanId: `d0000000000000${String(index + 1).padStart(2, "0")}`,
              name: `span ${index + 1}`,
              kind: 1,
              startTimeUnixNano: "1772359200000000000",
              endTimeUnixNano: "1772359201000000000",
              attributes: Object.entries(attributes).map(([key, value]) => ({ key, value })),
              status: {},
            })),
          },
        ],
      },
    ],
  };
}

const str = (value: string) => ({ stringValue: value });

test("openinference.span.kind: LLM, TOOL, AGENT, the three retrieval kinds, and function for the rest", async (t) => {
  const { batches, post } = await startApp(t);
  const kinds = ["LLM", "TOOL", "AGENT", "RETRIEVER", "EMBEDDING", "RERANKER", "CHAIN", "GUARDRAIL", "EVALUATOR", "UNKNOWN", "SOMETHING_NEW", "llm"];
  const response = await post(JSON.stringify(spansExport(kinds.map((kind) => ({ "openinference.span.kind": str(kind) })))));
  assert.equal(response.status, 200);
  assert.deepEqual(
    (batches[0] ?? []).map((span) => span.kind),
    ["llm", "tool", "agent", "retrieval", "retrieval", "retrieval", "function", "function", "function", "function", "function", "llm"],
  );
  assert.equal(batches[0]?.[0]?.attributes?.["openinference.span.kind"], "LLM", "it stays, as gen_ai.operation.name does");
});

test("OpenInference input.value and output.value: application/json is parsed whatever it holds, other text as other attributes are", async (t) => {
  const { batches, post } = await startApp(t);
  const chain = { "openinference.span.kind": str("CHAIN") };
  const response = await post(
    JSON.stringify(
      spansExport([
        { ...chain, "input.value": str("42"), "input.mime_type": str("application/json"), "output.value": str('"done"'), "output.mime_type": str("application/json; charset=utf-8") },
        { ...chain, "input.value": str("{not json"), "input.mime_type": str("application/json") },
        // Text that looks like JSON is parsed, as gen_ai.* and ai.* text is; other text stays text.
        { ...chain, "input.value": str('{"city": "Paris"}'), "input.mime_type": str("text/plain"), "output.value": str("42"), "output.mime_type": str("text/plain") },
        { ...chain, "input.value": str('["a", "b"]') },
        { ...chain, "input.value": str("hello") },
      ]),
    ),
  );
  assert.equal(response.status, 200);
  const spans = batches[0] ?? [];
  assert.deepEqual([spans[0]?.input, spans[0]?.output], [42, "done"]);
  assert.equal(spans[1]?.input, "{not json");
  assert.deepEqual([spans[2]?.input, spans[2]?.output], [{ city: "Paris" }, "42"]);
  assert.deepEqual(spans[3]?.input, ["a", "b"]);
  assert.equal(spans[4]?.input, "hello");
  assert.deepEqual(spans[0]?.attributes, {
    "openinference.span.kind": "CHAIN",
    "input.mime_type": "application/json",
    "output.mime_type": "application/json; charset=utf-8",
  });
});

test("OpenInference messages: content items, ordered tool_use items, indices in order with gaps closed; other leaves stay", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(
    JSON.stringify(
      spansExport([
        {
          "openinference.span.kind": str("LLM"),
          "llm.input_messages.10.message.role": str("user"),
          "llm.input_messages.10.message.content": str("And this one?"),
          "llm.input_messages.2.message.role": str("user"),
          "llm.input_messages.2.message.contents.1.message_content.type": str("image"),
          "llm.input_messages.2.message.contents.1.message_content.image.image.url": str("https://example.com/photo.jpg"),
          "llm.input_messages.2.message.contents.0.message_content.type": str("text"),
          "llm.input_messages.2.message.contents.0.message_content.text": str("What is in this image?"),
          // Not rebuilt: the deprecated function call leaves, and an index of more than 9 digits.
          "llm.input_messages.2.message.function_call_name": str("lookup"),
          "llm.input_messages.1234567890.message.role": str("user"),
          "llm.output_messages.0.message.role": str("assistant"),
          "llm.output_messages.0.message.content": str("A cat."),
          "llm.output_messages.0.message.contents.0.message_content.type": str("tool_use"),
          "llm.output_messages.0.message.contents.0.tool_call.id": str("toolu_1"),
          "llm.output_messages.0.message.contents.0.tool_call.function.name": str("zoom"),
          "llm.output_messages.0.message.contents.0.tool_call.function.arguments": str('{"x": 1}'),
          "input.value": str("raw"),
        },
        // No messages: input.value and output.value.
        { "openinference.span.kind": str("LLM"), "input.value": str("Say hi"), "output.value": str("hi") },
        // Messages on a span that is not an LLM span are left as they are.
        { "openinference.span.kind": str("CHAIN"), "llm.input_messages.0.message.role": str("user") },
        // Only leaves that are not rebuilt: no message, so input.value.
        { "openinference.span.kind": str("LLM"), "llm.input_messages.0.message.function_call_name": str("lookup"), "input.value": str("raw") },
        // A gen_ai.* message attribute with no value is still the input, as before.
        { "gen_ai.operation.name": str("chat"), "gen_ai.input.messages": {}, "input.value": str("raw") },
      ]),
    ),
  );
  assert.equal(response.status, 200);
  const [llm, plain, chain, unmapped, nullInput] = batches[0] ?? [];
  assert.deepEqual(llm?.input, [
    {
      role: "user",
      content: [
        { type: "text", text: "What is in this image?" },
        { type: "image", url: "https://example.com/photo.jpg" },
      ],
    },
    { role: "user", content: "And this one?" },
  ]);
  assert.deepEqual(llm?.output, [
    {
      role: "assistant",
      content: "A cat.",
      contents: [{ type: "tool_use", id: "toolu_1", name: "zoom", input: { x: 1 } }],
    },
  ]);
  assert.deepEqual(llm?.attributes, {
    "openinference.span.kind": "LLM",
    "llm.input_messages.2.message.function_call_name": "lookup",
    "llm.input_messages.1234567890.message.role": "user",
    "input.value": "raw",
  });
  assert.deepEqual([plain?.input, plain?.output], ["Say hi", "hi"]);
  assert.equal(chain?.input, undefined);
  assert.equal(chain?.attributes?.["llm.input_messages.0.message.role"], "user");
  assert.equal(unmapped?.input, "raw");
  assert.equal(unmapped?.attributes?.["llm.input_messages.0.message.function_call_name"], "lookup");
  assert.equal(nullInput?.input, null);
  assert.equal(nullInput?.attributes?.["input.value"], "raw");
});

test("gen_ai.* and ai.* come before OpenInference, field by field; OpenInference attributes not used stay", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(
    JSON.stringify(
      spansExport([
        // OpenInference with OPENINFERENCE_ENABLE_GENAI_SEMCONV: both sets.
        {
          "gen_ai.operation.name": str("chat"),
          "openinference.span.kind": str("AGENT"),
          "gen_ai.request.model": str("gpt-4o"),
          "llm.model_name": str("gpt-4o-2024-08-06"),
          "gen_ai.provider.name": str("openai"),
          "llm.provider": str("azure"),
          "gen_ai.usage.input_tokens": int(500),
          "llm.token_count.prompt": int(500),
          "llm.token_count.prompt_details.cache_read": int(400),
          "gen_ai.input.messages": str('[{"role":"user","parts":[{"type":"text","content":"hi"}]}]'),
          "llm.input_messages.0.message.role": str("user"),
          "llm.input_messages.0.message.content": str("hi"),
        },
        // Only some fields from gen_ai.*: the others from OpenInference.
        {
          "openinference.span.kind": str("LLM"),
          "gen_ai.request.model": str("gpt-4o"),
          "llm.model_name": str("gpt-4o-2024-08-06"),
          "llm.system": str("openai"),
          "llm.token_count.prompt": int(300),
          "llm.token_count.completion": int(20),
          "llm.token_count.prompt_details.cache_read": int(200),
          "llm.token_count.prompt_details.cache_write": int(50),
        },
        // The openinference-vercel processor: the AI SDK's counts win, and its
        // cache_read (the AI SDK 5's cachedInputTokens) is not copied.
        {
          "ai.operationId": str("ai.generateText.doGenerate"),
          "openinference.span.kind": str("LLM"),
          "ai.usage.promptTokens": int(100),
          "llm.token_count.prompt": int(100),
          "llm.token_count.prompt_details.cache_read": int(600),
        },
        // An ai.operationId that is not mapped leaves the kind to OpenInference.
        { "ai.operationId": str("ai.embed"), "openinference.span.kind": str("EMBEDDING") },
        // Our cache names win over OpenInference's.
        {
          "openinference.span.kind": str("LLM"),
          "llm.token_count.prompt": int(300),
          "gen_ai.usage.cache_read.input_tokens": int(100),
          "llm.token_count.prompt_details.cache_read": int(200),
        },
        // llm.model_name, else the response model, else the request model.
        { "openinference.span.kind": str("LLM"), "llm.request.model_name": str("claude-opus-5"), "llm.response.model_name": str("claude-opus-4-8") },
      ]),
    ),
  );
  assert.equal(response.status, 200);
  const [both, mixed, vercel, embed, ours, routed] = batches[0] ?? [];

  assert.equal(both?.kind, "llm");
  assert.deepEqual([both?.model, both?.provider, both?.inputTokens], ["gpt-4o", "openai", 500]);
  assert.deepEqual(both?.input, [{ role: "user", parts: [{ type: "text", content: "hi" }] }]);
  assert.deepEqual(both?.attributes, {
    "gen_ai.operation.name": "chat",
    "openinference.span.kind": "AGENT",
    "llm.model_name": "gpt-4o-2024-08-06",
    "llm.provider": "azure",
    "llm.token_count.prompt": 500,
    "llm.token_count.prompt_details.cache_read": 400,
    "llm.input_messages.0.message.role": "user",
    "llm.input_messages.0.message.content": "hi",
  });

  assert.deepEqual([mixed?.model, mixed?.provider, mixed?.inputTokens, mixed?.outputTokens], ["gpt-4o", "openai", 300, 20]);
  assert.equal(mixed?.attributes?.["llm.model_name"], "gpt-4o-2024-08-06");
  assert.equal(mixed?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 200);
  assert.equal(mixed?.attributes?.["gen_ai.usage.cache_creation.input_tokens"], 50);

  assert.deepEqual([vercel?.kind, vercel?.inputTokens], ["llm", 100]);
  assert.equal(vercel?.attributes?.["llm.token_count.prompt"], 100);
  assert.equal(vercel?.attributes?.["gen_ai.usage.cache_read.input_tokens"], undefined);

  assert.equal(embed?.kind, "retrieval");
  assert.equal(ours?.attributes?.["gen_ai.usage.cache_read.input_tokens"], 100);
  assert.equal(routed?.model, "claude-opus-4-8");
  assert.equal(routed?.attributes?.["llm.request.model_name"], "claude-opus-5");
});

test("gen_ai.operation.name values of semantic-conventions-genai v0.1.0 map to kinds", async (t) => {
  const { batches, post } = await startApp(t);
  const expected: Array<[string, string]> = [
    ["chat", "llm"],
    ["text_completion", "llm"],
    ["generate_content", "llm"],
    ["realtime_inference", "llm"],
    ["execute_tool", "tool"],
    ["invoke_agent", "agent"],
    ["create_agent", "agent"],
    ["invoke_workflow", "agent"],
    ["embeddings", "retrieval"],
    ["retrieval", "retrieval"],
    ["search_memory", "retrieval"],
    ["plan", "function"],
    ["invoke_runner", "function"],
    ["fetch_response", "function"],
    ["user_speech", "function"],
    ["create_memory", "function"],
    ["update_memory", "function"],
    ["upsert_memory", "function"],
    ["delete_memory", "function"],
    ["create_memory_store", "function"],
    ["delete_memory_store", "function"],
    ["invoke_my_framework", "function"],
  ];
  const response = await post(JSON.stringify(genAiExport(expected.map(([operation]) => ({ "gen_ai.operation.name": str(operation) })))));
  assert.equal(response.status, 200);
  assert.deepEqual(
    (batches[0] ?? []).map((span, index) => [expected[index]?.[0], span.kind]),
    expected,
  );
});

test("v0.1.0 structured values: messages with nested tool calls, system instructions first, tool definitions kept", async (t) => {
  const { batches, post } = await startApp(t);
  const response = await post(JSON.stringify(genAiExport([chatContent("structured"), chatContent("text")])));
  assert.deepEqual([response.status, response.body], [200, {}]);
  const [structured, text] = batches[0] ?? [];
  assert.equal(structured?.kind, "llm");
  assert.deepEqual(structured?.input, [{ role: "system", parts: SYSTEM_INSTRUCTIONS }, ...(INPUT_MESSAGES as unknown[])]);
  assert.deepEqual(structured?.output, OUTPUT_MESSAGES);
  assert.deepEqual(structured?.attributes, {
    "gen_ai.operation.name": "chat",
    "gen_ai.tool.definitions": TOOL_DEFINITIONS,
    "service.name": "weather-agent",
  });
  // The arguments stay an object, numbers numbers.
  const assistant = (structured?.input as Array<{ parts: Array<{ arguments?: unknown }> }>)[2];
  assert.deepEqual(assistant?.parts[0]?.arguments, { city: "Oslo", options: { units: "metric", days: 2, hourly: [6, 12, 18] } });
  // JSON text, as instrumentations before v0.1.0 send it: the same span, apart from its id and name.
  assert.deepEqual({ ...text, spanId: structured?.spanId, name: structured?.name }, structured);
});

test("gen_ai.system_instructions stays an attribute without gen_ai.input.messages; text that is not JSON is one text part", async (t) => {
  const { batches, post } = await startApp(t);
  const chat = { "gen_ai.operation.name": str("chat") };
  const response = await post(
    JSON.stringify(
      genAiExport([
        { ...chat, "gen_ai.system_instructions": anyOf(SYSTEM_INSTRUCTIONS) },
        { ...chat, "gen_ai.system_instructions": str("Be brief."), "gen_ai.input.messages": anyOf([{ role: "user", parts: [] }]) },
        { ...chat, "gen_ai.system_instructions": str("Be brief."), "ai.prompt.messages": str('[{"role":"user","content":"hi"}]') },
        { ...chat, "gen_ai.system_instructions": anyOf({ type: "text" }), "gen_ai.input.messages": anyOf([]) },
        { ...chat, "gen_ai.system_instructions": str("Be brief."), "gen_ai.input.messages": str("not JSON") },
      ]),
    ),
  );
  assert.equal(response.status, 200);
  const spans = batches[0] ?? [];
  assert.deepEqual([spans[0]?.input, spans[0]?.attributes?.["gen_ai.system_instructions"]], [undefined, SYSTEM_INSTRUCTIONS]);
  assert.deepEqual(spans[1]?.input, [{ role: "system", parts: [{ type: "text", content: "Be brief." }] }, { role: "user", parts: [] }]);
  assert.equal(spans[1]?.attributes?.["gen_ai.system_instructions"], undefined);
  // Another source of the input, or instructions that are not parts, or messages that are not an array: kept apart.
  assert.deepEqual(
    spans.slice(2).map((span) => [span.input, span.attributes?.["gen_ai.system_instructions"]]),
    [
      [[{ role: "user", content: "hi" }], "Be brief."],
      [[], { type: "text" }],
      ["not JSON", "Be brief."],
    ],
  );
});

test("gen_ai.system_instructions too deep to fit under the input stays an attribute", async (t) => {
  const { batches, post } = await startApp(t);
  // Parts nested MAX_JSON_DEPTH - 1 levels fit as an attribute (the attributes object is a level),
  // but not under the input array and its message.
  let deep: Parameters<typeof anyOf>[0] = "x";
  for (let level = 0; level < MAX_JSON_DEPTH - 1; level += 1) deep = [deep];
  const response = await post(
    JSON.stringify(
      genAiExport([{ "gen_ai.operation.name": str("chat"), "gen_ai.system_instructions": anyOf(deep), "gen_ai.input.messages": anyOf([]) }]),
    ),
  );
  assert.deepEqual([response.status, response.body], [200, {}]);
  assert.deepEqual(batches[0]?.[0]?.input, []);
  assert.ok(exceedsJsonDepth(batches[0]?.[0]?.attributes?.["gen_ai.system_instructions"], MAX_JSON_DEPTH - 2));
});

/** One span per [name, attributes] entry, in one scope. */
function namedExport(spans: ReadonlyArray<readonly [name: string, attributes: Record<string, Record<string, unknown>>]>) {
  const named = spansExport(spans.map(([, attributes]) => attributes));
  const scopeSpans = (named.resourceSpans[0]?.scopeSpans[0]?.spans ?? []) as Array<{ name: string }>;
  spans.forEach(([name], index) => {
    const span = scopeSpans[index];
    if (span !== undefined) span.name = name;
  });
  return named;
}

const LONG_NAME = `call tool ${"x".repeat(1010)}`;

test("a tool span whose name does not have its tool's name gets it appended; the original is kept", async (t) => {
  assert.equal(LONG_NAME.length, 1020);
  const { batches, post } = await startApp(t);
  const tool = (name: string | number) => ({
    "gen_ai.operation.name": str("execute_tool"),
    "gen_ai.tool.name": typeof name === "number" ? { intValue: String(name) } : str(name),
    "gen_ai.tool.type": str("function"),
    "gen_ai.tool.call.arguments": str('{"city": "Oslo"}'),
  });
  const cases: Array<[sent: string, attributes: Record<string, Record<string, unknown>>, stored: string, original: string | undefined]> = [
    // CrewAI 1.15.54 (telemetry/tracing/handlers.py): fixed names.
    ["call tool", tool("get_weather"), "call tool get_weather", "call tool"],
    ["tool failure", tool("get_weather"), "tool failure get_weather", "tool failure"],
    // Mastra and Pydantic AI name tool spans after the tool already.
    ["execute_tool get_weather", tool("get_weather"), "execute_tool get_weather", undefined],
    // OpenInference: a TOOL span named after the tool, with tool.name.
    ["get_weather", { "openinference.span.kind": str("TOOL"), "tool.name": str("get_weather") }, "get_weather", undefined],
    // OpenInference's smolagents instrumentation names a tool span after its class: tool.name is the fallback.
    ["SimpleTool", { "openinference.span.kind": str("TOOL"), "tool.name": str("get_weather") }, "SimpleTool get_weather", "SimpleTool"],
    // gen_ai.tool.name comes before tool.name.
    ["call tool", { ...tool("get_weather"), "tool.name": str("search") }, "call tool get_weather", "call tool"],
    // Only tool spans: an llm span with a tool name, should an exporter set one, keeps its name.
    ["call llm", { "gen_ai.operation.name": str("chat"), "gen_ai.tool.name": str("get_weather") }, "call llm", undefined],
    // No usable tool name: an empty one, or a number.
    ["call tool", tool(""), "call tool", undefined],
    ["call tool", tool(7), "call tool", undefined],
    // A tool span without any tool name.
    ["call tool", { "gen_ai.operation.name": str("execute_tool") }, "call tool", undefined],
    // A valid name the tool's name would take past the 1024 characters a span name may have: kept as sent.
    [LONG_NAME, tool("get_weather"), LONG_NAME, undefined],
  ];
  const response = await post(JSON.stringify(namedExport(cases.map(([sent, attributes]) => [sent, attributes] as const))));
  assert.equal(response.status, 200);
  const spans = batches[0] ?? [];
  assert.deepEqual(
    spans.map((span) => [span.name, span.attributes?.["reincarn8.otlp.span_name"]]),
    cases.map(([, , stored, original]) => [stored, original]),
  );
  // The rest of the mapping is as before: a tool span's input is its arguments, its tool name stays.
  assert.equal(spans[0]?.kind, "tool");
  assert.deepEqual(spans[0]?.input, { city: "Oslo" });
  assert.equal(spans[0]?.attributes?.["gen_ai.tool.name"], "get_weather");
});
