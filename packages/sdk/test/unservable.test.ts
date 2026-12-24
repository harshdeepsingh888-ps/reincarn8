import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import type { CassetteSpan } from "../src/replay/types";
import { hasContent, unservableReason } from "../src/replay/unservable";

/**
 * fixtures/contract/unservable.json: recorded calls, and why a replay
 * cannot serve them. The server's outline is checked against the same cases
 * (packages/server/test/unservable.test.ts).
 */
const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "unservable.json");

interface UnservableCase {
  name: string;
  contentCaptured: boolean;
  span: Pick<CassetteSpan, "kind" | "status" | "attributes" | "output">;
  reason: string | null | { typescript: string; python: string; server: string };
}

const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: UnservableCase[] }).cases;

describe("fixtures/contract/unservable.json", () => {
  for (const { name, contentCaptured, span, reason } of cases) {
    test(name, () => {
      const expected = typeof reason === "string" || reason === null ? reason : reason.typescript;
      assert.equal(unservableReason(span, contentCaptured) ?? null, expected);
    });
  }

  test("every case has a name of its own, and a flag its span does not contradict", () => {
    assert.equal(new Set(cases.map((c) => c.name)).size, cases.length);
    for (const { name, contentCaptured, span } of cases) {
      assert.ok(contentCaptured || !("output" in span), name);
    }
  });

  test("each reason is given by some case, and so is a call that can be served", () => {
    const reasons = new Set(cases.map(({ reason }) => (typeof reason === "object" ? (reason?.typescript ?? null) : reason)));
    assert.equal(reasons.size, 7);
  });
});

test("a recording has content once any span has an input or output, a null one included", () => {
  assert.equal(hasContent([]), false);
  assert.equal(hasContent([{}, {}]), false);
  assert.equal(hasContent([{}, { input: null }]), true);
  assert.equal(hasContent([{ output: null }, {}]), true);
});
