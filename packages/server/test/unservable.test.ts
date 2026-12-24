import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { validateSpanBatch } from "../src/modules/tracing/span-validation";
import { getTraceDetail, getTraceOutline, ingestSpans } from "../src/modules/tracing/tracing.service";
import { unservableReason } from "../src/modules/tracing/unservable";
import { createInMemoryTracingRepository } from "./helpers/in-memory-tracing-repository";
import { traceOfCase, UNSERVABLE_CASES, unservableOf } from "./helpers/unservable-cases";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const TRACE = "0af7651916cd43dd8448eb211c80319c";

describe("fixtures/contract/unservable.json", () => {
  for (const { name, span, contentCaptured, expected } of UNSERVABLE_CASES) {
    test(name, () => {
      assert.equal(unservableReason(span, contentCaptured), expected);
    });
  }

  test("the outline of a trace with each case's span gives the same reason; the full trace gives none", async () => {
    for (const unservable of UNSERVABLE_CASES) {
      const deps = { repository: createInMemoryTracingRepository() };
      const batch = validateSpanBatch({ spans: traceOfCase(unservable, TRACE) });
      assert.ok(batch.ok, unservable.name);
      await ingestSpans(PROJECT, batch.spans, deps);

      // The root span has no output: "nothing captured" is its reason too, in a recording without content.
      const outline = await getTraceOutline(PROJECT, TRACE, deps);
      const root = unservable.contentCaptured
        ? null
        : "it was recorded with captureContent: false / capture_content=False";
      assert.deepEqual(unservableOf(outline), [root, unservable.inOutline], unservable.name);

      const detail = await getTraceDetail(PROJECT, TRACE, deps);
      assert.equal(JSON.stringify(detail).includes('"unservable"'), false, unservable.name);
    }
  });

  test("the outline misses one case only", () => {
    assert.equal(UNSERVABLE_CASES.filter(({ expected, inOutline }) => expected !== inOutline).length, 1);
  });
});
