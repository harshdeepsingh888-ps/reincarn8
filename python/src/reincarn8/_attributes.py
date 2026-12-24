"""Attribute names the SDK records itself (packages/sdk/src/attributes.ts)."""

TRUNCATED_FIELDS_ATTRIBUTE = "reincarn8.truncated_fields"
#: How many of a span's own attributes were left out, past MAX_SPAN_ATTRIBUTES.
DROPPED_ATTRIBUTES_ATTRIBUTE = "reincarn8.dropped_attributes"
#: A span's own attributes that are exported; later ones are dropped and counted.
#: The server takes 256 keys, and the SDK's own need room.
MAX_SPAN_ATTRIBUTES = 224
#: "set_output" when user code chose the span's output with span.set_output(); "iterator" or "async_iterable" when
#: the function returned a generator or an async generator, whose values are not recorded.
OUTPUT_SOURCE_ATTRIBUTE = "reincarn8.output.source"
#: Set on a span whose stream (a generator, an LLM stream) the consumer stopped reading before its end.
STREAM_INCOMPLETE_ATTRIBUTE = "reincarn8.stream.incomplete"

#: wrap_genai: a Gemini response as the caller received it, but for its candidates' content (the span's output).
GENAI_RESPONSE_ATTRIBUTE = "reincarn8.genai.response"
#: wrap_genai: a streamed call's chunks, whole.
GENAI_CHUNKS_ATTRIBUTE = "reincarn8.genai.chunks"

REPLAY_MODE_ATTRIBUTE = "reincarn8.replay.mode"
REPLAY_SOURCE_SPAN_ATTRIBUTE = "reincarn8.replay.source_span_id"
REPLAY_DIVERGENCE_ATTRIBUTE = "reincarn8.replay.divergence"
#: Why a "blocked" call of a replay did not run: "after_divergence" when the replay had already diverged (the call
#: itself may not differ). Without it, a blocked call is a tool kept from running live with new input.
REPLAY_BLOCKED_REASON_ATTRIBUTE = "reincarn8.replay.blocked_reason"
#: On the replay's root span only.
REPLAY_SOURCE_TRACE_ATTRIBUTE = "reincarn8.replay.source_trace_id"
REPLAY_FROM_SPAN_ATTRIBUTE = "reincarn8.replay.from_span_id"
