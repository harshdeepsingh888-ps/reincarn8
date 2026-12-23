/**
 * The replay's messages: its divergences, the error a call after a
 * divergence throws, and the setup errors that name recorded spans. The
 * Python SDK builds the same text, byte for byte (reincarn8/_replay_messages.py):
 * both suites check these functions against fixtures/replay-messages.json.
 * Names are quoted as JSON.
 */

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

/** `source` is the recorded span it was matched to, as describeSpan writes it. */
export function inputMismatchMessage(kind: string, name: string, source: string): string {
  return `${kind} ${quoted(name)} has another input than the recorded ${source}`;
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
