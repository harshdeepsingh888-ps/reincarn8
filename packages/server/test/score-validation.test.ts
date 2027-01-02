import assert from "node:assert/strict";
import test from "node:test";

import { MAX_NOTE_LENGTH, MAX_SCORE_NAME_LENGTH, readScore } from "../src/modules/scores/score-validation";
import { ValidationError } from "../src/shared/errors";

test("a score that was sent: its texts trimmed, and null for what it leaves out", () => {
  assert.deepEqual(readScore({ name: "right city", good: true }), { name: "right city", good: true, value: null, note: null });
  assert.deepEqual(readScore({ name: " right city ", good: false, value: 0.25, note: " It said Oslo.\nAsked: Pune. " }), {
    name: "right city",
    good: false,
    value: 0.25,
    note: "It said Oslo.\nAsked: Pune.",
  });
  assert.deepEqual(readScore({ name: "a", good: true, value: null, note: " " }), { name: "a", good: true, value: null, note: null });
  // PostgreSQL could not store these.
  assert.equal(readScore({ name: "a", good: true, note: "x\u0000y\ud800z 🙂" }).note, "x\ufffdy\ufffdz 🙂");
  const longest = { name: "n".repeat(MAX_SCORE_NAME_LENGTH), good: true, value: -0.5, note: "x".repeat(MAX_NOTE_LENGTH) };
  assert.deepEqual(readScore(longest), longest);
});

test("what is no score is refused, with every problem at once", () => {
  for (const body of [undefined, null, [], "good", 1]) {
    assert.throws(() => readScore(body), { name: "ValidationError", message: "Send a JSON object, with Content-Type: application/json" });
  }
  const refused: Array<[Record<string, unknown>, RegExp]> = [
    [{ good: true }, /^name is required/],
    [{ name: " ", good: true }, /^name is required/],
    [{ name: 7, good: true }, /^name is required/],
    [{ name: "n".repeat(MAX_SCORE_NAME_LENGTH + 1), good: true }, /^name must be at most 80 characters$/],
    [{ name: "two\nlines", good: true }, /^name must not contain line breaks or other control characters$/],
    [{ name: "half \ud800", good: true }, /^name must not contain line breaks or other control characters$/],
    [{ name: "a" }, /^good is required: true or false$/],
    [{ name: "a", good: "true" }, /^good is required: true or false$/],
    [{ name: "a", good: 1 }, /^good is required: true or false$/],
    [{ name: "a", good: true, value: "1" }, /^value must be a number$/],
    [{ name: "a", good: true, value: Number.POSITIVE_INFINITY }, /^value must be a number$/],
    [{ name: "a", good: true, note: 5 }, /^note must be text$/],
    [{ name: "a", good: true, note: "x".repeat(MAX_NOTE_LENGTH + 1) }, /^note must be at most 2000 characters$/],
    [{ name: "a", good: true, score: 1 }, /^a score has name, good, value and note, and no other field$/],
  ];
  for (const [body, message] of refused) {
    assert.throws(() => readScore(body), { name: "ValidationError", message });
  }
  assert.throws(
    () => readScore({ name: "", value: "x", comment: "no" }),
    (error) => error instanceof ValidationError && JSON.stringify(error.details?.map(({ field }) => field)) === '["name","good","value","comment"]',
  );
});
