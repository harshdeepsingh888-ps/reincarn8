/**
 * Why a replay cannot serve a recorded call, said before the replay is run.
 * The same rule as the SDKs', which refuse such a replay with
 * not_replayable (the TypeScript SDK's replay/unservable.ts, the Python
 * SDK's replay session): fixtures/contract/unservable.json holds the cases,
 * with each one's wording.
 *
 * The outline does not know which SDK recorded a trace, so where a reason
 * names an option of the SDK, it names it as both spell it.
 */

import type { JsonObject, JsonValue } from "../../shared/json";
import type { SpanKind, SpanStatus } from "./types";

const OUTPUT_SOURCE_ATTRIBUTE = "reincarn8.output.source";
const STREAM_INCOMPLETE_ATTRIBUTE = "reincarn8.stream.incomplete";
const TRUNCATED_FIELDS_ATTRIBUTE = "reincarn8.truncated_fields";
const TRUNCATED_KEY = "reincarn8.truncated";

/** The attributes the rule reads: all the outline's query needs of a span's. */
export const REPLAY_ATTRIBUTES: readonly string[] = [
  OUTPUT_SOURCE_ATTRIBUTE,
  STREAM_INCOMPLETE_ATTRIBUTE,
  TRUNCATED_FIELDS_ATTRIBUTE,
];

/** What the caller of a Gemini call received beside its output, a call that then failed included. */
const RECEIVED_ATTRIBUTES: readonly string[] = ["reincarn8.genai.response", "reincarn8.genai.chunks"];
const OUTPUT_CUT = "its output was cut by maxPayloadBytes / max_payload_bytes";
/** Why a span whose output is not what its function returned cannot be served, by OUTPUT_SOURCE_ATTRIBUTE. */
const NOT_RETURNED: ReadonlyMap<unknown, string> = new Map([
  [
    "set_output",
    "its output was set with span.setOutput() / span.set_output(), so what the caller received was not recorded",
  ],
  ["async_iterable", "it returned an async iterable, whose values were not recorded"],
  ["iterator", "it returned an iterator, whose values were not recorded"],
]);

export interface RecordedCall {
  kind: SpanKind;
  status: SpanStatus;
  /** At least the REPLAY_ATTRIBUTES it has. */
  attributes: JsonObject;
  /**
   * Absent: not recorded. The outline does not read outputs, so it passes
   * null for a recorded one: a cut output is then known by
   * TRUNCATED_FIELDS_ATTRIBUTE alone, which both SDKs write beside every
   * truncation marker.
   */
  output?: JsonValue;
}

function isTruncationMarker(value: JsonValue | undefined): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && value[TRUNCATED_KEY] === true;
}

/**
 * Why the recording cannot stand in for the call, or null if it can. For a
 * span of any kind: the SDKs serve llm, tool and retrieval spans, and any
 * other that sets replay: "cache". `contentCaptured`: whether any span of
 * the trace has an input or output.
 */
export function unservableReason(span: RecordedCall, contentCaptured: boolean): string | null {
  const notReturned = NOT_RETURNED.get(span.attributes[OUTPUT_SOURCE_ATTRIBUTE]);
  if (notReturned !== undefined) {
    return notReturned;
  }
  if (span.kind === "tool" && span.attributes[STREAM_INCOMPLETE_ATTRIBUTE] === true) {
    return "its streamed result was cut short (the run stopped reading it), so what the caller got was not recorded";
  }
  const recordedCuts = span.attributes[TRUNCATED_FIELDS_ATTRIBUTE];
  const truncated: readonly JsonValue[] = Array.isArray(recordedCuts) ? recordedCuts : [];
  if (RECEIVED_ATTRIBUTES.some((key) => truncated.includes(key))) {
    return OUTPUT_CUT;
  }
  if (span.status === "error") {
    return null; // The recorded error is thrown again.
  }
  if (Object.hasOwn(span, "output")) {
    return isTruncationMarker(span.output) || truncated.includes("output") ? OUTPUT_CUT : null;
  }
  // No output: the call returned nothing, unless nothing was captured.
  return contentCaptured ? null : "it was recorded with captureContent: false / capture_content=False";
}
