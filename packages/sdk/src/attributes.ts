/** Attribute listing the payload fields replaced by a truncation marker. */
export const TRUNCATED_FIELDS_ATTRIBUTE = "reincarn8.truncated_fields";
/** How many of a span's own attributes were left out, past MAX_SPAN_ATTRIBUTES. */
export const DROPPED_ATTRIBUTES_ATTRIBUTE = "reincarn8.dropped_attributes";
/**
 * A span's own attributes that are exported; later ones are dropped and
 * counted. The server takes 256 keys, and the SDK's own need room.
 */
export const MAX_SPAN_ATTRIBUTES = 224;
/**
 * Set when the span's output is not what its function returned. Replay
 * cannot serve such a span: the value the caller received was not recorded.
 *
 * - "set_output": user code chose the output with span.setOutput();
 * - "async_iterable", "iterator": the function returned something to
 *   iterate, such as a generator, whose values were not recorded. The span
 *   has no output (see UnrecordedIterable in serialize.ts).
 */
export const OUTPUT_SOURCE_ATTRIBUTE = "reincarn8.output.source";
/**
 * Set on the span of a stream whose reader stopped before its end: a
 * model's, or that of a tool that streams its result (traceTools).
 */
export const STREAM_INCOMPLETE_ATTRIBUTE = "reincarn8.stream.incomplete";

/**
 * wrapGenAI: a Gemini response as the client returned it, without its
 * candidates' content, which is the span's output. A replay puts the two
 * back together. With captureContent: false, only its ids, counts and
 * enums (see llm/genai.ts).
 */
export const GENAI_RESPONSE_ATTRIBUTE = "reincarn8.genai.response";
/**
 * wrapGenAI: every chunk of a streamed Gemini response, whole and in
 * order: a replay serves these, since a chat keeps each chunk as an entry
 * of its history.
 */
export const GENAI_CHUNKS_ATTRIBUTE = "reincarn8.genai.chunks";

/** Attributes the SDK puts on the spans of a replay. */
export const REPLAY_MODE_ATTRIBUTE = "reincarn8.replay.mode";
export const REPLAY_SOURCE_SPAN_ATTRIBUTE = "reincarn8.replay.source_span_id";
export const REPLAY_DIVERGENCE_ATTRIBUTE = "reincarn8.replay.divergence";
/**
 * Why a "blocked" call of a replay did not run: "after_divergence" when the
 * replay had already diverged (the call itself may not differ). Without it,
 * a blocked call is a tool kept from running live with new input.
 */
export const REPLAY_BLOCKED_REASON_ATTRIBUTE = "reincarn8.replay.blocked_reason";
/** On the replay's root span only. */
export const REPLAY_SOURCE_TRACE_ATTRIBUTE = "reincarn8.replay.source_trace_id";
export const REPLAY_FROM_SPAN_ATTRIBUTE = "reincarn8.replay.from_span_id";
