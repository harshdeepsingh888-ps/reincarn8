import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { failurePoint, type FailurePointSpan } from "../src/index";

/**
 * fixtures/contract/failure-point.json: span lists and the failure point
 * both SDKs must find in them (python/tests/test_failure_point.py checks the
 * same cases).
 */
const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "failure-point.json");

interface FailurePointCase {
  name: string;
  expected: string | null;
  spans: Array<FailurePointSpan & { kind: string; name: string }>;
}

const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: FailurePointCase[] }).cases;

for (const { name, expected, spans } of cases) {
  test(`failure point, ${name}`, () => {
    assert.equal(failurePoint(spans)?.spanId ?? null, expected);
    // The order the spans come in does not matter.
    assert.equal(failurePoint([...spans].reverse())?.spanId ?? null, expected);
  });
}

test("failure point: every fixture case has a unique name and an expected span that exists", () => {
  assert.ok(cases.length >= 19);
  assert.equal(new Set(cases.map((c) => c.name)).size, cases.length);
  for (const c of cases) {
    if (c.expected !== null) assert.ok(c.spans.some((span) => span.spanId === c.expected), c.name);
  }
});
