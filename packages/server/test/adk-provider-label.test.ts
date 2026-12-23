import assert from "node:assert/strict";
import { test } from "node:test";

import { convertExportRequest } from "../src/modules/otlp/otlp-convert";
import { loadPricing } from "../src/modules/pricing/pricing.config";
import { getSpan, ingestSpans } from "../src/modules/tracing/tracing.service";
import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import type { IngestSpan } from "../src/modules/tracing/types";
import { createInMemoryTracingRepository } from "./helpers/in-memory-tracing-repository";

/**
 * The recipe docs/INTEGRATIONS.md gives for Google ADK with LiteLLM, which
 * labels every model's calls gcp.gemini: a prices file row under the
 * provider gcp.gemini resolves to ("gemini") for the model the calls name.
 * Keep the file below the same as the snippet in the docs.
 */

const PROJECT = "project-adk-provider-label";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_ID = "ad00000000000001";

/** As in INTEGRATIONS.md: gpt-4.1 at OpenAI's list price, under "gemini". */
const PRICES_FILE = JSON.stringify({
  tableDate: "2026-12-23",
  models: [{ provider: "gemini", model: "gpt-4.1", input: 2, output: 8, cacheRead: 0.5 }],
});

/** An ADK model call through LiteLLM, as a real capture had it: gpt-4.1 under gcp.gemini, 100 / 20 tokens. */
function adkCall(): IngestSpan[] {
  const attribute = (key: string, value: string | number) => ({
    key,
    value: typeof value === "string" ? { stringValue: value } : { intValue: String(value) },
  });
  const converted = convertExportRequest({
    resourceSpans: [
      {
        resource: { attributes: [attribute("service.name", "forecaster")] },
        scopeSpans: [
          {
            scope: { name: "gcp.vertex.agent" },
            spans: [
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                name: "generate_content gpt-4.1",
                kind: 1,
                startTimeUnixNano: "1780000000000000000",
                endTimeUnixNano: "1780000001000000000",
                attributes: [
                  attribute("gen_ai.operation.name", "generate_content"),
                  attribute("gen_ai.system", "gcp.gemini"),
                  attribute("gen_ai.request.model", "gpt-4.1"),
                  attribute("gen_ai.usage.input_tokens", 100),
                  attribute("gen_ai.usage.output_tokens", 20),
                ],
                status: { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  });
  assert.ok(converted.ok, converted.ok ? "" : converted.message);
  const validated = validateSpanBatch({ spans: converted.spans });
  assert.ok(validated.ok, validated.ok ? "" : JSON.stringify(validated.issues));
  return validated.spans;
}

test("ADK's gcp.gemini label: unknown_model with the built-in table, priced by a prices file row under gemini", async () => {
  const spans = adkCall();
  assert.deepEqual(
    spans.map(({ kind, provider, model, inputTokens, outputTokens }) => ({ kind, provider, model, inputTokens, outputTokens })),
    [{ kind: "llm", provider: "gcp.gemini", model: "gpt-4.1", inputTokens: 100, outputTokens: 20 }],
  );

  const builtIn = loadPricing({});
  const unpriced = { repository: createInMemoryTracingRepository(), estimateCosts: builtIn.estimateCosts, priceIndex: builtIn.index };
  await ingestSpans(PROJECT, spans, unpriced);
  const before = await getSpan(PROJECT, TRACE_ID, SPAN_ID, unpriced);
  assert.deepEqual([before?.costUsd, before?.costSource, before?.costNote], [null, null, "unknown_model"]);

  const withFile = loadPricing({ REINCARN8_PRICES_FILE: "prices.json" }, () => PRICES_FILE);
  const priced = { repository: createInMemoryTracingRepository(), estimateCosts: withFile.estimateCosts, priceIndex: withFile.index };
  await ingestSpans(PROJECT, adkCall(), priced);
  const after = await getSpan(PROJECT, TRACE_ID, SPAN_ID, priced);
  // 100 × $2 + 20 × $8 per million tokens.
  assert.deepEqual([after?.costUsd, after?.costSource, after?.costNote], [0.00036, "estimated", null]);
  assert.equal(after?.costBreakdown?.provider, "gemini");
});
