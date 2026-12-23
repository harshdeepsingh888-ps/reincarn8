import assert from "node:assert/strict";
import { test } from "node:test";

import { CACHE_READ_ATTRIBUTE } from "../src/modules/pricing/estimate";
import { loadPricing, type Pricing } from "../src/modules/pricing/pricing.config";
import { getSpan, getTraceDetail, ingestSpans, listTraces } from "../src/modules/tracing/tracing.service";
import { NO_TRACE_FILTER, type IngestSpan } from "../src/modules/tracing/types";
import type { JsonObject } from "../src/shared/json";
import { createInMemoryTracingRepository } from "./helpers/in-memory-tracing-repository";

/**
 * The span endpoint's costBreakdown: how a stored estimate was made, only
 * when the server's prices still give it. The database round trip is in
 * cost-estimates.integration.test.ts.
 */

const PROJECT = "project-cost-breakdown";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

function span(spanId: string, overrides: Partial<IngestSpan>, attributes: JsonObject = {}): IngestSpan {
  return {
    traceId: TRACE,
    spanId,
    parentSpanId: null,
    name: spanId,
    kind: "llm",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:01.000Z",
    sequence: null,
    error: null,
    model: "gpt-4o",
    provider: "openai",
    inputTokens: 166,
    outputTokens: 39,
    costUsd: null,
    costSource: null,
    costNote: null,
    attributes,
    ...overrides,
  };
}

/** A prices file with gpt-4o at `input`/`output`, loaded as the server loads one at startup. */
function pricesFile(input: number, output: number): Pricing {
  const file = JSON.stringify({ tableDate: "2027-01-05", models: [{ provider: "openai", model: "gpt-4o", input, output }] });
  return loadPricing({ REINCARN8_PRICES_FILE: "prices.json" }, () => file);
}

const SPANS = [
  span("00f067aa0ba90001", { provider: "gcp.gemini", model: "gemini-3.1-pro-preview", inputTokens: 250_000, outputTokens: 2_000 }, {
    [CACHE_READ_ATTRIBUTE]: 50_000,
  }),
  span("00f067aa0ba90002", {}),
  span("00f067aa0ba90003", { costUsd: 0.25, costSource: "reported" }),
  span("00f067aa0ba90004", { model: "gpt-9" }),
  span("00f067aa0ba90005", { kind: "tool" }),
];

test("the span endpoint explains an estimate from the prices that made it, and nothing else", async () => {
  const pricing = pricesFile(2, 8);
  const deps = { repository: createInMemoryTracingRepository(), estimateCosts: pricing.estimateCosts, priceIndex: pricing.index };
  await ingestSpans(PROJECT, SPANS, deps);

  const gemini = await getSpan(PROJECT, TRACE, "00f067aa0ba90001", deps);
  assert.equal(gemini?.costUsd, 0.856);
  assert.deepEqual(gemini?.costBreakdown, {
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
  assert.equal(gemini !== null && "costBreakdownNote" in gemini, false);

  // The prices file's own entry: no source or date to name.
  const own = await getSpan(PROJECT, TRACE, "00f067aa0ba90002", deps);
  assert.deepEqual([own?.costUsd, own?.costBreakdown?.source, own?.costBreakdown?.verifiedOn], [0.000644, null, null]);

  // A reported cost, no estimate, not an LLM call: no breakdown at all.
  for (const spanId of ["00f067aa0ba90003", "00f067aa0ba90004", "00f067aa0ba90005"]) {
    const found = await getSpan(PROJECT, TRACE, spanId, deps);
    assert.ok(found !== null, spanId);
    assert.equal("costBreakdown" in found, false, spanId);
    assert.equal("costBreakdownNote" in found, false, spanId);
  }

  // Only the span endpoint: the trace and the trace list are as they were.
  const detail = await getTraceDetail(PROJECT, TRACE, deps);
  assert.equal(JSON.stringify(detail).includes("costBreakdown"), false);
  const page = await listTraces(PROJECT, { limit: 10, after: null, filter: NO_TRACE_FILTER }, deps);
  assert.equal(JSON.stringify(page).includes("costBreakdown"), false);
});

test("prices changed since the estimate (a new prices file at restart): prices_changed, no breakdown", async () => {
  const before = pricesFile(2, 8);
  const repository = createInMemoryTracingRepository();
  await ingestSpans(PROJECT, SPANS, { repository, estimateCosts: before.estimateCosts, priceIndex: before.index });

  const after = pricesFile(2.5, 10);
  const deps = { repository, estimateCosts: after.estimateCosts, priceIndex: after.index };
  const changed = await getSpan(PROJECT, TRACE, "00f067aa0ba90002", deps);
  assert.deepEqual([changed?.costUsd, changed?.costBreakdown, changed?.costBreakdownNote], [0.000644, null, "prices_changed"]);
  // The entry the new file does not touch still gives the same estimate.
  const gemini = await getSpan(PROJECT, TRACE, "00f067aa0ba90001", deps);
  assert.equal(gemini?.costBreakdown?.costUsd, 0.856);

  // gpt-4o's entry gone altogether: prices_changed too.
  const builtIn = loadPricing({});
  const gone = await getSpan(PROJECT, TRACE, "00f067aa0ba90002", { repository, priceIndex: builtIn.index });
  assert.deepEqual([gone?.costBreakdown, gone?.costBreakdownNote], [null, "prices_changed"]);
});

test("estimation off: stored estimates are still explained; without a price index, nothing is", async () => {
  const pricing = pricesFile(2, 8);
  const repository = createInMemoryTracingRepository();
  await ingestSpans(PROJECT, SPANS, { repository, estimateCosts: pricing.estimateCosts });

  const off = loadPricing({ REINCARN8_ESTIMATE_COSTS: "false", REINCARN8_PRICES_FILE: "prices.json" }, () =>
    JSON.stringify({ tableDate: "2027-01-05", models: [{ provider: "openai", model: "gpt-4o", input: 2, output: 8 }] }),
  );
  assert.equal(off.estimateCosts, null);
  const explained = await getSpan(PROJECT, TRACE, "00f067aa0ba90002", { repository, priceIndex: off.index });
  assert.equal(explained?.costBreakdown?.costUsd, 0.000644);

  const bare = await getSpan(PROJECT, TRACE, "00f067aa0ba90002", { repository });
  assert.ok(bare !== null);
  assert.equal("costBreakdown" in bare, false);
});
