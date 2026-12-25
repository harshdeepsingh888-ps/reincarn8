import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { cassetteFileName } from "../src/replay/file-name";
import * as messages from "../src/replay/messages";
import type { JsonValue } from "../src/types";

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
  expected: unknown;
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
const countOrNull = (value: unknown): number | null => (value === null ? null : count(value));
const textOrNull = (value: unknown): string | null => (value === null ? null : text(value));
const lines = (value: unknown): string[] => {
  assert.ok(Array.isArray(value));
  return (value as unknown[]).map(text);
};

/** A Difference as the fixture writes it: [path, recorded, replayed, more, start]. */
function difference(value: unknown): messages.Difference | null {
  if (value === null) {
    return null;
  }
  assert.ok(Array.isArray(value) && value.length === 5);
  const [path, recorded, replayed, more, start] = value as unknown[];
  return { path: text(path), recorded: text(recorded), replayed: text(replayed), more: count(more), start: countOrNull(start) };
}

/** The other way round, for first_difference: the fixture expects the array, or null. */
function differenceArray(found: messages.Difference | null): unknown {
  return found === null ? null : [found.path, found.recorded, found.replayed, found.more, found.start];
}

/** The fixture's message names, which the Python suite maps to the same functions. */
const BUILDERS: Record<string, (args: unknown[]) => unknown> = {
  quoted: ([name]) => messages.quoted(text(name)),
  ordinal: ([n]) => messages.ordinal(count(n)),
  other_client: ([kind, name, more]) => messages.otherClientMessage(text(kind), text(name), count(more)),
  no_own_span: () => messages.noOwnSpanMessage(),
  nothing_recorded: () => messages.nothingRecordedMessage(),
  describe_span: ([kind, name, spanId]) => messages.describeSpan(text(kind), text(name), text(spanId)),
  unexpected_trace: ([name]) => messages.unexpectedTraceMessage(text(name)),
  name_mismatch: ([replayName, recordedName]) => messages.rootNameMismatchMessage(text(replayName), text(recordedName)),
  unexpected_call: ([kind, name, parent]) => messages.unexpectedCallMessage(text(kind), text(name), text(parent)),
  input_mismatch: ([kind, name, spanId, nth, step, total, found]) =>
    messages.inputMismatchMessage(
      text(kind),
      text(name),
      text(spanId),
      count(nth),
      countOrNull(step),
      count(total),
      difference(found),
    ),
  first_difference: ([recorded, replayed]) =>
    differenceArray(messages.firstDifference(recorded as JsonValue, replayed as JsonValue)),
  difference_text: ([value]) => messages.differenceText(value as JsonValue),
  call_label: ([kind, name, nth]) => messages.callLabel(text(kind), text(name), count(nth)),
  stopped_line: ([n, first, last]) => messages.stoppedLine(count(n), text(first), text(last)),
  blocked_tool: ([name, option]) => messages.blockedToolMessage(text(name), text(option)),
  not_run: ([kind, name, at]) => messages.notRunMessage(text(kind), text(name), text(at)),
  missing_call: ([kind, name, spanId, nth, retry]) => {
    assert.equal(typeof retry, "boolean");
    return messages.missingCallMessage(text(kind), text(name), text(spanId), count(nth), retry as boolean);
  },
  replay_point_not_reached: ([kind, name, spanId]) => messages.pointNotReachedMessage(text(kind), text(name), text(spanId)),
  no_span_to_replay_from: ([traceId, spanId]) => messages.noSpanToReplayFromMessage(text(traceId), text(spanId)),
  unservable_line: ([kind, name, spanId, reason]) =>
    messages.unservableLine(text(kind), text(name), text(spanId), text(reason)),
  divergence_cause: ([kind, spanKind, name, nth, step, total]) =>
    messages.divergenceCause(text(kind), text(spanKind), text(name), countOrNull(nth), countOrNull(step), countOrNull(total)),
  expectations_cause: ([description, more]) => messages.expectationsCause(text(description), count(more)),
  cassette_file_name: ([name]) => cassetteFileName(text(name)),
  // A cassette test's outcome and output lines (testing.ts), and outputEquals' diff.
  pretty_json: ([canonical]) => messages.prettyJsonLines(canonical === null ? null : text(canonical)),
  line_diff: ([recorded, replayed, limit]) => messages.lineDiff(lines(recorded), lines(replayed), count(limit)),
  error_description: ([error]) => messages.errorDescription(error === null ? undefined : (error as { type?: string; message: string })),
  outcome_line: ([recorded, replayed]) => messages.outcomeLine(textOrNull(recorded), textOrNull(replayed)),
  no_trace_outcome_line: () => messages.noTraceOutcomeLine(),
  rerecord_hint: () => messages.rerecordHint(),
  dotenv_key_hint: () => messages.dotenvKeyHint(),
  recording_header: ([mode, source]) => messages.recordingHeader(text(mode), text(source)),
  output_mismatch: ([recorded, replayed]) => messages.outputMismatchMessage(textOrNull(recorded), textOrNull(replayed)),
  output_differs: ([expected, returned]) => messages.outputDiffersMessage(textOrNull(expected), textOrNull(returned)),
};

for (const { name, message, args, expected } of cases) {
  test(`replay message, ${name}`, () => {
    const build = BUILDERS[message];
    assert.ok(build !== undefined, `no builder for ${message}`);
    assert.deepEqual(build(args), expected);
  });
}

test("replay messages: every case has a unique name, and every builder is covered", () => {
  assert.equal(new Set(cases.map((each) => each.name)).size, cases.length);
  assert.deepEqual([...new Set(cases.map((each) => each.message))].sort(), Object.keys(BUILDERS).sort());
});

test("lineDiff past its size cap lists the first lines of each side", () => {
  // Past 1,000,000 compared pairs (too large for the fixture): the first limit / 2 lines of each side, as
  // python/tests/test_replay_messages.py checks.
  const recorded = Array.from({ length: 1001 }, (_, i) => `r${i}`);
  const replayed = Array.from({ length: 1001 }, (_, i) => `p${i}`);
  const expected = [
    ...Array.from({ length: 15 }, (_, i) => `- r${i}`),
    ...Array.from({ length: 15 }, (_, i) => `+ p${i}`),
  ];
  assert.deepEqual(messages.lineDiff(recorded, replayed, 31), expected);
});
