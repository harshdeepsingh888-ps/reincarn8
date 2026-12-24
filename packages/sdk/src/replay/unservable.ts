/**
 * Why a recorded call cannot be served, and so why r8.replay refuses a
 * replay that needs it (not_replayable). The same rule as the Python SDK's,
 * and as the server's, whose outline says it before a replay is run:
 * fixtures/contract/unservable.json holds the cases.
 */
import {
  GENAI_CHUNKS_ATTRIBUTE,
  GENAI_RESPONSE_ATTRIBUTE,
  OUTPUT_SOURCE_ATTRIBUTE,
  STREAM_INCOMPLETE_ATTRIBUTE,
  TRUNCATED_FIELDS_ATTRIBUTE,
} from "../attributes";
import { TRUNCATED_KEY } from "../serialize";
import type { JsonValue } from "../types";
import type { CassetteSpan } from "./types";

/** What the caller of a Gemini call received beside its output, a call that then failed included. */
const RECEIVED_ATTRIBUTES: readonly string[] = [GENAI_RESPONSE_ATTRIBUTE, GENAI_CHUNKS_ATTRIBUTE];
const OUTPUT_CUT = "its output was cut by maxPayloadBytes";
/** Why a span whose output is not what its function returned cannot be served, by OUTPUT_SOURCE_ATTRIBUTE. */
const NOT_RETURNED: ReadonlyMap<unknown, string> = new Map([
  ["set_output", "its output was set with span.setOutput(), so what the caller received was not recorded"],
  ["async_iterable", "it returned an async iterable, whose values were not recorded"],
  ["iterator", "it returned an iterator, whose values were not recorded"],
]);

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** Whether a recorded payload is the marker that stands in for one over the size limit. */
export function isTruncationMarker(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value) && value[TRUNCATED_KEY] === true;
}

/** Whether a recording holds any input or output: false when it was made with captureContent off. */
export function hasContent(spans: ReadonlyArray<Pick<CassetteSpan, "input" | "output">>): boolean {
  return spans.some((span) => hasOwn(span, "input") || hasOwn(span, "output"));
}

/**
 * Why the recording cannot stand in for the call, or undefined if it can.
 * For a span of any kind: replay: "cache" serves others than llm, tool and
 * retrieval. `contentCaptured` is hasContent of the whole recording.
 */
export function unservableReason(
  span: Pick<CassetteSpan, "kind" | "status" | "attributes" | "output">,
  contentCaptured: boolean,
): string | undefined {
  const notReturned = NOT_RETURNED.get(span.attributes[OUTPUT_SOURCE_ATTRIBUTE]);
  if (notReturned !== undefined) {
    return notReturned;
  }
  if (span.kind === "tool" && span.attributes[STREAM_INCOMPLETE_ATTRIBUTE] === true) {
    // Its output is the last value read, which the caller never took as
    // the result. A model's stream is served as far as it was read.
    return "its streamed result was cut short (the run stopped reading it), so what the caller got was not recorded";
  }
  const recordedCuts = span.attributes[TRUNCATED_FIELDS_ATTRIBUTE];
  const truncated: readonly unknown[] = Array.isArray(recordedCuts) ? recordedCuts : [];
  if (RECEIVED_ATTRIBUTES.some((key) => truncated.includes(key))) {
    return OUTPUT_CUT;
  }
  if (span.status === "error") {
    return undefined; // The recorded error is thrown again.
  }
  if (hasOwn(span, "output")) {
    return isTruncationMarker(span.output) || truncated.includes("output") ? OUTPUT_CUT : undefined;
  }
  // No output: the function returned undefined, unless nothing was captured.
  return contentCaptured ? undefined : "it was recorded with captureContent: false";
}
