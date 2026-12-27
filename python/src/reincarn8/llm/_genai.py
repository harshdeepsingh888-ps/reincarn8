"""wrap_genai: the Gemini calls of a google-genai Client as llm spans, and a replay that serves them
(packages/sdk/src/llm/genai.ts; both SDKs pass fixtures/contract/genai-calls.json and genai-cost.json).

Read against google-genai 3.12. A span records the request as the API's camelCase JSON, so that a cassette replays
in either SDK. Nothing here imports google.genai until a wrapped call needs one of its types (a replay rebuilding a
response or an error, the client's own rule for automatic function calling), and the wrapped client has imported
it by then.

Where the Python client differs from @google/genai:
- Automatic function calling runs plain Python callables (and, on the async client, MCP sessions). One
  generate_content call then makes a request per round trip and returns the last one's response, with that round
  trip's usage only: the span says so (reincarn8.genai.usage_scope). A Chat runs its tools itself, calling
  generate_content once per round trip, so a chat gives a span per round trip.
- A stream with automatic function calling yields no chunk for the tools' results; a round trip ends where the
  chunks' automatic_function_calling_history grows, or failing that where the response id changes.
- generate_content without disabled automatic function calling returns automatic_function_calling_history=[] even
  when no tool ran. That empty list is left out of the recording, as the API's JSON has none, and put back by a
  replay by the client's own rule.
- The sync generate_content_stream sends its request at the first next(), and the async one at the first
  __anext__ after it is awaited: the span starts then.
"""

from __future__ import annotations

import ast
import base64
import copy
import datetime as dt
import enum
import functools
import inspect
import json
import re
import typing
from collections.abc import AsyncIterator, Callable, Iterator
from typing import Any

from .._attributes import GENAI_CHUNKS_ATTRIBUTE, GENAI_RESPONSE_ATTRIBUTE
from .._mask import Mask
from .._replay_session import RecordedCallError, replayed_error
from .._serialize import TRUNCATED_KEY, UNDEFINED, http_status, safe_getattr, to_json_value
from .._tracer import RecordingSpan, StartSpanRequest, Tracer
from ._common import (
    _WRAPPED_MARK,
    CACHE_READ_TOKENS_ATTRIBUTE,
    FINISH_REASONS_ATTRIBUTE,
    RESPONSE_ID_ATTRIBUTE,
    SERVICE_TIER_ATTRIBUTE,
    STREAM_INCOMPLETE_ATTRIBUTE,
    _resolve_tracer,
)
from ._recorded import RecordedLlmCall, recorded_finish_reasons, recorded_id, recorded_number

OPERATION = "generate_content"
OPERATION_NAME_ATTRIBUTE = "gen_ai.operation.name"
#: Set when the client runs the tools itself (automatic function calling): one call, several requests.
AFC_ATTRIBUTE = "reincarn8.genai.afc"
#: "last_round_trip": the span's usage is the last request's, as the client returns it. Not on a served span.
USAGE_SCOPE_ATTRIBUTE = "reincarn8.genai.usage_scope"
GEMINI_API = "gcp.gemini"
VERTEX_AI = "gcp.vertex_ai"
#: A tool the client runs itself, in the recorded config: what it does is not request data.
CALLABLE_TOOL: dict[str, Any] = {"callableTool": True}
#: Config fields that are no request data: the client's own HTTP options.
_NOT_REQUEST_DATA = frozenset({"http_options", "httpOptions"})
_SCHEMA_KEYS = frozenset({"response_schema", "responseSchema"})
_JSON_SCHEMA_KEYS = ("response_json_schema", "responseJsonSchema")
#: The recorded error types a replay raises as google-genai's own APIError classes: the Python client's, and
#: @google/genai's ApiError, for a cassette recorded in TypeScript.
_API_ERROR_TYPES = frozenset({"APIError", "ClientError", "ServerError", "ApiError"})
#: str(APIError): "<code> <status>. <the response body>".
_API_ERROR_TEXT = re.compile(r"^\d{3} ([A-Z_]+|None)\. (.*)$", re.DOTALL)
#: Vertex AI says how it billed a call in trafficType; the tiers whose price is not the standard one.
TRAFFIC_TIERS = {
    "ON_DEMAND_PRIORITY": "priority",
    "ON_DEMAND_FLEX": "flex",
    "ON_DEMAND_OFFPEAK": "offpeak",
    "PROVISIONED_THROUGHPUT": "provisioned_throughput",
}


class PromptBlocked(Exception):
    """The span error of a call whose prompt the API blocked: the call itself returned the response."""


# -- JSON -------------------------------------------------------------------


def _is_model(value: Any) -> bool:
    return not isinstance(value, type) and callable(safe_getattr(value, "model_dump"))


def _time(value: dt.datetime) -> str:
    if value.tzinfo is None:
        return value.isoformat()
    # As the API writes them (Vertex AI's createTime), which pydantic's JSON mode shortens.
    return value.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def to_json(value: Any, exclude: set[str] | None = None) -> Any:
    """A google-genai object, or a value holding some, as the API's camelCase JSON: bytes in standard base64
    (pydantic's JSON mode writes the URL-safe alphabet), enums as their values, times as the API writes them.
    A value with no JSON form is left as it is, for the span's serializer."""
    if _is_model(value):
        try:
            dumped = value.model_dump(mode="python", by_alias=True, exclude_none=True, exclude=exclude, warnings=False)
        except Exception:
            return value
        return to_json(dumped)
    if isinstance(value, enum.Enum):
        return to_json(value.value)
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, dict):
        return {str(key): to_json(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [to_json(item) for item in value]
    if isinstance(value, (bytes, bytearray)):
        return base64.b64encode(bytes(value)).decode("ascii")
    if isinstance(value, dt.datetime):
        return _time(value)
    if isinstance(value, dt.date):
        return value.isoformat()
    return value


def _camel_name(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(word[:1].upper() + word[1:] for word in rest)


def _model_in(annotation: Any) -> Any:
    """The one google-genai model class a field holds (in a list, an Optional), or None."""
    found: list[Any] = []

    def visit(tp: Any) -> None:
        if isinstance(tp, type) and hasattr(tp, "model_fields"):
            found.append(tp)
            return
        for arg in typing.get_args(tp):
            visit(arg)

    visit(annotation)
    return found[0] if len(found) == 1 else None


def _camel(value: Any, model: Any) -> Any:
    """A dict given for a google-genai model, as JSON with the API's names; the values as given (a free-form
    field, a schema's properties or a function's arguments, keeps its keys)."""
    if isinstance(value, dict) and model is not None:
        fields = model.model_fields
        aliases = {field.alias or _camel_name(name): name for name, field in fields.items()}
        out: dict[str, Any] = {}
        for key, item in value.items():
            name = key if key in fields else aliases.get(key)
            if name is None:
                out[str(key)] = to_json(item)
                continue
            field = fields[name]
            out[field.alias or _camel_name(name)] = _camel(item, _model_in(field.annotation))
        return out
    if isinstance(value, (list, tuple)) and model is not None:
        return [_camel(item, model) for item in value]
    return to_json(value)


# -- the request --------------------------------------------------------------


def _is_mcp_session(tool: Any) -> bool:
    cls = type(tool)
    return cls.__name__ == "ClientSession" and cls.__module__.startswith("mcp")


def _is_callable_tool(tool: Any, is_async: bool) -> bool:
    """A tool the client runs itself: a Python callable, or on the async client an MCP session."""
    if _is_model(tool) or isinstance(tool, dict):
        return False
    return callable(tool) or (is_async and _is_mcp_session(tool))


def _field(config: Any, *names: str) -> Any:
    for name in names:
        value = config.get(name) if isinstance(config, dict) else safe_getattr(config, name)
        if value is not None and value is not UNDEFINED:
            return value
    return None


def _recorded_tools(tools: Any, tool_model: Any) -> Any:
    if not isinstance(tools, (list, tuple)):
        return to_json(tools)
    return [
        dict(CALLABLE_TOOL) if _is_callable_tool(tool, True) else _camel(tool, tool_model) if isinstance(tool, dict)
        else to_json(tool)
        for tool in tools
    ]


def _recorded_schema(schema: Any, api_client: Any) -> Any:
    """response_schema as the request carries it: a dict as given (the client sends it as an OpenAPI schema),
    anything else (a pydantic class, a list[...] type, an Enum) through the client's own t_schema."""
    if isinstance(schema, dict) or _is_model(schema):
        return to_json(schema)
    try:
        from google.genai import _transformers

        return to_json(_transformers.t_schema(api_client, schema))
    except Exception:
        json_schema = safe_getattr(schema, "model_json_schema")
        if callable(json_schema):
            try:
                return to_json(json_schema())
            except Exception:
                pass
        return getattr(schema, "__name__", None) or str(schema)


def _recorded_config(config: Any, api_client: Any) -> Any:
    """The request's config: without the client's HTTP options, each tool the client runs itself as
    { callableTool: true }. A config object is dumped with the API's names; a dict keeps its values as given."""
    try:
        from google.genai import types

        config_model: Any = types.GenerateContentConfig
        tool_model: Any = types.Tool
    except Exception:
        config_model = tool_model = None
    if isinstance(config, dict):
        recorded: dict[str, Any] = {}
        for key, value in config.items():
            if key in _NOT_REQUEST_DATA:
                continue
            if key == "tools":
                recorded["tools"] = _recorded_tools(value, tool_model)
            elif key in _SCHEMA_KEYS:
                recorded["responseSchema"] = _recorded_schema(value, api_client)
            else:
                recorded.update(_camel({key: value}, config_model))
        return recorded
    if not _is_model(config):
        return to_json(config)
    recorded = to_json(config, exclude={"tools", "http_options", "response_schema"})
    if not isinstance(recorded, dict):
        return recorded
    tools = _field(config, "tools")
    if tools is not None:
        recorded["tools"] = _recorded_tools(tools, tool_model)
    schema = _field(config, "response_schema")
    if schema is not None:
        recorded["responseSchema"] = _recorded_schema(schema, api_client)
    return recorded


def _recorded_contents(contents: Any) -> Any:
    """The request's contents, as the API's JSON: a dict given for a Content (it has parts or a role) or a Part
    gets the API's names, as a config dict does; a string stays a string."""
    try:
        from google.genai import types

        content_model: Any = types.Content
        part_model: Any = types.Part
    except Exception:
        return to_json(contents)

    def one(item: Any) -> Any:
        if isinstance(item, dict):
            return _camel(item, content_model if "parts" in item or "role" in item else part_model)
        return to_json(item)

    return [one(item) for item in contents] if isinstance(contents, (list, tuple)) else one(contents)


def _plain_model(model: Any) -> str | None:
    if not isinstance(model, str):
        return None
    return model[len("models/"):] if model.startswith("models/") else model


def _afc_off_by_config(config: Any, is_async: bool, vertexai: bool) -> bool:
    """Whether the client keeps automatic function calling off for this config: the client's own rule, or the
    same rule written out where its helpers are missing."""
    try:
        from google.genai import _extra_utils

        if _extra_utils.should_disable_afc(config):
            return True
        if is_async:
            return bool(_extra_utils.find_afc_incompatible_tool_indexes(config, is_agent_platform=vertexai))
        return bool(_extra_utils.find_afc_incompatible_tool_indexes(config))
    except Exception:
        pass
    afc = _field(config, "automatic_function_calling", "automaticFunctionCalling")
    if _field(afc, "disable") is True:
        return True
    remote = _field(afc, "maximum_remote_calls", "maximumRemoteCalls")
    if isinstance(remote, (int, float)) and not isinstance(remote, bool) and remote <= 0:
        return True
    for tool in _field(config, "tools") or []:
        if _field(tool, "function_declarations", "functionDeclarations"):
            return True
        if (not vertexai or not is_async) and _field(tool, "mcp_servers", "mcpServers"):
            return True
    return False


def uses_automatic_function_calling(config: Any, is_async: bool, vertexai: bool) -> bool:
    """Whether the client runs this call's tools itself, as generate_content decides."""
    if config is None:
        return False
    tools = _field(config, "tools")
    if not isinstance(tools, (list, tuple)) or not any(_is_callable_tool(tool, is_async) for tool in tools):
        return False
    try:
        return not _afc_off_by_config(config, is_async, vertexai)
    except Exception:
        return False


def live_history_is_empty_list(config: Any, is_async: bool, vertexai: bool) -> bool:
    """Whether generate_content, run live, gives a response automatic_function_calling_history=[] when no tool
    ran: whenever automatic function calling is not off and ignore_call_history is not set."""
    try:
        if _afc_off_by_config(config, is_async, vertexai):
            return False
        try:
            from google.genai import _extra_utils

            return bool(_extra_utils.should_append_afc_history(config))
        except Exception:
            afc = _field(config, "automatic_function_calling", "automaticFunctionCalling")
            return _field(afc, "ignore_call_history", "ignoreCallHistory") is not True
    except Exception:
        return False


# -- the response -------------------------------------------------------------


def _number(source: Any, key: str) -> int | float | None:
    value = source.get(key) if isinstance(source, dict) else None
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _string(source: Any, key: str) -> str | None:
    value = source.get(key) if isinstance(source, dict) else None
    return value if isinstance(value, str) else None


def response_fields(response: Any) -> dict[str, Any] | None:
    """A response, or a chunk, as the API's JSON: what the caller got, but for the HTTP headers (the object
    that held them is kept) and `parsed`, which the client computes from the request's schema."""
    record = to_json(response, exclude={"parsed"}) if _is_model(response) else to_json(response)
    if not isinstance(record, dict):
        return None
    record.pop("parsed", None)
    if record.get("sdkHttpResponse") is not None:
        record["sdkHttpResponse"] = {"headers": {}}
    if record.get("automaticFunctionCallingHistory") == []:
        # The client sets it on every call that did not turn automatic function calling off; the API's JSON
        # has none. A replay puts it back.
        del record["automaticFunctionCallingHistory"]
    # The client keeps this one, for a response it merged from several requests, in an attribute model_dump
    # leaves out.
    usage = safe_getattr(response, "usage_metadata")
    initial = safe_getattr(usage, "_initial_prompt_token_count") if usage is not None else None
    prompt = _number(record.get("usageMetadata"), "promptTokenCount")
    if isinstance(initial, int) and not isinstance(initial, bool) and initial != prompt:
        record["initialPromptTokenCount"] = initial
    return record


def _candidates(response: dict[str, Any]) -> list[Any]:
    candidates = response.get("candidates")
    return candidates if isinstance(candidates, list) else []


def candidates_output(candidates: list[Any]) -> Any:
    """The candidates' content, as the span's output: the one candidate's, or one per candidate."""
    contents = [candidate.get("content") if isinstance(candidate, dict) else None for candidate in candidates]
    return contents[0] if len(contents) == 1 else contents


def without_content(response: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(response.get("candidates"), list):
        return response
    candidates = [
        {key: value for key, value in candidate.items() if key != "content"} if isinstance(candidate, dict)
        else candidate
        for candidate in response["candidates"]
    ]
    return {**response, "candidates": candidates}


def _pick(source: Any, keys: tuple[str, ...]) -> dict[str, Any]:
    if not isinstance(source, dict):
        return {}
    return {key: source[key] for key in keys if source.get(key) is not None}


def response_metadata(response: dict[str, Any]) -> dict[str, Any]:
    """What is recorded of a response with capture_content=False: its ids, counts and enums. A list of what to
    keep, so that a field a later API version adds is left out."""
    metadata = _pick(response, ("responseId", "modelVersion", "createTime", "usageMetadata", "initialPromptTokenCount"))
    if isinstance(response.get("candidates"), list):
        metadata["candidates"] = [
            _pick(candidate, ("index", "finishReason", "safetyRatings")) for candidate in response["candidates"]
        ]
    if isinstance(response.get("promptFeedback"), dict):
        metadata["promptFeedback"] = _pick(response["promptFeedback"], ("blockReason", "safetyRatings"))
    return metadata


def _sum(*counts: int | float | None) -> int | float | None:
    known = [count for count in counts if count is not None]
    return sum(known) if known else None


def record_usage(span: RecordingSpan, usage: Any) -> None:
    """The tokens as they are billed: promptTokenCount already includes the cached ones; what built-in tools
    returned is input too; thinking is billed as output."""
    if not isinstance(usage, dict):
        return
    span.set_usage(
        input_tokens=_sum(_number(usage, "promptTokenCount"), _number(usage, "toolUsePromptTokenCount")),
        output_tokens=_sum(_number(usage, "candidatesTokenCount"), _number(usage, "thoughtsTokenCount")),
    )
    cached = _number(usage, "cachedContentTokenCount")
    if cached is not None:
        span.set_sdk_attribute(CACHE_READ_TOKENS_ATTRIBUTE, cached)
    tier = _string(usage, "serviceTier")
    tier = tier.lower() if tier is not None else None
    # "unspecified" is the standard tier, by another name.
    if tier is None or tier == "unspecified":
        tier = TRAFFIC_TIERS.get(_string(usage, "trafficType") or "")
    if tier is not None and tier != "auto":
        span.set_sdk_attribute(SERVICE_TIER_ATTRIBUTE, tier)


def prompt_blocked(response: dict[str, Any]) -> PromptBlocked | None:
    """The failure a response reports when the API answered nothing because it blocked the prompt."""
    reason = _string(response.get("promptFeedback"), "blockReason")
    if reason is None or _candidates(response):
        return None
    return PromptBlocked(f"The prompt was blocked: {reason}")


def record_fields(span: RecordingSpan, response: dict[str, Any]) -> PromptBlocked | None:
    span.set_model(_plain_model(response.get("modelVersion")))
    record_usage(span, response.get("usageMetadata"))
    response_id = _string(response, "responseId")
    if response_id is not None:
        span.set_sdk_attribute(RESPONSE_ID_ATTRIBUTE, response_id)
    candidates = _candidates(response)
    reasons = [reason for reason in (_string(c, "finishReason") for c in candidates) if reason is not None]
    if reasons:
        span.set_sdk_attribute(FINISH_REASONS_ATTRIBUTE, reasons)
    if candidates:
        output = candidates_output(candidates)
        if output is not None:
            span.set_output(output)
    span.set_content_attribute(GENAI_RESPONSE_ATTRIBUTE, without_content(response), response_metadata(response))
    return prompt_blocked(response)


# -- a streamed response ------------------------------------------------------


def _is_plain_text(part: Any) -> bool:
    """Text and nothing else (a part with a thoughtSignature must stay as it came)."""
    return isinstance(part, dict) and isinstance(part.get("text"), str) and all(k in ("text", "thought") for k in part)


def _append_parts(parts: list[Any], added: list[Any]) -> None:
    """Adds parts to a content's: text goes on the text before it, thought on thought."""
    for part in added:
        last = parts[-1] if parts else None
        same_kind = _is_plain_text(last) and (part.get("thought") is True) == (last.get("thought") is True)
        if _is_plain_text(part) and same_kind:
            last["text"] += part["text"]
        else:
            parts.append(dict(part) if isinstance(part, dict) else part)


def _mask_split_texts(contents: list[Any], mask: Mask, path: tuple[str, ...]) -> None:
    """Hides what a stream split over the texts of several parts, which a mask, given one text at a time, would
    miss: `contents` is a stream's chunks, or a request whose history holds them, as a chat's does. Each run of
    texts of one role is masked as one. If that hides more than masking each did, the result is dealt out over the
    same parts, so that a replay's chunks make the same history. Changes the parts in place."""
    runs: list[list[dict[str, Any]]] = [[]]
    kind: tuple[Any, bool] | None = None
    role: Any = None
    for content in contents:
        if not isinstance(content, dict):
            continue
        role = content.get("role") or role
        parts = content.get("parts")
        for part in parts if isinstance(parts, list) else []:
            text = part.get("text") if isinstance(part, dict) else None
            if text == "":
                continue
            part_kind = (role, part.get("thought") is True) if isinstance(text, str) else None
            if part_kind != kind:
                runs.append([])
                kind = part_kind
            if part_kind is not None:
                runs[-1].append(part)
    for run in runs:
        texts = [part["text"] for part in run]
        masked = mask("".join(texts), path)
        if len(run) < 2 or masked == "".join(mask(text, path) for text in texts):
            continue
        start = end = 0
        for index, part in enumerate(run):
            end += len(texts[index])
            after = len(run) - 1 - index
            # No part is left empty: a chat drops a turn that has an empty one.
            stop = len(masked) if after == 0 else max(start + 1, min(end, len(masked) - after))
            part["text"] = masked[start:stop]
            start = stop


class MergedResponse:
    """One response merged from a stream's chunks: contents joined, of every other field the last value sent."""

    def __init__(self) -> None:
        self.fields: dict[str, Any] = {}
        self.candidates: dict[int, dict[str, Any]] = {}

    def add(self, chunk: dict[str, Any]) -> None:
        for key, value in chunk.items():
            if key != "candidates" and value is not None:
                self.fields[key] = value
        for position, candidate in enumerate(_candidates(chunk)):
            if isinstance(candidate, dict):
                index = candidate.get("index")
                self._add_candidate(index if type(index) is int else position, candidate)

    def _add_candidate(self, index: int, added: dict[str, Any]) -> None:
        candidate = self.candidates.setdefault(index, {})
        content = added.get("content")
        if isinstance(content, dict):
            merged = candidate.get("content")
            merged = merged if isinstance(merged, dict) else {}
            merged.update({key: value for key, value in content.items() if key != "parts"})
            parts = content.get("parts")
            if isinstance(parts, list):
                joined = merged.get("parts") if isinstance(merged.get("parts"), list) else []
                _append_parts(joined, parts)
                merged["parts"] = joined
            candidate["content"] = merged
        candidate.update({key: value for key, value in added.items() if key != "content"})

    def response(self) -> dict[str, Any]:
        if not self.candidates:
            return dict(self.fields)
        return {**self.fields, "candidates": [self.candidates[index] for index in sorted(self.candidates)]}


class StreamRecorder:
    """A stream's chunks, copied as they are yielded, and the response of its last round trip. With automatic
    function calling, a round trip ends where the chunks' automatic_function_calling_history grows (the client
    extends it, one round trip at a time, after each), or, while no chunk has carried one (ignore_call_history),
    where the response id changes. Without, the stream is one round trip: an automatic continuation's next
    request has a response id of its own, and its chunks go on the same answer."""

    def __init__(self, afc: bool = False) -> None:
        self.afc = afc
        self.chunks: list[dict[str, Any]] = []
        self.merged = MergedResponse()
        self.history: int | None = None
        self.seen_history = False
        self.response_id: str | None = None

    def add(self, chunk: Any) -> None:
        history = safe_getattr(chunk, "automatic_function_calling_history")
        length = len(history) if isinstance(history, list) else 0
        # Copied now: later chunks share the history list, which the client extends after they are yielded.
        record = response_fields(chunk)
        if record is None:
            return
        self.chunks.append(record)
        response_id = _string(record, "responseId")
        new_id = response_id is not None and self.response_id is not None and response_id != self.response_id
        if self.history is not None and (length != self.history or (self.afc and not self.seen_history and new_id)):
            # The next request's reply: the span describes the last one, as generate_content returns it.
            self.merged = MergedResponse()
        self.history = length
        self.seen_history = self.seen_history or length > 0
        if response_id is not None:
            self.response_id = response_id
        self.merged.add(record)

    def finish(self, span: RecordingSpan) -> PromptBlocked | None:
        failure = record_fields(span, self.merged.response())
        mask = span.tracer.config.mask
        if mask is not None:
            contents = [candidate.get("content") for chunk in self.chunks for candidate in _candidates(chunk)[:1]]
            _mask_split_texts(contents, mask, ("candidates", "content", "parts", "text"))
        span.set_content_attribute(GENAI_CHUNKS_ATTRIBUTE, self.chunks)
        return failure


class _StreamSpan:
    """Ends a stream's span once: when it ends, fails, or is closed before the end."""

    def __init__(self, span: RecordingSpan, tracer: Tracer, afc: bool) -> None:
        self.span = span
        self.tracer = tracer
        self.recorder = StreamRecorder(afc)
        self.finished = False

    def add(self, chunk: Any) -> None:
        try:
            self.recorder.add(chunk)
        except Exception as error:
            self.tracer.report("internal", "Could not read a streamed Gemini chunk", error)

    def finish(self, error: BaseException | None, incomplete: bool) -> None:
        if self.finished:
            return
        self.finished = True
        failure: BaseException | None = None
        try:
            failure = self.recorder.finish(self.span)
            if incomplete:
                self.span.set_sdk_attribute(STREAM_INCOMPLETE_ATTRIBUTE, True)
        except Exception as problem:
            self.tracer.report("internal", "Could not read a streamed Gemini response", problem)
        if error is not None:
            self.span.end(False, error=error)
        elif failure is not None:
            self.span.end(False, error=failure)
        else:
            self.span.end(True, UNDEFINED)


# -- the replay ---------------------------------------------------------------


def _is_cut(value: Any) -> bool:
    return isinstance(value, dict) and value.get(TRUNCATED_KEY) is True


def recorded_call(span: dict[str, Any]) -> RecordedLlmCall:
    usage = span.get("usage") or {}
    return RecordedLlmCall(
        span_id=span["spanId"],
        output=copy.deepcopy(span.get("output")),
        model=span.get("model"),
        start_time=span.get("startTime", ""),
        attributes=span.get("attributes") or {},
        input_tokens=usage.get("inputTokens", span.get("inputTokens")),
        output_tokens=usage.get("outputTokens", span.get("outputTokens")),
    )


def whole_response(call: RecordedLlmCall) -> dict[str, Any] | None:
    """The response of a recorded call, whole. Without its attribute (a span of another tool), as much of it as
    the span has; None when its output is not a candidate's content either."""
    stored = call.attributes.get(GENAI_RESPONSE_ATTRIBUTE)
    if isinstance(stored, dict) and not _is_cut(stored):
        response = copy.deepcopy(stored)
        if isinstance(response.get("candidates"), list):
            candidates = response["candidates"]
            contents = [call.output] if len(candidates) == 1 else (call.output if isinstance(call.output, list) else [])
            response["candidates"] = [
                {"content": contents[index], **candidate}
                if isinstance(candidate, dict) and index < len(contents) and isinstance(contents[index], dict)
                else candidate
                for index, candidate in enumerate(candidates)
            ]
        return response
    contents = call.output if isinstance(call.output, list) else [call.output]
    if not contents or not all(isinstance(c, dict) and isinstance(c.get("parts"), list) for c in contents):
        return None
    reasons = recorded_finish_reasons(call)
    input_tokens = call.input_tokens or 0
    output_tokens = call.output_tokens or 0
    usage: dict[str, Any] = {
        "promptTokenCount": input_tokens,
        "candidatesTokenCount": output_tokens,
        "totalTokenCount": input_tokens + output_tokens,
    }
    cached = recorded_number(call, CACHE_READ_TOKENS_ATTRIBUTE)
    if cached is not None:
        usage["cachedContentTokenCount"] = cached
    response: dict[str, Any] = {
        "sdkHttpResponse": {"headers": {}},
        "candidates": [
            {"content": content, "finishReason": reasons[index] if index < len(reasons) else "STOP", "index": index}
            for index, content in enumerate(contents)
        ],
    }
    if call.model is not None:
        response["modelVersion"] = call.model
    response["responseId"] = recorded_id(call, "replay-")
    response["usageMetadata"] = usage
    return response


def _is_tool_result(chunk: Any) -> bool:
    """What @google/genai puts in a stream between two requests (the tools' results); the Python client never
    yields one, so a replay of a TypeScript recording leaves them out."""
    candidates = chunk.get("candidates") if isinstance(chunk, dict) else None
    first = candidates[0] if isinstance(candidates, list) and candidates else None
    content = first.get("content") if isinstance(first, dict) else None
    return isinstance(content, dict) and content.get("role") == "user"


def _error_body(message: str, status: int) -> tuple[Any, str | None]:
    """The response body a recorded google-genai error carried, as far as its message tells: the Python client
    writes "<code> <status>. <body>", @google/genai the body's JSON."""
    match = _API_ERROR_TEXT.match(message)
    if match is not None:
        rpc_status = None if match.group(1) == "None" else match.group(1)
        try:
            body = ast.literal_eval(match.group(2))
        except Exception:
            body = None
        if isinstance(body, (dict, list)):
            return body, rpc_status
        return {"error": {"code": status, "message": message, "status": rpc_status}}, rpc_status
    try:
        body = json.loads(message)
    except Exception:
        body = None
    if isinstance(body, dict) and isinstance(body.get("error"), dict):
        rpc_status = body["error"].get("status")
        return body, rpc_status if isinstance(rpc_status, str) else None
    return {"error": {"code": status, "message": message}}, None


def served_api_error(error: BaseException, recorded: Any) -> BaseException:
    """A recorded google-genai APIError (or @google/genai ApiError) with its HTTP status, raised again as
    google.genai.errors' ClientError or ServerError by that status, named as recorded, with the recorded message;
    else the recorded error as replay raises it."""
    if not isinstance(error, RecordedCallError) or not isinstance(recorded, dict):
        return error
    status = http_status(recorded.get("status"))
    name = recorded.get("type")
    if name not in _API_ERROR_TYPES or status is None:
        return error
    try:
        from google.genai import errors

        cls: Any = errors.ClientError if status < 500 else errors.ServerError
        message = str(error)
        body, rpc_status = _error_body(message, status)
        served = type(name, (cls, RecordedCallError), {"__module__": cls.__module__})
        built = served(status, body)
        # As recorded, whatever APIError and RecordedCallError made of them: the replay's span re-records the
        # error as it was. code is the HTTP status and status the RPC one, as on google-genai's own errors.
        built.args = (message,)
        built.code = status
        built.status = rpc_status
        built.status_code = status
        built.recorded_type = error.recorded_type
        built.recorded_stack = error.recorded_stack
        return built
    except Exception:
        return error


# -- the wrapper ----------------------------------------------------------------


class _Models:
    """What the wrapped methods of one models resource (client.models or client.aio.models) share."""

    def __init__(self, resource: Any, reincarn8: Any, provider: str, vertexai: bool, is_async: bool) -> None:
        self.reincarn8 = reincarn8
        self.provider = provider
        self.vertexai = vertexai
        self.is_async = is_async
        self.api_client = safe_getattr(resource, "_api_client")

    def tracer(self) -> Tracer | None:
        tracer = _resolve_tracer(self.reincarn8)
        return tracer if tracer is not None and tracer.active else None

    def describe(self, tracer: Tracer, kwargs: dict[str, Any]) -> dict[str, Any]:
        """The request, as the span's input: the API's camelCase JSON, as both SDKs record it."""
        recorded: dict[str, Any] = {}
        for key, value in kwargs.items():
            try:
                if key == "config":
                    if value is not None:
                        recorded["config"] = _recorded_config(value, self.api_client)
                elif key == "contents":
                    recorded["contents"] = _recorded_contents(value)
                    if tracer.config.mask is not None and isinstance(recorded["contents"], list):
                        recorded["contents"] = to_json_value(recorded["contents"])
                        _mask_split_texts(recorded["contents"], tracer.config.mask, ("contents", "parts", "text"))
                else:
                    recorded[key] = to_json(value)
            except Exception as error:
                tracer.report("internal", f"Could not read a Gemini call's {key}; it is recorded as given", error)
                recorded[key] = value
        return recorded

    def afc(self, kwargs: dict[str, Any]) -> bool:
        return uses_automatic_function_calling(kwargs.get("config"), self.is_async, self.vertexai)

    def start(self, tracer: Tracer, kwargs: dict[str, Any]) -> RecordingSpan | None:
        model = _plain_model(kwargs.get("model"))
        try:
            span = tracer.start_span(
                StartSpanRequest(
                    name=f"{OPERATION} {model}" if model else OPERATION,
                    kind="llm",
                    input=(self.describe(tracer, kwargs),),
                    can_serve=True,
                )
            )
            if span is None:
                return None
            span.set_model(model, self.provider)
            span.set_sdk_attribute(OPERATION_NAME_ATTRIBUTE, OPERATION)
            if self.afc(kwargs):
                span.set_sdk_attribute(AFC_ATTRIBUTE, True)
                # A served call has no usage for this to describe.
                if span.replay is None or span.replay.action == "run":
                    span.set_sdk_attribute(USAGE_SCOPE_ATTRIBUTE, "last_round_trip")
            return span
        except Exception as error:
            tracer.report("internal", "Could not start a Gemini span; the call runs untraced", error)
            return None

    def finish(self, tracer: Tracer, span: RecordingSpan, response: Any) -> None:
        failure: BaseException | None = None
        try:
            record = response_fields(response)
            if record is not None:
                failure = record_fields(span, record)
            elif response is not None:
                span.set_output(response)
        except Exception as error:
            tracer.report("internal", "Could not read a Gemini response", error)
        if failure is not None:
            span.end(False, error=failure)
        else:
            span.end(True, UNDEFINED)

    # -- serving --

    def build(self, data: dict[str, Any], kwargs: dict[str, Any], restore_history: bool) -> Any:
        """A served response as google-genai's own GenerateContentResponse, `parsed` computed from the call's
        schema as the client computes it."""
        from google.genai import types

        data = copy.deepcopy(data)
        initial = data.pop("initialPromptTokenCount", None)
        config = kwargs.get("config")
        schemas = {
            "response_schema": _field(config, "response_schema", "responseSchema"),
            "response_json_schema": _field(config, *_JSON_SCHEMA_KEYS),
        }
        from_response = getattr(types.GenerateContentResponse, "_from_response", None)
        if callable(from_response):
            response = from_response(response=data, kwargs={"config": schemas})
        else:
            response = types.GenerateContentResponse.model_validate(data)
        usage = response.usage_metadata
        if type(initial) is int and usage is not None:
            usage._initial_prompt_token_count = initial
        if (
            restore_history
            and response.automatic_function_calling_history is None
            and live_history_is_empty_list(config, self.is_async, self.vertexai)
        ):
            response.automatic_function_calling_history = []
        return response

    def answer(self, call: RecordedLlmCall, kwargs: dict[str, Any], streamed: bool) -> Any:
        if streamed:
            chunks = call.attributes.get(GENAI_CHUNKS_ATTRIBUTE)
            if not isinstance(chunks, list):
                # A call recorded with generate_content has no chunks: the response is one.
                whole = whole_response(call)
                return [] if whole is None else [self.build(whole, kwargs, False)]
            served = [chunk for chunk in chunks if isinstance(chunk, dict) and not _is_tool_result(chunk)]
            return [self.build(chunk, kwargs, False) for chunk in served]
        whole = whole_response(call)
        return call.output if whole is None else self.build(whole, kwargs, True)

    def serve(self, span: RecordingSpan, kwargs: dict[str, Any], streamed: bool) -> tuple[Any, BaseException | None]:
        """A replayed call, without the API: (the served response or chunks, the error a broken-off stream raises
        after them). Raises the recorded error, or the replay's."""
        replay = span.replay
        source = replay.source
        if replay.action != "serve" or source is None:
            refused = replay.error or RuntimeError("reincarn8: replay refused this call")
            span.end(False, error=refused)
            raise refused
        recorded = source.span
        attributes = recorded.get("attributes") or {}
        # Kept on the served span too, as its output is, so that the replay's own trace can be replayed.
        for key in (GENAI_RESPONSE_ATTRIBUTE, GENAI_CHUNKS_ATTRIBUTE):
            if key in attributes:
                span.set_content_attribute(key, attributes[key])
        call = recorded_call(recorded)
        provider = recorded.get("provider") or self.provider
        if recorded.get("status") == "error":
            # A call whose prompt the API blocked returned: the span ends with the recorded error, and the
            # caller gets the response, as it did live.
            whole = whole_response(call)
            failure = prompt_blocked(whole) if whole is not None else None
            error = recorded.get("error") or {}
            if failure is not None and error.get("message") == str(failure):
                try:
                    served = self.answer(call, kwargs, streamed)
                except Exception as problem:
                    span.end(False, error=problem)
                    raise
                span.set_model(recorded.get("model"), provider)
                span.end(False, error=replayed_error(error))
                return served, None
        ok, value = replay.session.served_outcome(source)
        if ok:
            try:
                served = self.answer(call, kwargs, streamed)
            except Exception as problem:
                span.end(False, error=problem)
                raise
            span.set_model(recorded.get("model"), provider)
            if "output" in recorded:
                span.set_output(value)
            span.end(True, UNDEFINED)
            return served, None
        error = served_api_error(value, recorded.get("error"))
        span.end(False, error=error)
        if streamed and isinstance(attributes.get(GENAI_CHUNKS_ATTRIBUTE), list):
            # A stream that broke off had sent its chunks before it failed.
            return self.answer(call, kwargs, True), error
        raise error

    # -- the four methods --

    def call(self, original: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
        tracer = self.tracer()
        span = self.start(tracer, kwargs) if tracer is not None else None
        if tracer is None or span is None:
            return original(*args, **kwargs)
        if span.replay is not None and span.replay.action != "run":
            return self.serve(span, kwargs, False)[0]
        token = tracer.activate(span)
        try:
            response = original(*args, **kwargs)
        except BaseException as error:
            span.end(False, error=error)
            raise
        finally:
            tracer.deactivate(token)
        self.finish(tracer, span, response)
        return response

    async def call_async(self, original: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
        tracer = self.tracer()
        span = self.start(tracer, kwargs) if tracer is not None else None
        if tracer is None or span is None:
            return await original(*args, **kwargs)
        if span.replay is not None and span.replay.action != "run":
            return self.serve(span, kwargs, False)[0]
        token = tracer.activate(span)
        try:
            response = await original(*args, **kwargs)
        except BaseException as error:
            span.end(False, error=error)
            raise
        finally:
            tracer.deactivate(token)
        self.finish(tracer, span, response)
        return response

    def stream(self, original: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any]) -> Iterator[Any]:
        """generate_content_stream: a generator, as the client's is, that sends nothing until the first next().
        The span is the active one only while the client works (its tools run inside next()), never while the
        caller holds a chunk."""
        tracer = self.tracer()
        span = self.start(tracer, kwargs) if tracer is not None else None
        if tracer is None or span is None:
            yield from original(*args, **kwargs)
            return
        if span.replay is not None and span.replay.action != "run":
            chunks, failure = self.serve(span, kwargs, True)
            yield from chunks
            if failure is not None:
                raise failure
            return
        observed = _StreamSpan(span, tracer, self.afc(kwargs))
        token = tracer.activate(span)
        try:
            inner = original(*args, **kwargs)
        except BaseException as error:
            observed.finish(error, False)
            raise
        finally:
            tracer.deactivate(token)
        while True:
            token = tracer.activate(span)
            try:
                chunk = next(inner)
            except StopIteration:
                observed.finish(None, False)
                return
            except BaseException as error:
                observed.finish(error, False)
                raise
            finally:
                tracer.deactivate(token)
            observed.add(chunk)
            try:
                yield chunk
            except BaseException:
                # Closed before the end (close(), or a break that let it go), or given an exception by the
                # consumer while it held a chunk: the stream did not fail, it was left. The span ends with what was
                # read, marked incomplete.
                observed.finish(None, True)
                close = safe_getattr(inner, "close")
                if callable(close):
                    close()
                raise

    async def stream_async(self, inner: Any, tracer: Tracer, kwargs: dict[str, Any]) -> AsyncIterator[Any]:
        """The async generator the awaited generate_content_stream returns; the request goes out at its first
        __anext__, as the client's does."""
        span = self.start(tracer, kwargs)
        if span is None:
            async for chunk in inner:
                yield chunk
            return
        if span.replay is not None and span.replay.action != "run":
            chunks, failure = self.serve(span, kwargs, True)
            for chunk in chunks:
                yield chunk
            if failure is not None:
                raise failure
            return
        observed = _StreamSpan(span, tracer, self.afc(kwargs))
        while True:
            token = tracer.activate(span)
            try:
                chunk = await inner.__anext__()
            except StopAsyncIteration:
                observed.finish(None, False)
                return
            except BaseException as error:
                observed.finish(error, False)
                raise
            finally:
                tracer.deactivate(token)
            observed.add(chunk)
            try:
                yield chunk
            except BaseException:
                # As above. An async stream left after a break is closed by the event loop's finalizer, as a task
                # that asyncio.run cancels: a CancelledError, not a GeneratorExit, then arrives here.
                observed.finish(None, True)
                aclose = safe_getattr(inner, "aclose")
                if callable(aclose):
                    await aclose()
                raise


def _patch(resource: Any, models: _Models) -> None:
    for method in ("generate_content", "generate_content_stream"):
        original = safe_getattr(resource, method)
        if not callable(original) or getattr(original, _WRAPPED_MARK, False):
            continue
        streamed = method == "generate_content_stream"
        traced: Any
        if models.is_async and streamed:

            @functools.wraps(original)
            async def traced(*args: Any, _original: Any = original, **kwargs: Any) -> Any:
                tracer = models.tracer()
                # Nothing is sent until the stream is iterated: errors of the config are raised here, as live.
                inner = await _original(*args, **kwargs)
                return inner if tracer is None else models.stream_async(inner, tracer, kwargs)

        elif models.is_async:

            @functools.wraps(original)
            async def traced(*args: Any, _original: Any = original, **kwargs: Any) -> Any:
                return await models.call_async(_original, args, kwargs)

        elif streamed:

            @functools.wraps(original)
            def traced(*args: Any, _original: Any = original, **kwargs: Any) -> Any:
                return models.stream(_original, args, kwargs)

        else:

            @functools.wraps(original)
            def traced(*args: Any, _original: Any = original, **kwargs: Any) -> Any:
                return models.call(_original, args, kwargs)

        try:
            setattr(traced, _WRAPPED_MARK, True)
            setattr(resource, method, traced)
        except Exception:
            pass  # an unexpected client shape: leave it untraced rather than break it


def _present(value: Any) -> bool:
    return value is not None and value is not UNDEFINED


def wrap_genai(client: Any, reincarn8: Any = None) -> Any:
    """Records the Gemini calls of a google-genai Client (google.genai.Client): models.generate_content and
    generate_content_stream, and those of client.aio.models, as llm spans named "generate_content <model>", with
    the request as input, the candidates' content as output, and token usage, thinking and tool-use tokens
    included. Chats, which call them, are recorded too. A replay serves each call as google-genai's own
    GenerateContentResponse, a stream chunk for chunk. Patches the client in place and returns it; wrapping the
    same client twice has no further effect. Given client.aio (an AsyncClient), wraps its models."""
    api_client = safe_getattr(client, "_api_client")
    vertexai = safe_getattr(api_client, "vertexai") is True
    provider = VERTEX_AI if vertexai else GEMINI_API
    resources = [safe_getattr(client, "models")]
    aio = safe_getattr(client, "aio")
    if _present(aio):
        resources.append(safe_getattr(aio, "models"))
    for resource in resources:
        if not _present(resource):
            continue
        original = safe_getattr(resource, "generate_content")
        try:
            is_async = inspect.iscoroutinefunction(inspect.unwrap(original))
        except Exception:
            is_async = False
        _patch(resource, _Models(resource, reincarn8, provider, vertexai, is_async))
    return client
