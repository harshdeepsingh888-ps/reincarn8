/**
 * The replay's messages: its divergences, the error a call after a
 * divergence throws, and the setup errors that name recorded spans. The
 * Python SDK builds the same text, byte for byte (reincarn8/_replay_messages.py):
 * both suites check these functions against fixtures/replay-messages.json.
 * Names are quoted as JSON.
 */

import { canonicalJson } from "../canonical";
import type { JsonValue } from "../types";

/** How many code points of each value an input_mismatch shows. */
export const MAX_DIFFERENCE_TEXT = 120;
/** Two strings that first differ at this code point or later are shown from a little before it, not from the start. */
export const STRING_WINDOW_AFTER = 60;
/** How many equal code points such a window shows before the first difference. */
export const STRING_WINDOW_LEAD = 20;

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A name as JSON: what JSON.stringify writes, which the Python side matches. */
export function quoted(name: string): string {
  return JSON.stringify(name);
}

/** 1st, 2nd, 3rd, 4th, ..., 11th to 13th, 21st. */
export function ordinal(n: number): string {
  const lastTwo = n % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

/** A recorded span: `tool "get_weather" (<span id>)`. */
export function describeSpan(kind: string, name: string, spanId: string): string {
  return `${kind} ${quoted(name)} (${spanId})`;
}

export function unexpectedTraceMessage(name: string): string {
  return `A second trace, ${quoted(name)}, started inside the replayed function; it is recorded as a normal trace`;
}

export function rootNameMismatchMessage(replayName: string, recordedName: string): string {
  return `The replay's root is ${quoted(replayName)}, the recording's is ${quoted(recordedName)}`;
}

/** `parent` is the recorded span the call ran under, as describeSpan writes it. */
export function unexpectedCallMessage(kind: string, name: string, parent: string): string {
  return `${kind} ${quoted(name)} has no recorded counterpart under ${parent}`;
}

/**
 * Where two inputs first differ: the JSON path ("" for the whole value),
 * each side's canonical JSON cut to MAX_DIFFERENCE_TEXT code points
 * ("(absent)" where one side has no such key or element), and how many more
 * differences the same walk found. Two strings that first differ at code
 * point STRING_WINDOW_AFTER or later are shown from STRING_WINDOW_LEAD code
 * points before it: `start` is that first shown character, counted in code
 * points from 1, and each side starts with "…" outside its quote; null
 * when shown from the start.
 */
export interface Difference {
  path: string;
  recorded: string;
  replayed: string;
  more: number;
  start: number | null;
}

/**
 * A value as an input_mismatch shows it: its canonical JSON (the text the
 * input hash is taken of), cut to MAX_DIFFERENCE_TEXT code points, with
 * "…" appended when cut. Nothing is re-closed. Code points, not UTF-16
 * units: an emoji is one, so a cut never splits it.
 */
export function differenceText(value: JsonValue): string {
  const points = Array.from(canonicalJson(value));
  return points.length <= MAX_DIFFERENCE_TEXT ? points.join("") : `${points.slice(0, MAX_DIFFERENCE_TEXT).join("")}…`;
}

function childPath(path: string, key: string | number): string {
  if (typeof key === "number") {
    return `${path}[${key}]`;
  }
  if (IDENTIFIER.test(key)) {
    return path === "" ? key : `${path}.${key}`;
  }
  return `${path}[${quoted(key)}]`;
}

type JsonObjectValue = { [key: string]: JsonValue };
const isObject = (value: JsonValue | undefined): value is JsonObjectValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The first place two JSON values differ, walking object keys in canonical
 * order (UTF-16 code units, the default sort) and array indices; null when
 * they are equal. Values of two different types, or a key or element on one
 * side only (undefined here), are one difference each, not walked into.
 * Values compare as canonical JSON, so 1.0 equals 1.
 */
export function firstDifference(recorded: JsonValue, replayed: JsonValue): Difference | null {
  let found: { path: string; left: JsonValue | undefined; right: JsonValue | undefined } | undefined;
  let count = 0;
  const stack: Array<{ path: string; left: JsonValue | undefined; right: JsonValue | undefined }> = [
    { path: "", left: recorded, right: replayed },
  ];
  while (stack.length > 0) {
    const { path, left, right } = stack.pop() as (typeof stack)[number];
    if (isObject(left) && isObject(right)) {
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index] as string;
        stack.push({
          path: childPath(path, key),
          left: Object.hasOwn(left, key) ? left[key] : undefined,
          right: Object.hasOwn(right, key) ? right[key] : undefined,
        });
      }
    } else if (Array.isArray(left) && Array.isArray(right)) {
      for (let index = Math.max(left.length, right.length) - 1; index >= 0; index -= 1) {
        stack.push({ path: childPath(path, index), left: left[index], right: right[index] });
      }
    } else if (left === undefined || right === undefined || canonicalJson(left) !== canonicalJson(right)) {
      count += 1;
      found ??= { path, left, right };
    }
  }
  if (found === undefined) {
    return null;
  }
  const { path, left, right } = found;
  if (typeof left === "string" && typeof right === "string") {
    const a = Array.from(left);
    const b = Array.from(right);
    const shorter = Math.min(a.length, b.length);
    let index = 0;
    while (index < shorter && a[index] === b[index]) {
      index += 1;
    }
    if (index >= STRING_WINDOW_AFTER) {
      const begin = index - STRING_WINDOW_LEAD;
      return {
        path,
        recorded: `…${differenceText(a.slice(begin).join(""))}`,
        replayed: `…${differenceText(b.slice(begin).join(""))}`,
        more: count - 1,
        start: begin + 1,
      };
    }
  }
  const side = (value: JsonValue | undefined) => (value === undefined ? "(absent)" : differenceText(value));
  return { path, recorded: side(left), replayed: side(right), more: count - 1, start: null };
}

/**
 * A recorded call by its place among its parent's calls of that kind and
 * name: `the 3rd tool "get_weather"`, or `the tool "get_weather"` for the
 * first or only one.
 */
export function callLabel(kind: string, name: string, nth: number): string {
  return nth >= 2 ? `the ${ordinal(nth)} ${kind} ${quoted(name)}` : `the ${kind} ${quoted(name)}`;
}

/**
 * A call whose input differs from the recorded call it was matched to
 * (spanId). `nth`: which of its parent's calls of that kind and name it is.
 * `step`: its place among the recording's llm, tool and retrieval calls in
 * sequence order, `total` of them (null for an agent or function span).
 * `difference`: where the inputs first differ, or null when it cannot be
 * shown (the recorded input was cut by maxPayloadBytes, or a side has none).
 */
export function inputMismatchMessage(
  kind: string,
  name: string,
  spanId: string,
  nth: number,
  step: number | null,
  total: number,
  difference: Difference | null,
): string {
  const label = callLabel(kind, name, nth);
  const where = step === null ? "" : `step ${step} of ${total}, `;
  const text = `${label.charAt(0).toUpperCase()}${label.slice(1)} call (${where}recorded span ${spanId}) has another input than the recording`;
  if (difference === null) {
    return text;
  }
  let at = difference.path === "" ? "at the top level" : `at ${difference.path}`;
  if (difference.start !== null) {
    at += ` (from character ${difference.start})`;
  }
  const more =
    difference.more > 0 ? ` (+${difference.more} more difference${difference.more === 1 ? "" : "s"})` : "";
  return `${text}: ${at}, recorded ${difference.recorded} vs now ${difference.replayed}${more}`;
}

/**
 * A tool call a replay refused to run: it would run live with a new input,
 * and the tool is not in the option that allows it (liveTools here,
 * live_tools in Python).
 */
export function blockedToolMessage(name: string, option: string): string {
  return `The tool ${quoted(name)} would run live with a new input; add ${quoted(name)} to ${option} to allow it`;
}

/**
 * The line a cassette test's message puts in place of the recorded calls a
 * run never reached because it stopped (threw) or ended first: `first` and
 * `last` as callLabel writes them.
 */
export function stoppedLine(count: number, first: string, last: string): string {
  if (count === 1) {
    return `then the run stopped: the recording's 1 later call was not made (${first}); it is in .failures`;
  }
  return `then the run stopped: the recording's ${count} later calls were not made (from ${first} to ${last}); all of them are in .failures`;
}

/** `at` is the span of the first divergence, as describeSpan writes it. */
export function notRunMessage(kind: string, name: string, at: string): string {
  return `${kind} ${quoted(name)} was not run: the replay already diverged at ${at}`;
}

/**
 * A recorded call the replay has no counterpart for. `nth` is which of its
 * parent's calls of that kind and name it is (1 for the first or only one).
 * When there were several, it says which: "was not called" would read as a
 * contradiction after that call ran live, when what is missing is, say, the
 * retry the recording needed. `retry`: the call before it failed.
 */
export function missingCallMessage(kind: string, name: string, spanId: string, nth: number, retry: boolean): string {
  if (nth < 2) {
    return `The recorded ${kind} ${quoted(name)} (${spanId}) has no counterpart in the replay`;
  }
  return `The recording's ${ordinal(nth)} ${kind} ${quoted(name)} call (${retry ? "its retry, " : ""}${spanId}) has no counterpart in the replay`;
}

export function pointNotReachedMessage(kind: string, name: string, spanId: string): string {
  return `The replay never reached ${kind} ${quoted(name)} (${spanId})`;
}

export function noSpanToReplayFromMessage(traceId: string, spanId: string): string {
  return `The recording of trace ${traceId} has no span ${quoted(spanId)} to replay from`;
}

/** One recorded call a replay cannot serve, in the not_replayable setup error. */
export function unservableLine(kind: string, name: string, spanId: string, reason: string): string {
  return `${describeSpan(kind, name, spanId)}: ${reason}`;
}

/**
 * The most code points a cassette test's header shows of its cause; a longer
 * one is cut, with "…" appended, so a test runner's one-line summary stays short.
 */
export const MAX_CAUSE_TEXT = 160;

function cutCause(text: string): string {
  const points = Array.from(text);
  return points.length <= MAX_CAUSE_TEXT ? text : `${points.slice(0, MAX_CAUSE_TEXT).join("")}…`;
}

/**
 * What a cassette test's header says in parentheses about its first listed
 * line, a divergence or the stopped line (kind "stopped"). `nth` is which of
 * its parent's recorded calls of that kind and name the call is, as
 * callLabel takes it (null: the first); `step` and `total` are its place
 * among the recording's calls, as an input_mismatch says it.
 */
export function divergenceCause(
  kind: string,
  spanKind: string,
  name: string,
  nth: number | null,
  step: number | null,
  total: number | null,
): string {
  const label = callLabel(spanKind, name, nth ?? 1);
  let text: string;
  if (kind === "stopped") {
    text = `the run stopped before ${label} call`;
  } else if (kind === "missing_call") {
    text = `missing_call at ${label} call`;
  } else if (kind === "input_mismatch") {
    text = `input_mismatch at ${label} call${step === null ? "" : `, step ${step} of ${total ?? ""}`}`;
  } else if (kind === "unexpected_call") {
    text = `unexpected_call at a new ${spanKind} ${quoted(name)} call`;
  } else if (kind === "name_mismatch") {
    text = "name_mismatch at the root";
  } else {
    text = kind;
  }
  return cutCause(text);
}

/** The header's cause when only outcome checks failed: the first failed check's description, and how many more failed. */
export function expectationsCause(description: string, more: number): string {
  return cutCause(more === 0 ? description : `${description}, and ${more} more check${more === 1 ? "" : "s"}`);
}
