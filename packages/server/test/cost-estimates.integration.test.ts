import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { Pool } from "pg";

import { createApp } from "../src/app";
import { runMigrations } from "../src/config/migrate";
import { generateApiKey } from "../src/modules/auth/api-keys";
import { createApiKeysRepository } from "../src/modules/auth/api-keys.repo";
import { findProjectIdByApiKey } from "../src/modules/auth/api-keys.service";
import { loadPricing, type PricingEnv } from "../src/modules/pricing/pricing.config";
import { createTracingRepository } from "../src/modules/tracing/tracing.repo";
import { getDiff, getSpan, getTraceDetail, getTraceOutline, ingestSpans, listTraces } from "../src/modules/tracing/tracing.service";
import type { CostNote } from "../src/modules/tracing/types";

/**
 * Cost estimation end to end: POST /v1/spans and POST /otlp/v1/traces
 * through the service and the real repository, read back over the API.
 * Needs TEST_DATABASE_URL, like tracing.integration.test.ts.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || undefined;

interface SpanJson {
  spanId: string;
  costUsd: number | null;
  costSource: string | null;
  costNote: string | null;
  children: SpanJson[];
}

/** What an outline span carries to tell an unpriced LLM call. */
interface OutlineSpanJson {
  spanId: string;
  kind: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  replayMode: string | null;
  children: OutlineSpanJson[];
}

/**
 * The outline spans the trace's unpricedLlmSpanCount counts, by the rule
 * the web UI marks them with (isUnpricedCall in packages/web), in span ID order.
 */
function unpricedInOutline(spans: OutlineSpanJson[]): string[] {
  const found: string[] = [];
  const stack = [...spans];
  for (let span = stack.pop(); span !== undefined; span = stack.pop()) {
    if (
      span.kind === "llm" &&
      span.costUsd === null &&
      (span.inputTokens !== null || span.outputTokens !== null) &&
      (span.replayMode === null || span.replayMode === "live")
    ) {
      found.push(span.spanId);
    }
    stack.push(...span.children);
  }
  return found.sort();
}

function flattenOutline(spans: OutlineSpanJson[]): OutlineSpanJson[] {
  return spans.flatMap((span) => [span, ...flattenOutline(span.children)]);
}

interface CoverageJson {
  llmSpanCount: number;
  unpricedLlmSpanCount: number;
  unpricedCostNote: string | null;
}

interface TraceJson {
  trace: { costUsd: number | null; costSource: string | null } & CoverageJson;
  spans: SpanJson[];
}

function newTraceId(): string {
  return randomUUID().replaceAll("-", "");
}

function flatten(spans: SpanJson[]): Map<string, SpanJson> {
  const byId = new Map<string, SpanJson>();
  const stack = [...spans];
  while (stack.length > 0) {
    const span = stack.pop() as SpanJson;
    byId.set(span.spanId, span);
    stack.push(...span.children);
  }
  return byId;
}

/** A /v1/spans span; LLM fields as the SDKs send them. */
function span(traceId: string, spanId: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    traceId,
    spanId,
    parentSpanId: spanId === "a000000000000001" ? undefined : "a000000000000001",
    name: spanId,
    kind: "llm",
    status: "ok",
    startTime: "2026-03-01T10:00:00.000Z",
    endTime: "2026-03-01T10:00:01.000Z",
    ...fields,
  };
}

const MINI = { model: "gpt-4o-mini", provider: "openai", inputTokens: 166, outputTokens: 39 };
/** 166 × $0.15 + 39 × $0.60 per million tokens, gpt-4o-mini's list price. */
const MINI_COST = 0.0000483;

describe(
  "cost estimates on PostgreSQL",
  { skip: TEST_DATABASE_URL === undefined ? "TEST_DATABASE_URL is not set: skipping the PostgreSQL cost tests" : false },
  () => {
    let pool: Pool;
    let key: string;
    const closers: Array<() => Promise<void>> = [];
    let tempDir: string;

    /** An API server with the pricing `env` configures, as server.ts builds it. */
    async function startServer(env: PricingEnv) {
      const pricing = loadPricing(env);
      const tracing = {
        repository: createTracingRepository(pool),
        estimateCosts: pricing.estimateCosts,
        priceIndex: pricing.index,
      };
      const apiKeys = { repository: createApiKeysRepository(pool) };
      const notUsed = () => Promise.reject(new Error("not used"));
      const server = createApp({
        v1: {
          findProjectIdByApiKey: (candidate) => findProjectIdByApiKey(candidate, apiKeys),
          ingestSpans: (projectId, spans) => ingestSpans(projectId, spans, tracing),
          listTraces: (projectId, query) => listTraces(projectId, query, tracing),
          getTraceDetail: (projectId, traceId) => getTraceDetail(projectId, traceId, tracing),
          getTraceOutline: (projectId, traceId) => getTraceOutline(projectId, traceId, tracing),
          getSpan: (projectId, traceId, spanId) => getSpan(projectId, traceId, spanId, tracing),
          getCassette: notUsed,
          getDiff: (projectId, base, head) => getDiff(projectId, base, head, tracing),
          pricing: pricing.info,
          ingestMaxBodyBytes: 5 * 1024 * 1024,
        },
      }).listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      closers.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };

      return {
        async postSpans(spans: Array<Record<string, unknown>>): Promise<void> {
          const response = await fetch(`${baseUrl}/v1/spans`, { method: "POST", headers, body: JSON.stringify({ spans }) });
          assert.equal(response.status, 200, await response.clone().text());
        },
        async postOtlp(body: unknown): Promise<void> {
          const response = await fetch(`${baseUrl}/otlp/v1/traces`, { method: "POST", headers, body: JSON.stringify(body) });
          assert.equal(response.status, 200, await response.clone().text());
          assert.deepEqual(await response.json(), {});
        },
        async get<T>(pathname: string): Promise<T> {
          const response = await fetch(`${baseUrl}${pathname}`, { headers });
          assert.equal(response.status, 200, await response.clone().text());
          return (await response.json()) as T;
        },
      };
    }

    before(async () => {
      const url = TEST_DATABASE_URL ?? "";
      await runMigrations(url);
      pool = new Pool({ connectionString: url });
      const generated = generateApiKey();
      await createApiKeysRepository(pool).createApiKey(`costs-${randomUUID()}`, {
        keyHash: generated.keyHash,
        keyPrefix: generated.keyPrefix,
      });
      key = generated.key;
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "reincarn8-prices-"));
    });
    after(async () => {
      for (const close of closers) {
        await close();
      }
      await pool.end();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test("/v1/spans: an LLM span without a cost is estimated; a reported cost is kept as sent", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent", endTime: "2026-03-01T10:00:05.000Z" }),
        span(traceId, "a000000000000002", MINI),
        // Reported: kept even though the table has a (different) price.
        span(traceId, "a000000000000003", { ...MINI, costUsd: 0.5 }),
        // Reported as zero: a cost too.
        span(traceId, "a000000000000004", { ...MINI, costUsd: 0 }),
        // No price: Ollama, an unknown model, a missing token count.
        span(traceId, "a000000000000005", { model: "llama3.1:8b", provider: "ollama", inputTokens: 10, outputTokens: 5 }),
        span(traceId, "a000000000000006", { ...MINI, outputTokens: undefined }),
        // Not an LLM call.
        span(traceId, "a000000000000007", { ...MINI, kind: "tool" }),
      ]);

      const detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      const spans = flatten(detail.spans);
      const cost = (spanId: string) => {
        const found = spans.get(spanId);
        return [found?.costUsd, found?.costSource];
      };
      assert.deepEqual(cost("a000000000000002"), [MINI_COST, "estimated"]);
      assert.deepEqual(cost("a000000000000003"), [0.5, "reported"]);
      assert.deepEqual(cost("a000000000000004"), [0, "reported"]);
      for (const spanId of ["a000000000000001", "a000000000000005", "a000000000000006", "a000000000000007"]) {
        assert.deepEqual(cost(spanId), [null, null], spanId);
      }
      // The total counts an estimate, so it is marked as one.
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.5000483, "estimated"]);

      const one = await api.get<{ span: { costUsd: number; costSource: string } }>(
        `/v1/traces/${traceId}/spans/a000000000000002`,
      );
      assert.deepEqual([one.span.costUsd, one.span.costSource], [MINI_COST, "estimated"]);
      const { rows } = await pool.query<{ span_id: string; cost_usd: string; cost_source: string }>(
        "SELECT span_id, cost_usd, cost_source FROM spans WHERE trace_id = $1 AND cost_usd IS NOT NULL ORDER BY span_id",
        [traceId],
      );
      assert.deepEqual(
        rows.map((row) => [row.span_id, row.cost_usd, row.cost_source]),
        [
          ["a000000000000002", "0.00004830", "estimated"],
          ["a000000000000003", "0.50000000", "reported"],
          ["a000000000000004", "0.00000000", "reported"],
        ],
      );
    });

    test("a replay's served and blocked calls get no cost; its live calls do, and the diff marks the saving estimated", async () => {
      const api = await startServer({});
      const source = newTraceId();
      const replay = newTraceId();
      await api.postSpans([
        span(source, "a000000000000001", { kind: "agent", endTime: "2026-03-01T10:00:05.000Z", sequence: 0 }),
        span(source, "a000000000000002", { ...MINI, sequence: 1 }),
        span(source, "a000000000000003", { ...MINI, sequence: 2, startTime: "2026-03-01T10:00:02.000Z", endTime: "2026-03-01T10:00:03.000Z" }),
        span(source, "a000000000000004", { ...MINI, sequence: 3, startTime: "2026-03-01T10:00:04.000Z", endTime: "2026-03-01T10:00:04.500Z" }),
      ]);
      // The SDK records served steps with the recording's model and usage.
      const replayed = (spanId: string, mode: string, sourceSpanId: string, fields: Record<string, unknown> = {}) =>
        span(replay, spanId, {
          ...MINI,
          ...fields,
          attributes: { "reincarn8.replay.mode": mode, "reincarn8.replay.source_span_id": sourceSpanId },
        });
      await api.postSpans([
        span(replay, "a000000000000001", {
          kind: "agent",
          endTime: "2026-03-01T10:00:05.000Z",
          attributes: {
            "reincarn8.replay.source_trace_id": source,
            "reincarn8.replay.from_span_id": "a000000000000003",
            "reincarn8.replay.source_span_id": "a000000000000001",
          },
        }),
        replayed("a000000000000002", "cached", "a000000000000002"),
        replayed("a000000000000003", "live", "a000000000000003", {
          startTime: "2026-03-01T10:00:02.000Z",
          endTime: "2026-03-01T10:00:03.000Z",
        }),
        replayed("a000000000000004", "blocked", "a000000000000004", {
          startTime: "2026-03-01T10:00:04.000Z",
          endTime: "2026-03-01T10:00:04.500Z",
        }),
      ]);

      const detail = await api.get<TraceJson>(`/v1/traces/${replay}`);
      const spans = flatten(detail.spans);
      assert.deepEqual([spans.get("a000000000000002")?.costUsd, spans.get("a000000000000002")?.costSource], [null, null]);
      assert.deepEqual([spans.get("a000000000000003")?.costUsd, spans.get("a000000000000003")?.costSource], [MINI_COST, "estimated"]);
      assert.deepEqual([spans.get("a000000000000004")?.costUsd, spans.get("a000000000000004")?.costSource], [null, null]);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [MINI_COST, "estimated"]);

      // Saved: the served chat, at the cost estimated for it in the recording.
      const diff = await api.get<{ summary: { saved: { inputTokens: number; costUsd: number; costSource: string } } }>(
        `/v1/diff?base=${source}&head=${replay}`,
      );
      assert.deepEqual(
        [diff.summary.saved.inputTokens, diff.summary.saved.costUsd, diff.summary.saved.costSource],
        [166, MINI_COST, "estimated"],
      );
    });

    test("OTLP: a GenAI chat span is estimated from its usage and cache attributes; a served one is not", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      const attribute = (key: string, value: Record<string, unknown>) => ({ key, value });
      const chat = (spanId: string, attributes: Array<Record<string, unknown>>) => ({
        traceId,
        spanId,
        name: `chat ${spanId}`,
        kind: 3,
        startTimeUnixNano: "1772359200000000000",
        endTimeUnixNano: "1772359201000000000",
        attributes: [attribute("gen_ai.operation.name", { stringValue: "chat" }), ...attributes],
        status: {},
      });
      await api.postOtlp({
        resourceSpans: [
          {
            resource: { attributes: [attribute("service.name", { stringValue: "costs" })] },
            scopeSpans: [
              {
                scope: { name: "test" },
                spans: [
                  chat("b000000000000001", [
                    attribute("gen_ai.provider.name", { stringValue: "openai" }),
                    attribute("gen_ai.request.model", { stringValue: "gpt-4o-mini" }),
                    attribute("gen_ai.usage.input_tokens", { intValue: "120" }),
                    attribute("gen_ai.usage.output_tokens", { intValue: "30" }),
                  ]),
                  // OTLP JSON sends integers as strings; the cache parts are priced.
                  chat("b000000000000002", [
                    attribute("gen_ai.provider.name", { stringValue: "anthropic" }),
                    attribute("gen_ai.request.model", { stringValue: "claude-sonnet-4-6" }),
                    attribute("gen_ai.usage.input_tokens", { intValue: "1000" }),
                    attribute("gen_ai.usage.output_tokens", { intValue: "100" }),
                    attribute("gen_ai.usage.cache_read.input_tokens", { intValue: "600" }),
                    attribute("gen_ai.usage.cache_creation.input_tokens", { intValue: "200" }),
                  ]),
                  chat("b000000000000003", [
                    attribute("gen_ai.provider.name", { stringValue: "openai" }),
                    attribute("gen_ai.request.model", { stringValue: "gpt-4o-mini" }),
                    attribute("gen_ai.usage.input_tokens", { intValue: "120" }),
                    attribute("gen_ai.usage.output_tokens", { intValue: "30" }),
                    attribute("reincarn8.replay.mode", { stringValue: "cached" }),
                  ]),
                ],
              },
            ],
          },
        ],
      });

      const spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      // 120 × $0.15 + 30 × $0.60.
      assert.deepEqual([spans.get("b000000000000001")?.costUsd, spans.get("b000000000000001")?.costSource], [0.000036, "estimated"]);
      // 200 × $3 + 600 × $0.30 + 200 × $6 (1-hour write) + 100 × $15.
      assert.deepEqual([spans.get("b000000000000002")?.costUsd, spans.get("b000000000000002")?.costSource], [0.00348, "estimated"]);
      assert.deepEqual([spans.get("b000000000000003")?.costUsd, spans.get("b000000000000003")?.costSource], [null, null]);
    });

    /**
     * One case per rule, sent over both paths. Prices: claude-sonnet-4-5 $3 in,
     * $15 out, $0.30 cache read, $3.75 5-minute and $6 1-hour write;
     * gpt-6.1-sol $2, $10, $0.10, $2.50 30-minute and $5 12-hour write;
     * gpt-6.3-astra on Fast $16 and $80; gpt-5.4-mini on Flex $0.375 and $2.25;
     * claude-opus-5-5 in fast mode $8 and $40.
     */
    const SONNET = { model: "claude-sonnet-4-5", provider: "anthropic", inputTokens: 1000, outputTokens: 100 };
    const CASES: Array<{
      name: string;
      fields: Record<string, unknown>;
      attributes: Record<string, string | number>;
      cost: number | null;
      /** Why there is no estimate, when cost is null. */
      note?: CostNote;
    }> = [
      // (600 × $3 + 400 × $6 + 100 × $15) / 1e6: every write at the longest-lived price.
      { name: "cache writes", fields: SONNET, attributes: { "gen_ai.usage.cache_creation.input_tokens": 400 }, cost: 0.0057 },
      // 600 × $3 + 300 × $3.75 + 100 × $6 + 100 × $15.
      {
        name: "a 5m/1h split",
        fields: SONNET,
        attributes: {
          "gen_ai.usage.cache_creation.input_tokens": 400,
          "anthropic.usage.cache_creation.ephemeral_5m_input_tokens": 300,
          "anthropic.usage.cache_creation.ephemeral_1h_input_tokens": 100,
        },
        cost: 0.005025,
      },
      // 5000 × $2 + 2000 × $0.10 + 3000 × $2.50 + 100 × $10.
      {
        name: "a 30m/12h split on the default tier",
        fields: { model: "gpt-6.1-sol", provider: "openai", inputTokens: 10_000, outputTokens: 100 },
        attributes: {
          "gen_ai.usage.cache_read.input_tokens": 2000,
          "gen_ai.usage.cache_creation.input_tokens": 3000,
          "openai.usage.cache_creation.ttl_30m_input_tokens": 3000,
          "openai.usage.cache_creation.ttl_12h_input_tokens": 0,
          "reincarn8.llm.service_tier": "default",
        },
        cost: 0.0187,
      },
      // 1000 × $16 + 100 × $80.
      {
        name: "priority, priced",
        fields: { model: "gpt-6.3-astra", provider: "openai", inputTokens: 1000, outputTokens: 100 },
        attributes: { "reincarn8.llm.service_tier": "priority" },
        cost: 0.024,
      },
      {
        name: "priority, no price",
        fields: { model: "claude-opus-5-5", provider: "anthropic", inputTokens: 1000, outputTokens: 100 },
        attributes: { "reincarn8.llm.service_tier": "priority" },
        cost: null,
        note: "tier_unpriced",
      },
      // 1000 × $8 + 100 × $40.
      {
        name: "fast",
        fields: { model: "claude-opus-5-5", provider: "anthropic", inputTokens: 1000, outputTokens: 100 },
        attributes: { "reincarn8.llm.service_tier": "standard", "reincarn8.llm.speed": "fast" },
        cost: 0.012,
      },
      // 1000 × $0.375 + 100 × $2.25.
      {
        name: "flex",
        fields: { model: "gpt-5.4-mini", provider: "openai", inputTokens: 1000, outputTokens: 100 },
        attributes: { "reincarn8.llm.service_tier": "flex" },
        cost: 0.0006,
      },
      {
        name: "an unknown tier",
        fields: { model: "gpt-6.3-astra", provider: "openai", inputTokens: 1000, outputTokens: 100 },
        attributes: { "reincarn8.llm.service_tier": "turbo" },
        cost: null,
        note: "tier_unpriced",
      },
      // A model before GPT-5.6 has no cache-write charge: a write pays the input price.
      // 500 × $2.50 + 200 × $0.25 + 300 × $2.50 + 100 × $15.
      {
        name: "writes before GPT-5.6",
        fields: { model: "gpt-5.4", provider: "openai", inputTokens: 1000, outputTokens: 100 },
        attributes: { "gen_ai.usage.cache_read.input_tokens": 200, "gen_ai.usage.cache_creation.input_tokens": 300 },
        cost: 0.00355,
      },
      // On Fast: 500 × $5 + 200 × $0.50 + 300 × $5 + 100 × $30.
      {
        name: "writes before GPT-5.6, on priority",
        fields: { model: "gpt-5.4", provider: "openai", inputTokens: 1000, outputTokens: 100 },
        attributes: {
          "gen_ai.usage.cache_read.input_tokens": 200,
          "gen_ai.usage.cache_creation.input_tokens": 300,
          "reincarn8.llm.service_tier": "priority",
        },
        cost: 0.0071,
      },
      // Why the others have no estimate, in the order the estimator checks.
      { name: "no model", fields: { provider: "openai", inputTokens: 1000, outputTokens: 100 }, attributes: {}, cost: null, note: "no_model" },
      {
        name: "one token count",
        fields: { model: "gpt-5.4", provider: "openai", inputTokens: 1000 },
        attributes: {},
        cost: null,
        note: "no_token_count",
      },
      {
        name: "a cache count that is not a number",
        fields: SONNET,
        attributes: { "gen_ai.usage.cache_read.input_tokens": "10" },
        cost: null,
        note: "cache_count_invalid",
      },
      {
        name: "cache parts over the input",
        fields: SONNET,
        attributes: { "gen_ai.usage.cache_read.input_tokens": 900, "gen_ai.usage.cache_creation.input_tokens": 400 },
        cost: null,
        note: "cache_exceeds_input",
      },
      { name: "an unknown model", fields: { ...SONNET, model: "claude-sonnet-9" }, attributes: {}, cost: null, note: "unknown_model" },
      {
        name: "a tier that is not text",
        fields: SONNET,
        attributes: { "reincarn8.llm.service_tier": 1 },
        cost: null,
        note: "tier_invalid",
      },
      {
        name: "a long context with no price",
        fields: { ...SONNET, inputTokens: 200_001 },
        attributes: {},
        cost: null,
        note: "long_context_unpriced",
      },
      {
        name: "cache reads with no price",
        fields: { model: "gpt-5.5-pro", provider: "openai", inputTokens: 1000, outputTokens: 100 },
        attributes: { "gen_ai.usage.cache_read.input_tokens": 10 },
        cost: null,
        note: "cache_read_unpriced",
      },
      {
        name: "cache writes with no price",
        fields: { model: "gpt-5.5-cyber-preview", provider: "openai", inputTokens: 1000, outputTokens: 100 },
        attributes: { "gen_ai.usage.cache_creation.input_tokens": 10 },
        cost: null,
        note: "cache_write_unpriced",
      },
    ];

    /** [cost, source, note] as the API should give them for a case. */
    const expected = ({ cost, note }: (typeof CASES)[number]) =>
      cost === null ? [null, null, note ?? null] : [cost, "estimated", null];
    const actual = (found: SpanJson | undefined) => [found?.costUsd, found?.costSource, found?.costNote];

    test("/v1/spans: cache writes by lifetime, service tiers and speed; other names are not read", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      const ids = CASES.map((_, index) => `a0000000000001${String(index).padStart(2, "0")}`);
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent", endTime: "2026-03-01T10:00:05.000Z" }),
        ...CASES.map(({ fields, attributes }, index) => span(traceId, ids[index] as string, { ...fields, attributes })),
        // /v1/spans reads our names only: Anthropic's own name for the writes is not one.
        span(traceId, "a000000000000201", { ...SONNET, attributes: { "gen_ai.usage.cache_write.input_tokens": 400 } }),
      ]);
      const spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      CASES.forEach((item, index) => {
        assert.deepEqual(actual(spans.get(ids[index] as string)), expected(item), item.name);
      });
      // 1000 × $3 + 100 × $15.
      assert.equal(spans.get("a000000000000201")?.costUsd, 0.0045);

      // The outline and the one-span read carry the note too.
      const outline = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}?payloads=false`)).spans);
      CASES.forEach((item, index) => {
        assert.deepEqual(actual(outline.get(ids[index] as string)), expected(item), `${item.name}, outline`);
      });
      const unknown = CASES.findIndex(({ note }) => note === "unknown_model");
      const one = await api.get<{ span: SpanJson }>(`/v1/traces/${traceId}/spans/${ids[unknown] as string}`);
      assert.deepEqual([one.span.costUsd, one.span.costSource, one.span.costNote], [null, null, "unknown_model"]);
    });

    test("OTLP: the same rules, plus other names for the cache writes and the served tier", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      const value = (item: string | number) => (typeof item === "number" ? { intValue: String(item) } : { stringValue: item });
      const chat = (spanId: string, fields: Record<string, unknown>, attributes: Record<string, string | number>) => ({
        traceId,
        spanId,
        name: `chat ${spanId}`,
        kind: 3,
        startTimeUnixNano: "1772359200000000000",
        endTimeUnixNano: "1772359201000000000",
        attributes: Object.entries({
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": fields.provider,
          "gen_ai.request.model": fields.model,
          "gen_ai.usage.input_tokens": fields.inputTokens,
          "gen_ai.usage.output_tokens": fields.outputTokens,
          ...attributes,
        })
          // A field the case leaves out is not sent.
          .filter((entry): entry is [string, string | number] => typeof entry[1] === "string" || typeof entry[1] === "number")
          .map(([key, item]) => ({ key, value: value(item) })),
        status: {},
      });
      const ids = CASES.map((_, index) => `b0000000000001${String(index).padStart(2, "0")}`);
      await api.postOtlp({
        resourceSpans: [
          {
            resource: { attributes: [] },
            scopeSpans: [
              {
                scope: { name: "test" },
                spans: [
                  ...CASES.map(({ fields, attributes }, index) => chat(ids[index] as string, fields, attributes)),
                  // The repro: Anthropic's own spans name the writes cache_write.
                  chat("b000000000000201", SONNET, { "gen_ai.usage.cache_write.input_tokens": 400 }),
                  // The registry's served-tier attribute.
                  chat("b000000000000202", { ...SONNET, model: "gpt-6.3-astra", provider: "openai" }, {
                    "openai.response.service_tier": "priority",
                  }),
                ],
              },
              {
                // input_tokens without the cache parts: 100 × $3 + 600 × $0.30 + 300 × $6 + 100 × $15.
                scope: { name: "@traceloop/instrumentation-anthropic", version: "0.27.0" },
                spans: [
                  chat("b000000000000203", { ...SONNET, inputTokens: 100 }, {
                    "gen_ai.usage.cache_read.input_tokens": 600,
                    "gen_ai.usage.cache_creation.input_tokens": 300,
                  }),
                ],
              },
            ],
          },
        ],
      });
      const spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      CASES.forEach((item, index) => {
        assert.deepEqual(actual(spans.get(ids[index] as string)), expected(item), item.name);
      });
      assert.deepEqual([spans.get("b000000000000201")?.costUsd, spans.get("b000000000000201")?.costSource], [0.0057, "estimated"]);
      assert.equal(spans.get("b000000000000202")?.costUsd, 0.024);
      assert.equal(spans.get("b000000000000203")?.costUsd, 0.00378);
      const detail = await api.get<{ span: { inputTokens: number; attributes: Record<string, unknown> } }>(
        `/v1/traces/${traceId}/spans/b000000000000203`,
      );
      assert.equal(detail.span.inputTokens, 1000);
      assert.equal(detail.span.attributes["gen_ai.usage.input_tokens"], 100);
    });

    test("REINCARN8_ESTIMATE_COSTS=false: nothing is estimated, on either path; reported costs still are stored", async () => {
      const api = await startServer({ REINCARN8_ESTIMATE_COSTS: "false" });
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { ...MINI, kind: "agent" }),
        span(traceId, "a000000000000002", MINI),
        span(traceId, "a000000000000003", { ...MINI, costUsd: 0.25 }),
        span(traceId, "a000000000000004", { ...MINI, model: "gpt-9" }),
      ]);
      const detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      const spans = flatten(detail.spans);
      assert.deepEqual([spans.get("a000000000000002")?.costUsd, spans.get("a000000000000002")?.costSource], [null, null]);
      // No estimate was tried, so there is nothing to explain.
      assert.deepEqual(actual(spans.get("a000000000000004")), [null, null, null]);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.25, "reported"]);

      const otlpTrace = newTraceId();
      await api.postOtlp({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: otlpTrace,
                    spanId: "b000000000000001",
                    name: "chat gpt-4o-mini",
                    startTimeUnixNano: "1772359200000000000",
                    endTimeUnixNano: "1772359201000000000",
                    attributes: [
                      { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                      { key: "gen_ai.provider.name", value: { stringValue: "openai" } },
                      { key: "gen_ai.request.model", value: { stringValue: "gpt-4o-mini" } },
                      { key: "gen_ai.usage.input_tokens", value: { intValue: "120" } },
                      { key: "gen_ai.usage.output_tokens", value: { intValue: "30" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
      const otlp = await api.get<TraceJson>(`/v1/traces/${otlpTrace}`);
      assert.deepEqual([otlp.trace.costUsd, otlp.trace.costSource], [null, null]);

      assert.deepEqual(await api.get("/v1/pricing"), {
        estimating: false,
        tableDate: loadPricing({}).info.tableDate,
        overridesTableDate: null,
      });
    });

    test("REINCARN8_PRICES_FILE: its prices win over the list prices, and it can price other providers", async () => {
      const file = path.join(tempDir, "prices.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          tableDate: "2027-01-05",
          models: [
            { provider: "openai", model: "gpt-4o-mini", input: 1, output: 2 },
            { provider: "ollama", model: "llama3.1:8b", input: 0, output: 0 },
            { provider: "acme", model: "big", input: 100_000, output: 0 },
          ],
        }),
      );
      const api = await startServer({ REINCARN8_PRICES_FILE: file });
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent" }),
        span(traceId, "a000000000000002", { ...MINI, model: "gpt-4o-mini-2024-07-18" }),
        span(traceId, "a000000000000003", { model: "llama3.1:8b", provider: "ollama", inputTokens: 10, outputTokens: 5 }),
        span(traceId, "a000000000000004", { ...MINI, model: "gpt-4o" }),
        // 10,000,000 × $100,000 per million: $1,000,000, more than a cost holds.
        span(traceId, "a000000000000005", { model: "big", provider: "acme", inputTokens: 10_000_000, outputTokens: 0 }),
      ]);
      const spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      // 166 × $1 + 39 × $2, per million.
      assert.deepEqual([spans.get("a000000000000002")?.costUsd, spans.get("a000000000000002")?.costSource], [0.000244, "estimated"]);
      assert.deepEqual([spans.get("a000000000000003")?.costUsd, spans.get("a000000000000003")?.costSource], [0, "estimated"]);
      // Not in the file: the list price. 166 × $2.50 + 39 × $10.
      assert.equal(spans.get("a000000000000004")?.costUsd, 0.000805);
      assert.deepEqual(actual(spans.get("a000000000000005")), [null, null, "too_large"]);

      assert.deepEqual(await api.get("/v1/pricing"), {
        estimating: true,
        tableDate: loadPricing({}).info.tableDate,
        overridesTableDate: "2027-01-05",
      });

      type Explained = { span: { costUsd: number | null; costBreakdown?: { costUsd: number } | null; costBreakdownNote?: string } };
      const explained = await api.get<Explained>(`/v1/traces/${traceId}/spans/a000000000000002`);
      assert.deepEqual([explained.span.costBreakdown?.costUsd, explained.span.costBreakdownNote], [0.000244, undefined]);

      // Restarted with other prices for gpt-4o-mini: the stored estimate stays, but they no longer explain it.
      const changed = path.join(tempDir, "prices-changed.json");
      fs.writeFileSync(
        changed,
        JSON.stringify({ tableDate: "2027-02-01", models: [{ provider: "openai", model: "gpt-4o-mini", input: 1.5, output: 2 }] }),
      );
      const restarted = await startServer({ REINCARN8_PRICES_FILE: changed });
      const after = await restarted.get<Explained>(`/v1/traces/${traceId}/spans/a000000000000002`);
      assert.deepEqual(
        [after.span.costUsd, after.span.costBreakdown, after.span.costBreakdownNote],
        [0.000244, null, "prices_changed"],
      );
      // An estimate from the list prices the new file leaves alone is still explained.
      const listed = await restarted.get<Explained>(`/v1/traces/${traceId}/spans/a000000000000004`);
      assert.equal(listed.span.costBreakdown?.costUsd, 0.000805);
    });

    test("a trace counts its LLM calls and the ones its total leaves out, in the list, the detail and the outline", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      const root = `coverage-${traceId}`;
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent", name: root, endTime: "2026-03-01T10:00:05.000Z" }),
        // Priced: estimated, and reported.
        span(traceId, "a000000000000002", MINI),
        span(traceId, "a000000000000003", { ...MINI, model: "gpt-9", costUsd: 0.25 }),
        // Unpriced, with their notes: two unknown models, one tier with no price.
        span(traceId, "a000000000000004", { ...MINI, model: "gpt-9" }),
        span(traceId, "a000000000000005", { ...MINI, model: "claude-sonnet-9", provider: "anthropic" }),
        span(traceId, "a000000000000006", {
          model: "claude-opus-5-5",
          provider: "anthropic",
          inputTokens: 1000,
          outputTokens: 100,
          attributes: { "reincarn8.llm.service_tier": "priority" },
        }),
        // LLM spans the total does not leave anything out for: no token counts, a served replay step.
        span(traceId, "a000000000000007", { model: "gpt-9", provider: "openai" }),
        span(traceId, "a000000000000008", { ...MINI, model: "gpt-9", attributes: { "reincarn8.replay.mode": "cached" } }),
        // Stored before cost notes: no note, still unpriced.
        span(traceId, "a000000000000009", { ...MINI, model: "gpt-10" }),
        span(traceId, "a00000000000000a", { kind: "tool" }),
      ]);
      await pool.query("UPDATE spans SET cost_note = NULL WHERE trace_id = $1 AND span_id = 'a000000000000009'", [traceId]);

      const expected = { llmSpanCount: 8, unpricedLlmSpanCount: 4, unpricedCostNote: "unknown_model" };
      const coverage = ({ llmSpanCount, unpricedLlmSpanCount, unpricedCostNote }: CoverageJson) => ({
        llmSpanCount,
        unpricedLlmSpanCount,
        unpricedCostNote,
      });
      assert.deepEqual(coverage((await api.get<TraceJson>(`/v1/traces/${traceId}`)).trace), expected);
      const outline = await api.get<{ trace: CoverageJson; spans: OutlineSpanJson[] }>(`/v1/traces/${traceId}?payloads=false`);
      assert.deepEqual(coverage(outline.trace), expected);
      // The outline has what it takes to find the same spans, the one stored before cost notes included.
      assert.deepEqual(unpricedInOutline(outline.spans), [
        "a000000000000004",
        "a000000000000005",
        "a000000000000006",
        "a000000000000009",
      ]);
      const page = await api.get<{ traces: Array<CoverageJson & { traceId: string }> }>(
        `/v1/traces?q=${encodeURIComponent(root)}`,
      );
      assert.deepEqual(page.traces.map((trace) => [trace.traceId, coverage(trace)]), [[traceId, expected]]);

      // A tie goes to the code that sorts first.
      const tie = newTraceId();
      await api.postSpans([
        span(tie, "a000000000000001", { kind: "agent" }),
        span(tie, "a000000000000002", { ...MINI, model: "gpt-9" }),
        span(tie, "a000000000000003", {
          model: "claude-opus-5-5",
          provider: "anthropic",
          inputTokens: 1000,
          outputTokens: 100,
          attributes: { "reincarn8.llm.service_tier": "priority" },
        }),
      ]);
      assert.deepEqual(coverage((await api.get<TraceJson>(`/v1/traces/${tie}`)).trace), {
        llmSpanCount: 2,
        unpricedLlmSpanCount: 2,
        unpricedCostNote: "tier_unpriced",
      });

      // A diff's two summaries carry the same counts.
      const diff = await api.get<{ base: CoverageJson; head: CoverageJson }>(`/v1/diff?base=${traceId}&head=${tie}`);
      assert.deepEqual([coverage(diff.base), coverage(diff.head)], [
        expected,
        { llmSpanCount: 2, unpricedLlmSpanCount: 2, unpricedCostNote: "tier_unpriced" },
      ]);

      // A replay mode that is there but not a string is still a replay step, as the
      // estimator reads it: not counted, and the outline sends its JSON text.
      const odd = newTraceId();
      await api.postSpans([
        span(odd, "a000000000000001", { kind: "agent" }),
        span(odd, "a000000000000002", { ...MINI, model: "gpt-9", attributes: { "reincarn8.replay.mode": null } }),
        span(odd, "a000000000000003", { ...MINI, model: "gpt-9", attributes: { "reincarn8.replay.mode": 5 } }),
      ]);
      const oddOutline = await api.get<{ trace: CoverageJson; spans: OutlineSpanJson[] }>(
        `/v1/traces/${odd}?payloads=false`,
      );
      assert.deepEqual(coverage(oddOutline.trace), { llmSpanCount: 2, unpricedLlmSpanCount: 0, unpricedCostNote: null });
      const oddSpans = [...flattenOutline(oddOutline.spans)].map((item) => [item.spanId, item.replayMode]);
      assert.deepEqual(oddSpans.sort(), [
        ["a000000000000001", null],
        ["a000000000000002", "null"],
        ["a000000000000003", "5"],
      ]);
      assert.deepEqual(unpricedInOutline(oddOutline.spans), []);

      // No LLM spans at all.
      const tools = newTraceId();
      await api.postSpans([span(tools, "a000000000000001", { kind: "tool" })]);
      assert.deepEqual(coverage((await api.get<TraceJson>(`/v1/traces/${tools}`)).trace), {
        llmSpanCount: 0,
        unpricedLlmSpanCount: 0,
        unpricedCostNote: null,
      });
    });

    test("an LLM span whose usage is a total over the calls below it is not an unpriced call", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      const root = `coverage-totals-${traceId}`;
      const under = (parentSpanId: string) => ({ parentSpanId });
      // An unknown model, so each aggregate gets the note unknown_model and no cost.
      const aggregate = { model: "gpt-9", provider: "openai", inputTokens: 332, outputTokens: 78 };
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent", name: root, endTime: "2026-03-01T10:00:05.000Z" }),
        // Tokens summed over two priced calls (AI SDK 7's invoke_agent, as an llm span).
        span(traceId, "a000000000000002", aggregate),
        span(traceId, "a000000000000003", { ...MINI, ...under("a000000000000002") }),
        span(traceId, "a000000000000004", { ...MINI, ...under("a000000000000002") }),
        // The call two levels down, under a step with no usage of its own.
        span(traceId, "a000000000000005", aggregate),
        span(traceId, "a000000000000006", { kind: "agent", ...under("a000000000000005") }),
        span(traceId, "a000000000000007", { ...MINI, ...under("a000000000000006") }),
        // Below it, only a reported cost.
        span(traceId, "a000000000000008", aggregate),
        span(traceId, "a000000000000009", { kind: "tool", costUsd: 0.01, ...under("a000000000000008") }),
        // Children with no usage do not make a total: still unpriced.
        span(traceId, "a00000000000000a", { ...MINI, model: "gpt-9" }),
        span(traceId, "a00000000000000b", { kind: "tool", ...under("a00000000000000a") }),
        // The one other unpriced call, with a note of its own.
        span(traceId, "a00000000000000c", {
          model: "claude-opus-5-5",
          provider: "anthropic",
          inputTokens: 1000,
          outputTokens: 100,
          attributes: { "reincarn8.llm.service_tier": "priority" },
        }),
      ]);

      // Four of the eight LLM spans have no cost and a note of unknown_model,
      // but three of them are totals: what is left is one unknown_model call
      // and one tier_unpriced call, a tie that goes to the code sorting first.
      const expected = { llmSpanCount: 8, unpricedLlmSpanCount: 2, unpricedCostNote: "tier_unpriced" };
      const coverage = ({ llmSpanCount, unpricedLlmSpanCount, unpricedCostNote }: CoverageJson) => ({
        llmSpanCount,
        unpricedLlmSpanCount,
        unpricedCostNote,
      });
      const detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      assert.deepEqual(coverage(detail.trace), expected);
      assert.deepEqual(coverage((await api.get<TraceJson>(`/v1/traces/${traceId}?payloads=false`)).trace), expected);
      const page = await api.get<{ traces: Array<CoverageJson & { traceId: string }> }>(
        `/v1/traces?q=${encodeURIComponent(root)}`,
      );
      assert.deepEqual(page.traces.map((trace) => [trace.traceId, coverage(trace)]), [[traceId, expected]]);
      // Of those left uncounted, the detail marks the two token totals; the
      // third reports tokens the totals count, but its cost is the one below it.
      const totals = [...flatten(detail.spans).values()]
        .filter((item) => (item as SpanJson & { tokensIncludeChildren?: boolean }).tokensIncludeChildren === true)
        .map((item) => item.spanId)
        .sort();
      assert.deepEqual(totals, ["a000000000000002", "a000000000000005"]);
    });

    test("with estimation off, LLM calls without a cost still count as unpriced, with no note", async () => {
      const api = await startServer({ REINCARN8_ESTIMATE_COSTS: "false" });
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { kind: "agent" }),
        span(traceId, "a000000000000002", MINI),
        span(traceId, "a000000000000003", { ...MINI, costUsd: 0.25 }),
      ]);
      const { trace } = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      assert.deepEqual([trace.llmSpanCount, trace.unpricedLlmSpanCount, trace.unpricedCostNote], [2, 1, null]);
      const outline = await api.get<{ spans: OutlineSpanJson[] }>(`/v1/traces/${traceId}?payloads=false`);
      assert.deepEqual(unpricedInOutline(outline.spans), ["a000000000000002"]);
    });

    test("rows stored before migration 007 have no source; a cost among them reads as reported", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      await api.postSpans([span(traceId, "a000000000000001", { ...MINI, kind: "agent", costUsd: 0.125 })]);
      await pool.query("UPDATE spans SET cost_source = NULL WHERE trace_id = $1", [traceId]);
      await pool.query("UPDATE traces SET cost_source = NULL WHERE trace_id = $1", [traceId]);

      let detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.125, "reported"]);
      assert.equal(flatten(detail.spans).get("a000000000000001")?.costSource, "reported");

      // A span arriving later recomputes the summary: still reported.
      await api.postSpans([span(traceId, "a000000000000002", { kind: "tool" })]);
      detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.125, "reported"]);

      // And the schema keeps a source from standing without a cost.
      await assert.rejects(
        pool.query("UPDATE spans SET cost_source = 'estimated', cost_usd = NULL WHERE trace_id = $1", [traceId]),
        /spans_cost_source_cost_chk/,
      );
      await assert.rejects(
        pool.query("UPDATE spans SET cost_source = 'guessed' WHERE trace_id = $1", [traceId]),
        /spans_cost_source_chk/,
      );
    });

    test("a cost note never stands next to a cost; one this server does not know reads as none", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      await api.postSpans([
        span(traceId, "a000000000000001", { ...MINI, kind: "agent", costUsd: 0.125 }),
        // A costNote in the request is not read.
        span(traceId, "a000000000000002", { ...MINI, costNote: "unknown_model" }),
        span(traceId, "a000000000000003", { ...MINI, model: "gpt-9", costNote: "too_large" }),
      ]);
      let spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      assert.deepEqual(actual(spans.get("a000000000000002")), [MINI_COST, "estimated", null]);
      assert.deepEqual(actual(spans.get("a000000000000003")), [null, null, "unknown_model"]);

      await assert.rejects(
        pool.query("UPDATE spans SET cost_note = 'unknown_model' WHERE trace_id = $1 AND span_id = 'a000000000000001'", [traceId]),
        /spans_cost_note_cost_chk/,
      );
      await assert.rejects(
        pool.query("UPDATE spans SET cost_note = 'No price!' WHERE trace_id = $1 AND span_id = 'a000000000000003'", [traceId]),
        /spans_cost_note_chk/,
      );
      // A reason a newer server stored, read by this one.
      await pool.query("UPDATE spans SET cost_note = 'a_newer_reason' WHERE trace_id = $1 AND span_id = 'a000000000000003'", [traceId]);
      spans = flatten((await api.get<TraceJson>(`/v1/traces/${traceId}`)).spans);
      assert.equal(spans.get("a000000000000003")?.costNote, null);
    });

    test("OTLP: Gemini on the Gemini API and on Vertex AI, by OpenTelemetry's gcp.* provider names", async () => {
      const api = await startServer({});
      const traceId = newTraceId();
      const root = `gemini-costs-${randomUUID()}`;
      const value = (item: string | number) => (typeof item === "number" ? { intValue: String(item) } : { stringValue: item });
      const otlpSpan = (spanId: string, name: string, attributes: Record<string, string | number>) => ({
        traceId,
        spanId,
        ...(spanId === "c000000000000001" ? {} : { parentSpanId: "c000000000000001" }),
        name,
        kind: spanId === "c000000000000001" ? 1 : 3,
        startTimeUnixNano: "1772359200000000000",
        endTimeUnixNano: "1772359201000000000",
        attributes: Object.entries(attributes).map(([key, item]) => ({ key, value: value(item) })),
        status: {},
      });
      // As google-genai's instrumentation names a model call: operation generate_content, the request model, and
      // input tokens that include the cache reads.
      const generate = (spanId: string, provider: string, model: string, input: number, read: number, output: number) =>
        otlpSpan(spanId, `generate_content ${model}`, {
          "gen_ai.operation.name": "generate_content",
          "gen_ai.provider.name": provider,
          "gen_ai.request.model": model,
          "gen_ai.usage.input_tokens": input,
          "gen_ai.usage.cache_read.input_tokens": read,
          "gen_ai.usage.output_tokens": output,
        });
      await api.postOtlp({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  otlpSpan("c000000000000001", root, { "gen_ai.operation.name": "invoke_agent" }),
                  // Over 200,000 prompt tokens: every token at the long-context prices. 200,000 × $4 + 50,000 read
                  // × $0.40 + 2,000 × $18.
                  generate("c000000000000002", "gcp.gemini", "gemini-3.1-pro-preview", 250_000, 50_000, 2_000),
                  // 6,000 × $0.30 + 4,000 read × $0.03 + 500 × $2.50.
                  generate("c000000000000003", "gcp.vertex_ai", "gemini-2.5-flash", 10_000, 4_000, 500),
                  // gcp.gen_ai does not say which API: no price.
                  generate("c000000000000004", "gcp.gen_ai", "gemini-2.5-flash", 10_000, 0, 500),
                ],
              },
            ],
          },
        ],
      });

      const detail = await api.get<TraceJson>(`/v1/traces/${traceId}`);
      const spans = flatten(detail.spans);
      assert.deepEqual(actual(spans.get("c000000000000002")), [0.856, "estimated", null]);
      assert.deepEqual(actual(spans.get("c000000000000003")), [0.00317, "estimated", null]);
      assert.deepEqual(actual(spans.get("c000000000000004")), [null, null, "unknown_model"]);
      assert.deepEqual([detail.trace.costUsd, detail.trace.costSource], [0.85917, "estimated"]);

      const one = await api.get<{ span: SpanJson & { costBreakdown?: unknown } }>(
        `/v1/traces/${traceId}/spans/c000000000000002`,
      );
      assert.deepEqual([one.span.costUsd, one.span.costSource, one.span.costNote], [0.856, "estimated", null]);
      // How it was made: the cost_usd read back from NUMERIC is the one the prices give.
      assert.deepEqual(one.span.costBreakdown, {
        costUsd: 0.856,
        provider: "gemini",
        model: "gemini-3.1-pro-preview",
        tier: null,
        longContextFromInputTokens: 200_001,
        source: "https://ai.google.dev/gemini-api/docs/pricing",
        verifiedOn: "2026-12-23",
        lines: [
          { part: "input", lifetime: null, tokens: 200_000, usdPerMillion: 4, usd: 0.8 },
          { part: "cache_read", lifetime: null, tokens: 50_000, usdPerMillion: 0.4, usd: 0.02 },
          { part: "output", lifetime: null, tokens: 2_000, usdPerMillion: 18, usd: 0.036 },
        ],
      });
      const vertex = await api.get<{ span: { costBreakdown?: { costUsd: number; provider: string } } }>(
        `/v1/traces/${traceId}/spans/c000000000000003`,
      );
      assert.deepEqual([vertex.span.costBreakdown?.costUsd, vertex.span.costBreakdown?.provider], [0.00317, "vertex_ai"]);
      const unpriced = await api.get<{ span: Record<string, unknown> }>(`/v1/traces/${traceId}/spans/c000000000000004`);
      assert.equal("costBreakdown" in unpriced.span, false);
      const page = await api.get<{ traces: Array<{ traceId: string; costUsd: number | null; costSource: string | null }> }>(
        `/v1/traces?q=${encodeURIComponent(root)}`,
      );
      assert.deepEqual(
        page.traces.map((trace) => [trace.traceId, trace.costUsd, trace.costSource]),
        [[traceId, 0.85917, "estimated"]],
      );
    });
  },
);
