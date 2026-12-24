import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createPriceIndex, explainSpanCost, normalizeProvider, roundCost } from "../src/modules/pricing/estimate";
import { BUILT_IN_PRICES } from "../src/modules/pricing/price-table";
import type { IngestSpan } from "../src/modules/tracing/types";
import type { JsonObject } from "../src/shared/json";

/**
 * fixtures/contract/genai-cost.json: what the server bills for the spans
 * wrapGenAI records. The SDK's contract-genai.test.ts checks that a
 * response's usage gives those spans. The prices come from the table, so
 * a price update does not touch the fixture.
 */

interface CostCase {
  name: string;
  model: string;
  span: { provider: string; inputTokens: number; outputTokens: number; attributes: JsonObject };
  billed?: { input: number; cacheRead: number; output: number; longContext?: boolean };
  costNote?: string;
}

const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "genai-cost.json");
const { cases } = JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: CostCase[] };
const index = createPriceIndex(BUILT_IN_PRICES.models);

for (const { name, model, span, billed, costNote } of cases) {
  test(`Gemini cost: ${name}`, () => {
    const recorded: IngestSpan = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      parentSpanId: null,
      name: `generate_content ${model}`,
      kind: "llm",
      status: "ok",
      startTime: "2026-01-01T00:00:00.000Z",
      endTime: "2026-01-01T00:00:01.000Z",
      sequence: null,
      error: null,
      model,
      provider: span.provider,
      inputTokens: span.inputTokens,
      outputTokens: span.outputTokens,
      costUsd: null,
      costSource: null,
      costNote: null,
      attributes: span.attributes,
    };
    const explained = explainSpanCost(index, recorded);
    if (billed === undefined) {
      assert.deepEqual(explained, { costUsd: null, costNote });
      return;
    }
    const entry = index.find(normalizeProvider(span.provider), model);
    assert.ok(entry);
    const prices = billed.longContext === true ? entry.longContext : entry;
    assert.ok(prices?.input !== undefined && prices.output !== undefined && prices.cacheRead !== undefined);
    const perMillion =
      billed.input * prices.input + billed.cacheRead * prices.cacheRead + billed.output * prices.output;
    assert.deepEqual(explained, { costUsd: roundCost(perMillion), costNote: null });
  });
}
