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

/** A replay that diverged after spans were opened by a Reincarn8 client other than the replaying one. */
export function otherClientMessage(kind: string, name: string, more: number): string {
  const subject = `The ${kind} span ${quoted(name)}` + (more > 0 ? ` and ${more} more` : "");
  const [verb, pronoun] = more > 0 ? ["were", "they"] : ["was", "it"];
  return (
    `${subject} ${verb} opened by a different Reincarn8 client than the one replaying, so ${pronoun} ran live and` +
    " nothing was served. Replay with the client your agent is traced with (import the agent's own r8) instead" +
    " of creating a new client."
  );
}

/** A replay that diverged while its function opened no span with the replaying client. */
export function noOwnSpanMessage(): string {
  return (
    "The replay's function opened no span with the replaying client, so nothing was served. If your agent is" +
    " traced with another Reincarn8 client, replay with that one (import the agent's own r8)."
  );
}

/** A cassette test that recorded nothing: no cassette is written. */
export function nothingRecordedMessage(): string {
  return (
    "the function started no trace, so there is nothing to record. If your agent is traced with another" +
    " Reincarn8 client, record with that one (import the agent's own r8)."
  );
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

/**
 * A value's canonical JSON, pretty-printed for a line diff as
 * JSON.stringify(JSON.parse(canonical), null, 2) writes it (so keys that
 * are array indices come first, as JavaScript orders them); "(nothing)" for
 * no value.
 */
export function prettyJsonLines(canonical: string | null): string[] {
  if (canonical === null) {
    return ["(nothing)"];
  }
  return JSON.stringify(JSON.parse(canonical), null, 2).split("\n");
}

/**
 * A compact line diff: changed lines only, "-" as recorded and "+" as
 * replayed, with one line of context, at most `limit` lines.
 */
export function lineDiff(recorded: readonly string[], replayed: readonly string[], limit = 30): string[] {
  const n = recorded.length;
  const m = replayed.length;
  // Longest common subsequence; outputs are small, and a cap keeps it so.
  if (n * m > 1_000_000) {
    return [...recorded.slice(0, limit / 2).map((line) => `- ${line}`), ...replayed.slice(0, limit / 2).map((line) => `+ ${line}`)];
  }
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const row = lcs[i] as number[];
      row[j] = recorded[i] === replayed[j] ? (lcs[i + 1]?.[j + 1] ?? 0) + 1 : Math.max(lcs[i + 1]?.[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const ops: Array<{ mark: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && recorded[i] === replayed[j]) {
      ops.push({ mark: " ", line: recorded[i] as string });
      i += 1;
      j += 1;
    } else if (i < n && (j === m || (lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0))) {
      ops.push({ mark: "-", line: recorded[i] as string });
      i += 1;
    } else {
      ops.push({ mark: "+", line: replayed[j] as string });
      j += 1;
    }
  }
  const keep = ops.map((op, index) =>
    op.mark !== " " || ops[index - 1]?.mark !== undefined && ops[index - 1]?.mark !== " " || (ops[index + 1]?.mark ?? " ") !== " ",
  );
  const lines: string[] = [];
  ops.forEach((op, index) => {
    if (keep[index]) {
      lines.push(`${op.mark} ${op.line}`);
    } else if (keep[index - 1]) {
      lines.push("  ...");
    }
  });
  return lines.length > limit ? [...lines.slice(0, limit), `  ... (${lines.length - limit} more lines)`] : lines;
}

/** A recorded error as a cassette test names it: `Type: message`, the message alone without a type, "an error" without one. */
export function errorDescription(error: { type?: string; message: string } | undefined): string {
  if (error === undefined) {
    return "an error";
  }
  return error.type === undefined ? error.message : `${error.type}: ${error.message}`;
}

/**
 * A cassette test's outcome line: how the recorded run and the replay
 * ended, each as errorDescription's text, or null when it succeeded. Only
 * for two outcomes that differ.
 */
export function outcomeLine(recorded: string | null, replayed: string | null): string {
  if (recorded === null) {
    return `outcome: the recording succeeded, the replay failed with ${replayed ?? "an error"}`;
  }
  return replayed === null
    ? `outcome: the recording failed with ${recorded}, the replay succeeded`
    : `outcome: the recording failed with ${recorded}, the replay with ${replayed}`;
}

/** The outcome line when the replayed function started no trace to compare. */
export function noTraceOutcomeLine(): string {
  return "outcome: the replay started no trace";
}

/** A cassette test's output line: the recorded and the returned value (canonical JSON, null for none) as an indented line diff. */
export function outputMismatchMessage(recorded: string | null, replayed: string | null): string {
  return [
    "output: the run returned another value than it recorded",
    ...lineDiff(prettyJsonLines(recorded), prettyJsonLines(replayed)).map((line) => `    ${line}`),
  ].join("\n");
}

/** outputEquals' failure: the expected and the returned value (canonical JSON, null for none) as a line diff. */
export function outputDiffersMessage(expected: string | null, returned: string | null): string {
  return ["the output differs (- expected, + returned)", ...lineDiff(prettyJsonLines(expected), prettyJsonLines(returned))].join("\n");
}

/** The last line of a cassette test's message when the replay changed and the run did not throw: the change may be intended. */
export function rerecordHint(): string {
  return "If the change is intended, record the cassette again with REINCARN8_RECORD=all.";
}

/**
 * The line a test run prints when it records cassettes: cassetteTest on
 * stderr the first time a process records one, pytest's header in Python.
 * mode is "missing" or "all"; source is where it came from
 * (REINCARN8_RECORD, the record option, pytest's --reincarn8-record).
 */
/**
 * Added to the "disabled: no API key" message when ./.env has a
 * REINCARN8_API_KEY line with a value: the CLI reads that file, the SDKs only
 * the environment. The same sentence in both SDKs.
 */
export function dotenvKeyHint(): string {
  return "REINCARN8_API_KEY is in ./.env, but the SDK reads only the environment: load the file first (node --env-file=.env, or python-dotenv's load_dotenv()), or pass apiKey/api_key.";
}

export function recordingHeader(mode: string, source: string): string {
  return `reincarn8: recording cassettes (${mode}, from ${source})`;
}

/** The header's cause when only outcome checks failed: the first failed check's description, and how many more failed. */
export function expectationsCause(description: string, more: number): string {
  return cutCause(more === 0 ? description : `${description}, and ${more} more check${more === 1 ? "" : "s"}`);
}
