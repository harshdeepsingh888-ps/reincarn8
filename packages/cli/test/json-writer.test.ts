import assert from "node:assert/strict";
import { test } from "node:test";

import { writeJson } from "../src/json-writer";

/** What writeJson writes, joined, and the pieces it wrote. */
function written(value: unknown, pieceSize?: number): { text: string; pieces: string[] } {
  const pieces: string[] = [];
  writeJson(value, (piece) => pieces.push(piece), pieceSize);
  return { text: pieces.join(""), pieces };
}

/** A small seeded generator (mulberry32), so a failure can be run again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NUMBERS = [0, -0, 1, -1, 0.1, 1e21, 1e-7, 5e-324, 1.7976931348623157e308, 2 ** 53, 2 ** 60, -123.456, Number.NaN, Number.POSITIVE_INFINITY];
const STRINGS = ["", "plain", 'quo"te', "back\\slash", "tab\tnew\nline\r", "\u0000\u001f\u007f", "\ud800", "a\udc00b", "🌧 rain", "naïve – ✓", "\u2028\u2029", "</script>"];

function randomValue(next: () => number, depth: number): unknown {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const roll = next();
  if (depth > 4 || roll < 0.45) {
    const kind = Math.floor(next() * 5);
    if (kind === 0) return pick(NUMBERS);
    if (kind === 1) return pick(STRINGS) + (next() < 0.3 ? String.fromCharCode(Math.floor(next() * 0x10000)) : "");
    if (kind === 2) return next() < 0.5;
    if (kind === 3) return null;
    return Math.floor(next() * 1e6) / 100;
  }
  const size = Math.floor(next() * 5);
  if (roll < 0.7) {
    return Array.from({ length: size }, () => randomValue(next, depth + 1));
  }
  const object: Record<string, unknown> = {};
  for (let index = 0; index < size; index += 1) {
    object[pick(STRINGS) + String(index)] = randomValue(next, depth + 1);
  }
  return object;
}

test("1,000 random values: the same text as JSON.stringify(value, null, 2)", () => {
  const next = random(20261223);
  for (let index = 0; index < 1000; index += 1) {
    const value = randomValue(next, 0);
    assert.equal(written(value).text, JSON.stringify(value, null, 2), `value ${index}: ${JSON.stringify(value)}`);
  }
});

test("written in pieces of about pieceSize characters, the same text across them", () => {
  const value = { spans: Array.from({ length: 300 }, (_, index) => ({ spanId: String(index), input: "x".repeat(50), nested: [index, { deep: [] }] })) };
  const { text, pieces } = written(value, 1024);
  assert.equal(text, JSON.stringify(value, null, 2));
  assert.ok(pieces.length > 10, `${pieces.length} pieces`);
  // Each piece but the last reached the size; none grew far past it.
  for (const piece of pieces.slice(0, -1)) {
    assert.ok(piece.length >= 1024 && piece.length < 1024 + 200, String(piece.length));
  }
});

test("a 10,000-deep value is written without recursion", () => {
  let array: unknown = "bottom";
  let object: unknown = null;
  for (let depth = 0; depth < 10_000; depth += 1) {
    array = [array];
    object = { level: object };
  }
  const arrayText = written(array).text;
  assert.ok(arrayText.startsWith("[\n  [\n    [") && arrayText.includes('"bottom"'));
  assert.equal(arrayText.split("\n").length, 2 * 10_000 + 1);
  const objectText = written(object).text;
  assert.equal(objectText.split("\n").length, 2 * 10_000 + 1);
  // JSON.stringify itself overflows at this depth, so the expected text is built here.
  const opens = Array.from({ length: 10_000 }, (_, depth) => `${"  ".repeat(depth)}[`).join("\n");
  const closes = Array.from({ length: 10_000 }, (_, depth) => `${"  ".repeat(9_999 - depth)}]`).join("\n");
  assert.equal(arrayText, `${opens}\n${"  ".repeat(10_000)}"bottom"\n${closes}`);
  const objectLines = [
    "{",
    ...Array.from({ length: 9_999 }, (_, depth) => `${"  ".repeat(depth + 1)}"level": {`),
    `${"  ".repeat(10_000)}"level": null`,
    ...Array.from({ length: 10_000 }, (_, depth) => `${"  ".repeat(9_999 - depth)}}`),
  ];
  assert.equal(objectText, objectLines.join("\n"));
});

test("JSON.stringify's rules: left out in objects, null in arrays, toJSON, boxed values, empty containers", () => {
  // pull writes parsed JSON, which has none of these; the writer follows JSON.stringify anyway.
  const symbol = Symbol("s");
  const value = {
    gone: undefined,
    fn: () => 1,
    sym: symbol,
    list: [undefined, () => 1, symbol, Number.NaN, Number.NEGATIVE_INFINITY, -0],
    when: new Date(Date.UTC(2026, 0, 2)),
    custom: { toJSON: (key: string) => ({ key }) },
    inList: [{ toJSON: (key: string) => `index ${key}` }],
    boxed: [Object(1), Object("s"), Object(false)],
    allGone: { a: undefined, b: () => 1 },
    empty: { object: {}, array: [] },
    nested: [[], {}, [[]]],
  };
  assert.equal(written(value).text, JSON.stringify(value, null, 2));
  assert.equal(written({ toJSON: () => [1, { two: 2 }] }).text, JSON.stringify({ toJSON: () => [1, { two: 2 }] }, null, 2));
  // Values JSON.stringify returns undefined for: nothing is written.
  assert.equal(written(undefined).text, "");
  assert.equal(written(() => 1).text, "");
  assert.throws(() => written({ big: 1n }), TypeError);
});

test("scalars at the top", () => {
  for (const value of [null, true, false, 0, -0, 1e21, "x", "\ud83c"]) {
    assert.equal(written(value).text, JSON.stringify(value, null, 2));
  }
});
