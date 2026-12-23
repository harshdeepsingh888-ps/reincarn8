"""What the OpenAI and Anthropic wrappers share (packages/sdk/src/llm/common.ts).

A wrapped method records one llm span per call. The value it returns stays
the provider's own object: a response is read, a stream is observed by
swapping the stream's own `_iterator` for one that also hands each chunk to
an accumulator. Nothing here raises into the caller except the provider's
own errors.
"""

from __future__ import annotations

import functools
import inspect
import json
from collections.abc import AsyncIterator, Callable, Iterator, Mapping
from typing import Any, Protocol

from .._serialize import UNDEFINED, safe_getattr
from .._tracer import RecordingSpan, StartSpanRequest, Tracer, get_default_tracer

STREAM_INCOMPLETE_ATTRIBUTE = "reincarn8.stream.incomplete"
RESPONSE_ID_ATTRIBUTE = "gen_ai.response.id"
FINISH_REASONS_ATTRIBUTE = "gen_ai.response.finish_reasons"
#: Prompt tokens read from the provider's prompt cache: a part of the span's inputTokens.
CACHE_READ_TOKENS_ATTRIBUTE = "gen_ai.usage.cache_read.input_tokens"
#: Prompt tokens written to the provider's prompt cache: a part of the span's inputTokens.
CACHE_CREATION_TOKENS_ATTRIBUTE = "gen_ai.usage.cache_creation.input_tokens"
#: Anthropic: the part of the cache write kept for 5 minutes (named as Anthropic's own spans name it).
CACHE_CREATION_5M_TOKENS_ATTRIBUTE = "anthropic.usage.cache_creation.ephemeral_5m_input_tokens"
#: Anthropic: the part of the cache write kept for 1 hour.
CACHE_CREATION_1H_TOKENS_ATTRIBUTE = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens"
#: OpenAI: the part of the cache write kept for 30 minutes (the default).
OPENAI_CACHE_CREATION_30M_TOKENS_ATTRIBUTE = "openai.usage.cache_creation.ttl_30m_input_tokens"
#: OpenAI: the part of the cache write kept for 12 hours.
OPENAI_CACHE_CREATION_12H_TOKENS_ATTRIBUTE = "openai.usage.cache_creation.ttl_12h_input_tokens"
#: The service tier the provider says served the call ("default", "flex", "priority", "standard", ...).
SERVICE_TIER_ATTRIBUTE = "reincarn8.llm.service_tier"
#: Anthropic: the speed mode the provider says served the call ("standard" or "fast").
SPEED_ATTRIBUTE = "reincarn8.llm.speed"

_WRAPPED_MARK = "__reincarn8_wrapped__"
#: The header the providers' with_raw_response ("true", "raw") and with_streaming_response ("stream") add to a call:
#: the method then returns the raw HTTP response, whose parse() gives the usual value.
RAW_RESPONSE_HEADER = "X-Stainless-Raw-Response"


class StreamAccumulator(Protocol):
    def add(self, chunk: dict[str, Any]) -> None: ...

    #: Records what the stream said; returns an exception when the stream reported a failure.
    def finish(self, span: RecordingSpan) -> BaseException | None: ...


class LlmAdapter(Protocol):
    provider: str

    def record_response(self, span: RecordingSpan, response: Any) -> BaseException | None: ...

    def create_stream_accumulator(self) -> StreamAccumulator: ...

    #: The served response, as plain JSON in the provider's wire shape.
    def replay_response(self, call: Any, params: dict[str, Any] | None) -> dict[str, Any]: ...

    def replay_events(self, call: Any, params: dict[str, Any] | None) -> list[dict[str, Any]]: ...

    #: The provider's own objects for served JSON (a response, a stream).
    def build_response(self, data: dict[str, Any], params: dict[str, Any] | None, is_async: bool) -> Any: ...

    def build_stream(self, events: list[dict[str, Any]], params: dict[str, Any] | None, is_async: bool) -> Any: ...


def as_record(value: Any) -> dict[str, Any] | None:
    """A response object as plain JSON, as it came over the wire; None if it is not an object."""
    if isinstance(value, dict):
        return value
    to_dict = safe_getattr(value, "model_dump")
    if callable(to_dict):
        try:
            dumped = to_dict(mode="json", exclude_unset=True, by_alias=True)
        except Exception:
            return None
        return dumped if isinstance(dumped, dict) else None
    return None


def as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def read_string(record: dict[str, Any] | None, key: str) -> str | None:
    value = record.get(key) if isinstance(record, dict) else None
    return value if isinstance(value, str) else None


def read_number(record: dict[str, Any] | None, key: str) -> int | float | None:
    value = record.get(key) if isinstance(record, dict) else None
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def is_record(value: Any) -> bool:
    return isinstance(value, dict)


def _is_not_given(value: Any) -> bool:
    return type(value).__name__ in ("NotGiven", "Omit")


#: Keyword arguments that say how to send a call, not what to ask: never recorded, as the TypeScript SDK never
#: records its transport options. A User-Agent (which the OpenAI Agents SDK sets per version), the raw-response
#: header of with_raw_response and with_streaming_response, or a timeout then leave the recorded input, and its
#: hash, unchanged. extra_body is kept: its fields go into the request body the model receives.
TRANSPORT_OPTIONS = frozenset({"extra_headers", "extra_query", "timeout"})


def request_input(params: dict[str, Any]) -> dict[str, Any]:
    """The call's keyword arguments, without the providers' "not given" sentinels and the transport options."""
    return {
        key: value for key, value in params.items() if key not in TRANSPORT_OPTIONS and not _is_not_given(value)
    }


def raw_response_mode(params: dict[str, Any]) -> str | None:
    """"true" (with_raw_response, legacy), "raw" or "stream" (with_streaming_response); None for a plain call."""
    headers = params.get("extra_headers")
    if not isinstance(headers, Mapping):
        return None
    value = headers.get(RAW_RESPONSE_HEADER)
    return value if isinstance(value, str) and value else None


def _parse_is_async(mode: str, is_async: bool) -> bool:
    # The legacy raw response ("true") parses synchronously, even from an async client.
    return is_async and mode != "true"


def _served_body(value: Any) -> Any:
    """The JSON body a served value stands for, as the API returned it: the providers' models give their API
    field names and only the fields that were set, with pydantic's serializer warnings off (as #67: a
    ParsedChatCompletion's parsed field warns); None for a value with no JSON body, such as a stream."""
    to_dict = safe_getattr(value, "to_dict")
    if callable(to_dict):
        try:
            return to_dict(mode="json", warnings=False)
        except TypeError:
            pass
    model_dump = safe_getattr(value, "model_dump")
    if callable(model_dump):
        return model_dump(mode="json", by_alias=True, exclude_unset=True, warnings=False)
    if isinstance(value, (dict, list)):
        return value
    return None


def _served_text(value: Any) -> str:
    body = _served_body(value)
    if body is None:
        raise TypeError("a served stream has no body to read; iterate parse() instead")
    return json.dumps(body, ensure_ascii=False)


class ServedRawResponse:
    """Stands in for the raw HTTP response of a call served from a recording, for code that called
    with_raw_response or with_streaming_response: parse() returns the served value. There was no HTTP exchange,
    so there is no request ID, the headers are empty and the status is 200.

    The body is the served value as the API's JSON, read the way the live response of that mode reads it:
    read(), text() and json() methods (awaitable from an async client) for with_streaming_response and the newer
    with_raw_response (anthropic 2.x). Frameworks read it before parse(): CrewAI (1.15.54) checks the text for a
    gateway error returned with status 200. It is serialized only when read. A served stream has no body: reading
    it raises; iterate parse() instead.

    The live response's iterators read the same body: iter_bytes(chunk_size) and iter_text(chunk_size) give it in
    one piece, or in pieces of chunk_size; iter_lines() gives its lines. They are generators, async generators from
    an async client, as on openai 3.68 and anthropic 2.20's APIResponse and AsyncAPIResponse (there is no
    iter_raw). A served stream's raise the same TypeError as read(), when iterated."""

    request_id: str | None = None
    status_code = 200
    http_response: Any = None
    retries_taken = 0

    def __init__(self, value: Any, async_parse: bool) -> None:
        self._value = value
        self.headers: dict[str, str] = {}
        self.is_closed = False
        if async_parse:
            self.parse = self._parse_async  # type: ignore[method-assign]
            self.close = self._close_async  # type: ignore[method-assign]
            self.read = self._read_async  # type: ignore[method-assign]
            self.text = self._text_async  # type: ignore[method-assign]
            self.json = self._json_async  # type: ignore[method-assign]
            self.iter_bytes = self._iter_bytes_async  # type: ignore[method-assign]
            self.iter_text = self._iter_text_async  # type: ignore[method-assign]
            self.iter_lines = self._iter_lines_async  # type: ignore[method-assign]

    def parse(self, *, to: Any = None) -> Any:
        return self._value

    async def _parse_async(self, *, to: Any = None) -> Any:
        return self._value

    def close(self) -> None:
        self.is_closed = True

    async def _close_async(self) -> None:
        self.is_closed = True

    def read(self) -> bytes:
        return _served_text(self._value).encode("utf-8")

    def text(self) -> str:
        return _served_text(self._value)

    def json(self) -> Any:
        return json.loads(_served_text(self._value))

    async def _read_async(self) -> bytes:
        return _served_text(self._value).encode("utf-8")

    async def _text_async(self) -> str:
        return _served_text(self._value)

    async def _json_async(self) -> Any:
        return json.loads(_served_text(self._value))

    def iter_bytes(self, chunk_size: int | None = None) -> Iterator[bytes]:
        yield from _pieces(_served_text(self._value).encode("utf-8"), chunk_size)

    def iter_text(self, chunk_size: int | None = None) -> Iterator[str]:
        yield from _pieces(_served_text(self._value), chunk_size)

    def iter_lines(self) -> Iterator[str]:
        yield from _served_text(self._value).splitlines()

    async def _iter_bytes_async(self, chunk_size: int | None = None) -> AsyncIterator[bytes]:
        for piece in _pieces(_served_text(self._value).encode("utf-8"), chunk_size):
            yield piece

    async def _iter_text_async(self, chunk_size: int | None = None) -> AsyncIterator[str]:
        for piece in _pieces(_served_text(self._value), chunk_size):
            yield piece

    async def _iter_lines_async(self) -> AsyncIterator[str]:
        for line in _served_text(self._value).splitlines():
            yield line


def _pieces(body: Any, chunk_size: int | None) -> list[Any]:
    """The body in one piece, or in pieces of chunk_size (as httpx's iterators cut it); none when it is empty."""
    if not body:
        return []
    if chunk_size is None or chunk_size <= 0:
        return [body]
    return [body[start : start + chunk_size] for start in range(0, len(body), chunk_size)]


class ServedLegacyRawResponse:
    """with_raw_response's legacy response (openai, and anthropic before 2.x), served: as the live
    LegacyAPIResponse, text and content are properties and there is no json(); parse() is synchronous, even from
    an async client. The body is serialized only when read; a served stream's raises."""

    request_id: str | None = None
    status_code = 200
    http_response: Any = None
    retries_taken = 0

    def __init__(self, value: Any) -> None:
        self._value = value
        self.headers: dict[str, str] = {}
        self.is_closed = False

    def parse(self, *, to: Any = None) -> Any:
        return self._value

    def close(self) -> None:
        self.is_closed = True

    @property
    def text(self) -> str:
        return _served_text(self._value)

    @property
    def content(self) -> bytes:
        return _served_text(self._value).encode("utf-8")


def _served_raw(served: Any, mode: str, is_async: bool) -> ServedRawResponse | ServedLegacyRawResponse:
    """The raw response of a served call, shaped as the live one of its mode: legacy ("true") or not."""
    if mode == "true":
        return ServedLegacyRawResponse(served)
    return ServedRawResponse(served, _parse_is_async(mode, is_async))


def _observe_raw(
    adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, streamed: bool, raw: Any, mode: str, is_async: bool
) -> None:
    """Reads the value the raw response's parse() returns, as a plain call's return value is read. The span ends
    then; a raw response never parsed sends no span, as a plain call whose result is never read."""
    parse = safe_getattr(raw, "parse")
    if not callable(parse):
        _on_response(adapter, tracer, span, streamed, raw, is_async)
        return
    settled = False

    def settle(value: Any, custom_type: bool) -> None:
        nonlocal settled
        if settled:
            return
        settled = True
        if custom_type:
            # parse(to=...): a type of the caller's choosing, which the adapter cannot read.
            span.end(True, None)
        else:
            _on_response(adapter, tracer, span, streamed, value, is_async)

    def fail(error: BaseException) -> None:
        nonlocal settled
        if not settled:
            settled = True
            _end_failed(adapter, tracer, span, error)

    if _parse_is_async(mode, is_async):

        async def parse_async(*args: Any, **kwargs: Any) -> Any:
            try:
                value = await parse(*args, **kwargs)
            except BaseException as error:
                fail(error)
                raise
            settle(value, kwargs.get("to") is not None)
            return value

        replacement: Any = parse_async
    else:

        def parse_sync(*args: Any, **kwargs: Any) -> Any:
            try:
                value = parse(*args, **kwargs)
            except BaseException as error:
                fail(error)
                raise
            settle(value, kwargs.get("to") is not None)
            return value

        replacement = parse_sync
    try:
        raw.parse = replacement
    except Exception:
        _on_response(adapter, tracer, span, streamed, raw, is_async)


def _resolve_tracer(reincarn8: Any) -> Tracer | None:
    if reincarn8 is None:
        return get_default_tracer()
    tracer = safe_getattr(reincarn8, "tracer")
    return tracer if isinstance(tracer, Tracer) else None


class _StreamObservation:
    """Ends the span once, when the stream ends, fails, or is closed early."""

    def __init__(self, accumulator: StreamAccumulator, span: RecordingSpan, tracer: Tracer) -> None:
        self.accumulator = accumulator
        self.span = span
        self.tracer = tracer
        self.finished = False

    def add(self, chunk: Any) -> None:
        try:
            record = as_record(chunk)
            if record is not None:
                self.accumulator.add(record)
        except Exception as error:
            self.tracer.report("internal", "Could not read a streamed LLM chunk", error)

    def finish(self, error: BaseException | None, incomplete: bool) -> None:
        if self.finished:
            return
        self.finished = True
        failure: BaseException | None = None
        try:
            failure = self.accumulator.finish(self.span)
            if incomplete:
                self.span.set_sdk_attribute(STREAM_INCOMPLETE_ATTRIBUTE, True)
        except Exception as problem:
            self.tracer.report("internal", "Could not read a streamed LLM response", problem)
        if error is not None:
            self.span.end(False, error=error)
        elif failure is not None:
            self.span.end(False, error=failure)
        else:
            self.span.end(True, None)


def _observe_sync(iterator: Any, observation: _StreamObservation) -> Any:
    try:
        for chunk in iterator:
            observation.add(chunk)
            yield chunk
    except GeneratorExit:
        observation.finish(None, True)
        close = getattr(iterator, "close", None)
        if callable(close):
            close()
        raise
    except BaseException as error:
        observation.finish(error, False)
        raise
    observation.finish(None, False)


async def _observe_async(iterator: Any, observation: _StreamObservation) -> Any:
    try:
        async for chunk in iterator:
            observation.add(chunk)
            yield chunk
    except GeneratorExit:
        observation.finish(None, True)
        raise
    except BaseException as error:
        observation.finish(error, False)
        raise
    observation.finish(None, False)


def _instrument_stream(stream: Any, observation: _StreamObservation, is_async: bool) -> bool:
    """Swaps the provider stream's `_iterator`; False if this stream has none to swap."""
    try:
        original = stream._iterator
    except Exception:
        return False
    if original is None:
        return False
    try:
        stream._iterator = (
            _observe_async(original, observation) if is_async else _observe_sync(original, observation)
        )
    except Exception:
        return False
    close = safe_getattr(stream, "close")
    if callable(close):
        # Closed before the end (a break out of the loop): the span ends, marked incomplete.
        if is_async:

            async def closing() -> Any:
                observation.finish(None, True)
                return await close()

        else:

            def closing() -> Any:  # type: ignore[misc]
                observation.finish(None, True)
                return close()

        try:
            stream.close = closing
        except Exception:
            pass
    return True


def _on_response(
    adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, streamed: bool, value: Any, is_async: bool
) -> None:
    failure: BaseException | None = None
    try:
        if streamed and value is not None and not isinstance(value, (dict, list, str)):
            observation = _StreamObservation(adapter.create_stream_accumulator(), span, tracer)
            if _instrument_stream(value, observation, is_async):
                return
        failure = adapter.record_response(span, value)
    except Exception as error:
        tracer.report("internal", "Could not read an LLM response", error)
    if failure is not None:
        span.end(False, error=failure)
    else:
        span.end(True, None)


def _start(
    adapter: LlmAdapter, tracer: Tracer, params: dict[str, Any], recorded_input: dict[str, Any] | None = None
) -> RecordingSpan | None:
    model = params.get("model")
    request_model = model if isinstance(model, str) else None
    try:
        span = tracer.start_span(
            StartSpanRequest(
                name=f"chat {request_model}" if request_model else "chat",
                kind="llm",
                input=(request_input(params) if recorded_input is None else recorded_input,),
                new_trace=False,
                can_serve=True,
            )
        )
        if span is not None:
            span.set_model(request_model, adapter.provider)
        return span
    except Exception as error:
        tracer.report("internal", "Could not start an LLM span; the call runs untraced", error)
        return None


def _settle_from_recording(
    adapter: LlmAdapter, span: RecordingSpan, params: dict[str, Any], streamed: bool, is_async: bool
) -> Any:
    """The served value for a replayed call, or raises the recorded or replay error."""
    from .._replay_llm import settle_llm_from_recording

    return settle_llm_from_recording(adapter, span, params, streamed, is_async)


def _end_failed(adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, error: BaseException) -> None:
    """Ends the span of a call that raised; an adapter with record_failure first reads what the error carries
    (the response a parse() helper refused, with its usage)."""
    record_failure = getattr(adapter, "record_failure", None)
    if callable(record_failure):
        try:
            record_failure(span, error)
        except Exception as problem:
            tracer.report("internal", "Could not read a failed LLM response", problem)
    span.end(False, error=error)


def trace_llm_call(
    adapter: LlmAdapter, original: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any],
    reincarn8: Any, *, recorded_input: dict[str, Any] | None = None, serve_params: dict[str, Any] | None = None,
    tracer: Tracer | None = None,
) -> Any:
    """recorded_input stands in for the call's keyword arguments as the span's input; serve_params, for the params
    the adapter rebuilds a served value with."""
    tracer = tracer or _resolve_tracer(reincarn8)
    if tracer is None or not tracer.active:
        return original(*args, **kwargs)
    params = dict(kwargs)
    streamed = params.get("stream") is True
    span = _start(adapter, tracer, params, recorded_input)
    if span is None:
        return original(*args, **kwargs)
    raw_mode = raw_response_mode(params)
    if span.replay is not None and span.replay.action != "run":
        served = _settle_from_recording(adapter, span, serve_params or params, streamed, False)
        return served if raw_mode is None else _served_raw(served, raw_mode, False)
    token = tracer.activate(span)
    try:
        result = original(*args, **kwargs)
    except BaseException as error:
        _end_failed(adapter, tracer, span, error)
        raise
    finally:
        tracer.deactivate(token)
    if inspect.iscoroutine(result):
        # An async method that did not look like one: observe its result when awaited.
        return _finish_when_awaited(adapter, tracer, span, streamed, result, raw_mode)
    if raw_mode is not None:
        _observe_raw(adapter, tracer, span, streamed, result, raw_mode, False)
    else:
        _on_response(adapter, tracer, span, streamed, result, False)
    return result


async def _finish_when_awaited(
    adapter: LlmAdapter, tracer: Tracer, span: RecordingSpan, streamed: bool, pending: Any, raw_mode: str | None
) -> Any:
    try:
        result = await pending
    except BaseException as error:
        _end_failed(adapter, tracer, span, error)
        raise
    if raw_mode is not None:
        _observe_raw(adapter, tracer, span, streamed, result, raw_mode, True)
    else:
        _on_response(adapter, tracer, span, streamed, result, True)
    return result


async def trace_llm_call_async(
    adapter: LlmAdapter, original: Callable[..., Any], args: tuple[Any, ...], kwargs: dict[str, Any],
    reincarn8: Any, *, recorded_input: dict[str, Any] | None = None, serve_params: dict[str, Any] | None = None,
    tracer: Tracer | None = None,
) -> Any:
    tracer = tracer or _resolve_tracer(reincarn8)
    if tracer is None or not tracer.active:
        return await original(*args, **kwargs)
    params = dict(kwargs)
    streamed = params.get("stream") is True
    span = _start(adapter, tracer, params, recorded_input)
    if span is None:
        return await original(*args, **kwargs)
    raw_mode = raw_response_mode(params)
    if span.replay is not None and span.replay.action != "run":
        served = _settle_from_recording(adapter, span, serve_params or params, streamed, True)
        return served if raw_mode is None else _served_raw(served, raw_mode, True)
    token = tracer.activate(span)
    try:
        result = await original(*args, **kwargs)
    except BaseException as error:
        _end_failed(adapter, tracer, span, error)
        raise
    finally:
        tracer.deactivate(token)
    if raw_mode is not None:
        _observe_raw(adapter, tracer, span, streamed, result, raw_mode, True)
    else:
        _on_response(adapter, tracer, span, streamed, result, True)
    return result


#: The client methods that return a configured copy: openai's and anthropic's with_options, and copy, its alias.
_COPY_METHODS = ("with_options", "copy")


def patch_copies(client: Any, wrap: Callable[[Any], Any]) -> None:
    """Makes the copies client.with_options() and client.copy() return wrapped too, by wrap, so a caller that
    sends a request through a copy (Pydantic AI does, for a per-request max_retries) is still recorded. A copy
    builds its resources afresh, without this instance's traced methods. Idempotent."""
    for method in _COPY_METHODS:
        original = safe_getattr(client, method)
        if not callable(original) or getattr(original, _WRAPPED_MARK, False):
            continue

        def wrapped_copy(*args: Any, _original: Any = original, **kwargs: Any) -> Any:
            copy = _original(*args, **kwargs)
            try:
                return wrap(copy)
            except Exception:
                return copy

        functools.update_wrapper(wrapped_copy, original)
        setattr(wrapped_copy, _WRAPPED_MARK, True)
        try:
            setattr(client, method, wrapped_copy)
        except Exception:
            pass  # an unexpected client shape: leave its copies untraced rather than break it


def resource_at(root: Any, path: tuple[str, ...]) -> Any:
    current = root
    for key in path:
        current = safe_getattr(current, key)
        if current is None or current is UNDEFINED:
            return None
    return current


def patch_method(resource: Any, method: str, adapter: LlmAdapter, reincarn8: Any) -> None:
    """Replaces resource.method on this instance with a traced version; idempotent."""
    if resource is None:
        return
    original = safe_getattr(resource, method)
    if not callable(original) or getattr(original, _WRAPPED_MARK, False):
        return
    try:
        is_async = inspect.iscoroutinefunction(original) or inspect.iscoroutinefunction(inspect.unwrap(original))
    except Exception:
        is_async = False
    if is_async:

        @functools.wraps(original)
        async def traced_async(*args: Any, **kwargs: Any) -> Any:
            return await trace_llm_call_async(adapter, original, args, kwargs, reincarn8)

        traced: Any = traced_async
    else:

        @functools.wraps(original)
        def traced_sync(*args: Any, **kwargs: Any) -> Any:
            return trace_llm_call(adapter, original, args, kwargs, reincarn8)

        traced = traced_sync
    try:
        setattr(traced, _WRAPPED_MARK, True)
        setattr(resource, method, traced)
    except Exception:
        pass
