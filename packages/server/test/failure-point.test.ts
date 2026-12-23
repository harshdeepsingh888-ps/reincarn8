import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { failurePoint, type FailurePointSpan } from "../src/modules/tracing/failure-point";

/**
 * fixtures/contract/failure-point.json: span lists and the failure point
 * both SDKs find in them. The server's outline failureSpanId must agree.
 */
const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "failure-point.json");
const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: Array<{ name: string; expected: string | null; spans: FailurePointSpan[] }> })
  .cases;

describe("failure point", () => {
  for (const { name, expected, spans } of cases) {
    test(name, () => {
      assert.equal(failurePoint(spans)?.spanId ?? null, expected);
      assert.equal(failurePoint([...spans].reverse())?.spanId ?? null, expected);
    });
  }

  test("OTLP spans with no sequence: a sibling that started at or after a failed span ended recovers it", () => {
    const t = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
    const span = (spanId: string, parentSpanId: string | null, status: "ok" | "error", start: number, end: number): FailurePointSpan => ({
      spanId,
      parentSpanId,
      sequence: null,
      status,
      startTime: t(start),
      endTime: t(end),
    });
    const retried = [span("root", null, "error", 0, 100), span("llm1", "root", "error", 1, 10), span("llm2", "root", "ok", 10, 20), span("tool", "root", "error", 20, 30)];
    assert.equal(failurePoint(retried)?.spanId, "tool");
    // Overlapping siblings do not recover one another.
    const parallel = [span("root", null, "error", 0, 100), span("x", "root", "error", 1, 30), span("y", "root", "ok", 2, 20)];
    assert.equal(failurePoint(parallel)?.spanId, "x");
  });
});
