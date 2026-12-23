"""Anthropic: messages.create and beta.messages.create (packages/sdk/src/llm/anthropic.ts)."""

from __future__ import annotations

import functools
import inspect
import json
from typing import Any

from .._json import canonical_json, dumps
from .._serialize import UNDEFINED, safe_getattr, to_json_value
from .._tracer import RecordingSpan
from ._common import (
    _WRAPPED_MARK,
    CACHE_CREATION_1H_TOKENS_ATTRIBUTE,
    CACHE_CREATION_5M_TOKENS_ATTRIBUTE,
    CACHE_CREATION_TOKENS_ATTRIBUTE,
    CACHE_READ_TOKENS_ATTRIBUTE,
    FINISH_REASONS_ATTRIBUTE,
    RESPONSE_ID_ATTRIBUTE,
    SERVICE_TIER_ATTRIBUTE,
    SPEED_ATTRIBUTE,
    as_list,
    as_record,
    patch_copies,
    patch_method,
    read_number,
    read_string,
    resource_at,
    trace_llm_call,
    trace_llm_call_async,
)
from ._recorded import (
    RecordedLlmCall,
    recorded_finish_reasons,
    recorded_id,
    recorded_model,
    recorded_number,
    recorded_string,
)

CACHE_READ_TOKENS = CACHE_READ_TOKENS_ATTRIBUTE
CACHE_CREATION_TOKENS = CACHE_CREATION_TOKENS_ATTRIBUTE
#: Reserved key on a recorded tool_use (server_tool_use, mcp_tool_use) block of a streamed
#: message: the input JSON text exactly as the model streamed it. `input` holds the parsed value,
#: which has lost the text's spacing, number forms (1.0) and key order; a replayed stream sends
#: this text again. Never handed to user code. Same key as the TypeScript SDK.
TOOL_INPUT_JSON_KEY = "reincarn8.input_json"

_TOOL_INPUT_BLOCKS = {"tool_use", "server_tool_use", "mcp_tool_use"}
#: usage.cache_creation keys, and the attributes they are recorded as.
_CACHE_CREATION_SPLIT = (
    ("ephemeral_5m_input_tokens", CACHE_CREATION_5M_TOKENS_ATTRIBUTE),
    ("ephemeral_1h_input_tokens", CACHE_CREATION_1H_TOKENS_ATTRIBUTE),
)


def _record_input_usage(span: RecordingSpan, usage: dict[str, Any]) -> None:
    tokens = read_number(usage, "input_tokens")
    cache_read = read_number(usage, "cache_read_input_tokens")
    cache_creation = read_number(usage, "cache_creation_input_tokens")
    if tokens is not None or cache_read is not None or cache_creation is not None:
        span.set_usage(input_tokens=(tokens or 0) + (cache_read or 0) + (cache_creation or 0))
    if cache_read is not None:
        span.set_sdk_attribute(CACHE_READ_TOKENS, cache_read)
    if cache_creation is not None:
        span.set_sdk_attribute(CACHE_CREATION_TOKENS, cache_creation)
    # The cache write split by how long the entries are kept: each part only when reported, 0 included.
    split = usage.get("cache_creation")
    if isinstance(split, dict):
        for key, attribute in _CACHE_CREATION_SPLIT:
            tokens = read_number(split, key)
            if tokens is not None:
                span.set_sdk_attribute(attribute, tokens)
    tier = read_string(usage, "service_tier")
    if tier is not None:
        span.set_sdk_attribute(SERVICE_TIER_ATTRIBUTE, tier)
    speed = read_string(usage, "speed")
    if speed is not None:
        span.set_sdk_attribute(SPEED_ATTRIBUTE, speed)


def _reported_fields(usage: dict[str, Any]) -> dict[str, Any]:
    """The fields of a message_delta's usage that it reports: a field it omits, or sends as null,
    keeps the value an earlier event gave it."""
    return {key: value for key, value in usage.items() if value is not None}


def _merge_usage(earlier: dict[str, Any] | None, delta: dict[str, Any]) -> dict[str, Any]:
    """A message_delta's usage merged over the usage so far: what it reports replaces, what it omits
    or sends as None is kept. cache_creation is merged the same way one level down, so a delta that
    reports only one of its TTL parts keeps the other."""
    merged = {**(earlier or {}), **_reported_fields(delta)}
    earlier_split = (earlier or {}).get("cache_creation")
    delta_split = delta.get("cache_creation")
    if isinstance(earlier_split, dict) and isinstance(delta_split, dict):
        merged["cache_creation"] = {**earlier_split, **_reported_fields(delta_split)}
    return merged


def _record_message_fields(span: RecordingSpan, message: dict[str, Any]) -> None:
    span.set_model(read_string(message, "model"))
    message_id = read_string(message, "id")
    if message_id is not None:
        span.set_sdk_attribute(RESPONSE_ID_ATTRIBUTE, message_id)


def _record_stop_reason(span: RecordingSpan, stop_reason: str | None) -> None:
    if stop_reason is not None:
        span.set_sdk_attribute(FINISH_REASONS_ATTRIBUTE, [stop_reason])


class _Accumulator:
    def __init__(self) -> None:
        self.blocks: dict[int, dict[str, Any]] = {}
        self.message: dict[str, Any] | None = None
        self.stop_reason: str | None = None
        self.input_usage: dict[str, Any] | None = None
        self.output_tokens: int | float | None = None

    def add(self, event: dict[str, Any]) -> None:
        event_type = read_string(event, "type")
        index = read_number(event, "index") or 0
        if event_type == "message_start":
            started = event.get("message")
            if isinstance(started, dict):
                self.message = started
                usage = started.get("usage")
                if isinstance(usage, dict):
                    self.input_usage = usage
                    tokens = read_number(usage, "output_tokens")
                    self.output_tokens = tokens if tokens is not None else self.output_tokens
        elif event_type == "content_block_start":
            block = event.get("content_block")
            if isinstance(block, dict):
                self.blocks[index] = {"block": dict(block), "partial_json": ""}
        elif event_type == "content_block_delta":
            state = self.blocks.get(index)
            delta = event.get("delta")
            if state is None or not isinstance(delta, dict):
                return
            block = state["block"]
            delta_type = read_string(delta, "type")
            if delta_type == "text_delta":
                block["text"] = (read_string(block, "text") or "") + (read_string(delta, "text") or "")
            elif delta_type == "input_json_delta":
                state["partial_json"] += read_string(delta, "partial_json") or ""
            elif delta_type == "thinking_delta":
                block["thinking"] = (read_string(block, "thinking") or "") + (read_string(delta, "thinking") or "")
            elif delta_type == "signature_delta":
                signature = read_string(delta, "signature")
                if signature is not None:
                    block["signature"] = signature
        elif event_type == "message_delta":
            delta = event.get("delta")
            if isinstance(delta, dict):
                self.stop_reason = read_string(delta, "stop_reason") or self.stop_reason
            usage = event.get("usage")
            if isinstance(usage, dict):
                tokens = read_number(usage, "output_tokens")
                self.output_tokens = tokens if tokens is not None else self.output_tokens
                self.input_usage = _merge_usage(self.input_usage, usage)

    def finish(self, span: RecordingSpan) -> BaseException | None:
        if self.message is not None:
            _record_message_fields(span, self.message)
        if self.input_usage is not None:
            _record_input_usage(span, self.input_usage)
        if self.output_tokens is not None:
            span.set_usage(output_tokens=self.output_tokens)
        _record_stop_reason(span, self.stop_reason)
        if self.message is None and not self.blocks:
            return None
        content = []
        for index in sorted(self.blocks):
            state = self.blocks[index]
            block = state["block"]
            if state["partial_json"]:
                try:
                    block["input"] = json.loads(state["partial_json"])
                except ValueError:
                    block["input"] = state["partial_json"]  # Cut off mid-stream: keep the raw text.
                block[TOOL_INPUT_JSON_KEY] = state["partial_json"]
            content.append(block)
        role = read_string(self.message, "role") if self.message is not None else None
        span.set_output({"role": role or "assistant", "content": content})
        return None


def _replay_usage(call: RecordedLlmCall) -> dict[str, Any]:
    cache_read = recorded_number(call, CACHE_READ_TOKENS)
    cache_creation = recorded_number(call, CACHE_CREATION_TOKENS)
    usage: dict[str, Any] = {
        "input_tokens": max(0, (call.input_tokens or 0) - (cache_read or 0) - (cache_creation or 0)),
        "output_tokens": call.output_tokens or 0,
    }
    if cache_creation is not None:
        usage["cache_creation_input_tokens"] = cache_creation
    if cache_read is not None:
        usage["cache_read_input_tokens"] = cache_read
    split = {
        key: tokens
        for key, attribute in _CACHE_CREATION_SPLIT
        if (tokens := recorded_number(call, attribute)) is not None
    }
    if split:
        usage["cache_creation"] = split
    tier = recorded_string(call, SERVICE_TIER_ATTRIBUTE)
    if tier is not None:
        usage["service_tier"] = tier
    speed = recorded_string(call, SPEED_ATTRIBUTE)
    if speed is not None:
        usage["speed"] = speed
    return usage


def _api_block(block: Any) -> Any:
    """A recorded content block as the API sent it, without the SDK's reserved key."""
    if isinstance(block, dict) and TOOL_INPUT_JSON_KEY in block:
        return {key: value for key, value in block.items() if key != TOOL_INPUT_JSON_KEY}
    return block


def _streamed_input_json(text: Any, input: Any) -> str | None:
    """The recorded tool-input JSON text, if it says what the recorded input says."""
    if not isinstance(text, str):
        return None
    try:
        parsed = json.loads(text)
    except ValueError:
        return text if text == input else None  # Cut off mid-stream: the input is that same text.
    from_text = to_json_value(parsed)
    recorded = to_json_value(input)
    if from_text is UNDEFINED or recorded is UNDEFINED:
        return None
    return text if canonical_json(from_text) == canonical_json(recorded) else None


class AnthropicAdapter:
    provider = "anthropic"

    def record_response(self, span: RecordingSpan, response: Any) -> BaseException | None:
        record = as_record(response)
        if record is None:
            if response is not None:
                span.set_output(response)
            return None
        _record_message_fields(span, record)
        usage = record.get("usage")
        if isinstance(usage, dict):
            _record_input_usage(span, usage)
            span.set_usage(output_tokens=read_number(usage, "output_tokens"))
        _record_stop_reason(span, read_string(record, "stop_reason"))
        span.set_output(
            {"role": read_string(record, "role") or "assistant", "content": record["content"]}
            if "content" in record
            else record
        )
        return None

    def create_stream_accumulator(self) -> _Accumulator:
        return _Accumulator()

    def replay_response(self, call: RecordedLlmCall, params: dict[str, Any] | None) -> dict[str, Any]:
        if isinstance(call.output, dict) and read_string(call.output, "type") == "message":
            return {**call.output, "content": [_api_block(block) for block in as_list(call.output.get("content"))]}
        recorded = call.output if isinstance(call.output, dict) else {}
        reasons = recorded_finish_reasons(call)
        return {
            "id": recorded_id(call, "msg_replay_"),
            "type": "message",
            "role": read_string(recorded, "role") or "assistant",
            "content": [_api_block(block) for block in as_list(recorded.get("content"))],
            "model": recorded_model(call, params),
            "stop_reason": reasons[0] if reasons else None,
            "stop_sequence": None,
            "usage": _replay_usage(call),
        }

    def replay_events(self, call: RecordedLlmCall, params: dict[str, Any] | None) -> list[dict[str, Any]]:
        recorded_blocks = as_list(call.output.get("content")) if isinstance(call.output, dict) else []
        message = self.replay_response(call, params)
        usage = message.get("usage") if isinstance(message.get("usage"), dict) else {}
        events: list[dict[str, Any]] = [{
            "type": "message_start",
            "message": {**message, "content": [], "stop_reason": None, "stop_sequence": None,
                        "usage": {**usage, "output_tokens": 0}},
        }]
        for index, block in enumerate(as_list(message.get("content"))):
            if not isinstance(block, dict):
                continue
            block_type = read_string(block, "type") or ""

            def delta(fields: dict[str, Any], index: int = index) -> None:
                events.append({"type": "content_block_delta", "index": index, "delta": fields})

            if block_type == "text":
                events.append({"type": "content_block_start", "index": index,
                               "content_block": {**block, "text": ""}})
                delta({"type": "text_delta", "text": read_string(block, "text") or ""})
            elif block_type == "thinking":
                start = {**block, "thinking": ""}
                signature = read_string(block, "signature")
                if signature is not None:
                    start["signature"] = ""
                events.append({"type": "content_block_start", "index": index, "content_block": start})
                delta({"type": "thinking_delta", "thinking": read_string(block, "thinking") or ""})
                if signature is not None:
                    delta({"type": "signature_delta", "signature": signature})
            elif block_type in _TOOL_INPUT_BLOCKS and "input" in block:
                events.append({"type": "content_block_start", "index": index,
                               "content_block": {**block, "input": {}}})
                recorded_block = recorded_blocks[index] if index < len(recorded_blocks) else None
                text = (
                    _streamed_input_json(recorded_block.get(TOOL_INPUT_JSON_KEY), block["input"])
                    if isinstance(recorded_block, dict)
                    else None
                )
                delta({"type": "input_json_delta",
                       "partial_json": text if text is not None else dumps(block["input"])})
            else:
                events.append({"type": "content_block_start", "index": index, "content_block": block})
            events.append({"type": "content_block_stop", "index": index})
        events.append({
            "type": "message_delta",
            "delta": {"stop_reason": message.get("stop_reason"), "stop_sequence": None},
            "usage": {"output_tokens": read_number(usage, "output_tokens") or 0},
        })
        events.append({"type": "message_stop"})
        return events

    #: Where the served classes come from: messages.create returns anthropic.types.Message and its events.
    types_module = "anthropic.types"
    message_type = "Message"
    event_type = "RawMessageStreamEvent"

    def build_response(self, data: dict[str, Any], params: dict[str, Any] | None, is_async: bool) -> Any:
        return _construct(self.types_module, self.message_type, data)

    def build_stream(self, events: list[dict[str, Any]], params: dict[str, Any] | None, is_async: bool) -> Any:
        from .._replay_llm import ReplayAsyncStream, ReplayStream

        items = [_construct(self.types_module, self.event_type, event) for event in events]
        return ReplayAsyncStream(items) if is_async else ReplayStream(items)


class AnthropicBetaAdapter(AnthropicAdapter):
    """beta.messages.create returns anthropic.types.beta.BetaMessage and its Beta events, live; served values are
    those classes too, so an isinstance check (Pydantic AI asserts BetaRawMessageStartEvent) holds in a replay."""

    types_module = "anthropic.types.beta"
    message_type = "BetaMessage"
    event_type = "BetaRawMessageStreamEvent"


def _construct(module: str, name: str, data: dict[str, Any]) -> Any:
    try:
        import importlib

        from anthropic._models import construct_type

        return construct_type(type_=getattr(importlib.import_module(module), name), value=data)
    except Exception:
        return data


ADAPTER = AnthropicAdapter()
BETA_ADAPTER = AnthropicBetaAdapter()


def _patch_stream(resource: Any, adapter: AnthropicAdapter, reincarn8: Any) -> None:
    """Records messages.stream() (and beta.messages.stream()), sync and async. The helper never calls create: its
    MessageStreamManager sends the request itself when entered. The manager is built by the SDK as usual, so the
    helper's own behaviour (text_stream, get_final_message, output_format) is unchanged; only the request it sends
    is swapped for a traced one, whose input is stream()'s arguments with stream=True, as create's would be.
    Served, it is a stream of the recorded events, which the SDK's MessageStream reads as it reads the live one."""
    if resource is None:
        return
    original = safe_getattr(resource, "stream")
    if not callable(original) or getattr(original, _WRAPPED_MARK, False):
        return

    @functools.wraps(original)
    def traced_stream(*args: Any, **kwargs: Any) -> Any:
        manager = original(*args, **kwargs)
        name = next((key for key in vars(manager) if key.endswith("__api_request")), None) if hasattr(
            manager, "__dict__") else None
        if name is None:
            return manager  # an SDK whose manager is shaped otherwise: left untraced rather than broken
        request = getattr(manager, name)
        params = {**kwargs, "stream": True}
        if inspect.isawaitable(request):
            setattr(manager, name, _traced_async_request(adapter, request, params, reincarn8))
        elif callable(request):
            setattr(manager, name, lambda: trace_llm_call(adapter, lambda **_: request(), (), params, reincarn8))
        return manager

    setattr(traced_stream, _WRAPPED_MARK, True)
    try:
        resource.stream = traced_stream
    except Exception:
        pass  # an unexpected client shape: leave it untraced rather than break it


async def _traced_async_request(adapter: AnthropicAdapter, request: Any, params: dict[str, Any], reincarn8: Any) -> Any:
    """The async manager awaits a request the SDK created up front; served, it never runs, so it is closed."""
    sent = False

    async def send(**_: Any) -> Any:
        nonlocal sent
        sent = True
        return await request

    try:
        return await trace_llm_call_async(adapter, send, (), params, reincarn8)
    finally:
        if not sent and inspect.iscoroutine(request):
            request.close()


def wrap_anthropic(client: Any, reincarn8: Any = None) -> Any:
    """Records messages.create and messages.stream() (and their beta.messages twins) calls of an Anthropic or
    AsyncAnthropic client as llm spans. Copies from with_options() and copy() are wrapped too. Returns the same
    client."""
    messages, beta = resource_at(client, ("messages",)), resource_at(client, ("beta", "messages"))
    patch_method(messages, "create", ADAPTER, reincarn8)
    patch_method(beta, "create", BETA_ADAPTER, reincarn8)
    _patch_stream(messages, ADAPTER, reincarn8)
    _patch_stream(beta, BETA_ADAPTER, reincarn8)
    patch_copies(client, lambda copy: wrap_anthropic(copy, reincarn8))
    return client
