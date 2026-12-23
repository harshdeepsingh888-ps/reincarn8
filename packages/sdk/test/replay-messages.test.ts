import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import * as messages from "../src/replay/messages";

/**
 * fixtures/contract/replay-messages.json: the replay's messages, byte for
 * byte the same in both SDKs (python/tests/test_replay_messages.py checks
 * the same cases). A change to one side fails the other's suite.
 */
const FIXTURE = join(__dirname, "..", "..", "..", "fixtures", "contract", "replay-messages.json");

interface MessageCase {
  name: string;
  message: string;
  args: unknown[];
  expected: string;
}

const cases = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { cases: MessageCase[] }).cases;

const text = (value: unknown): string => {
  assert.equal(typeof value, "string");
  return value as string;
};
const count = (value: unknown): number => {
  assert.equal(typeof value, "number");
  return value as number;
};

/** The fixture's message names, which the Python suite maps to the same functions. */
const BUILDERS: Record<string, (args: unknown[]) => string> = {
  quoted: ([name]) => messages.quoted(text(name)),
  ordinal: ([n]) => messages.ordinal(count(n)),
  describe_span: ([kind, name, spanId]) => messages.describeSpan(text(kind), text(name), text(spanId)),
  unexpected_trace: ([name]) => messages.unexpectedTraceMessage(text(name)),
  name_mismatch: ([replayName, recordedName]) => messages.rootNameMismatchMessage(text(replayName), text(recordedName)),
  unexpected_call: ([kind, name, parent]) => messages.unexpectedCallMessage(text(kind), text(name), text(parent)),
  input_mismatch: ([kind, name, source]) => messages.inputMismatchMessage(text(kind), text(name), text(source)),
  not_run: ([kind, name, at]) => messages.notRunMessage(text(kind), text(name), text(at)),
  missing_call: ([kind, name, spanId, nth, retry]) => {
    assert.equal(typeof retry, "boolean");
    return messages.missingCallMessage(text(kind), text(name), text(spanId), count(nth), retry as boolean);
  },
  replay_point_not_reached: ([kind, name, spanId]) => messages.pointNotReachedMessage(text(kind), text(name), text(spanId)),
  no_span_to_replay_from: ([traceId, spanId]) => messages.noSpanToReplayFromMessage(text(traceId), text(spanId)),
  unservable_line: ([kind, name, spanId, reason]) =>
    messages.unservableLine(text(kind), text(name), text(spanId), text(reason)),
};

for (const { name, message, args, expected } of cases) {
  test(`replay message, ${name}`, () => {
    const build = BUILDERS[message];
    assert.ok(build !== undefined, `no builder for ${message}`);
    assert.equal(build(args), expected);
  });
}

test("replay messages: every case has a unique name, and every builder is covered", () => {
  assert.equal(new Set(cases.map((each) => each.name)).size, cases.length);
  assert.deepEqual([...new Set(cases.map((each) => each.message))].sort(), Object.keys(BUILDERS).sort());
});
