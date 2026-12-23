"""OpenAI's parse() helpers: chat.completions.parse, beta.chat.completions.parse and responses.parse.

They do not call create. In openai-python 3.68, openai/lib/_chat_completion_resources.py (parse, line 41;
async_parse, line 160) and openai/lib/_response_resources.py (parse, line 81; async_parse, line 138) build the request
body and a post_parser that turns the ChatCompletion or Response into a ParsedChatCompletion or ParsedResponse, then
call resource._post with both: the only thing they use the resource for. So each call is run once against a stand-in
resource whose _post keeps the body and the post_parser instead of sending anything. The body is the span's input:
what the model receives, with the response_format or text_format class already turned into its JSON schema. Served,
the recorded ChatCompletion or Response is rebuilt as create's is, and the SDK's own post_parser makes the Parsed type
from it, so parsed values, parsed tool arguments and the errors the parser raises come out as they do live.

The output is recorded as create's is: the parsed fields are left out, since they are derived from the content.
"""

from __future__ import annotations

import functools
import inspect
from collections.abc import Iterator, Mapping
from typing import Any

from .._tracer import RecordingSpan, Tracer
from ._common import (
    _WRAPPED_MARK,
    LlmAdapter,
    _is_not_given,
    _resolve_tracer,
    as_list,
    as_record,
    trace_llm_call,
    trace_llm_call_async,
)

#: The key, in the params a served value is rebuilt with, that holds the call's post_parser.
_POST_PARSER = "__reincarn8_post_parser__"


class _ParseRequest:
    """What a parse() helper handed resource._post."""

    body: Any = None
    options: Any = None


def _capturing_resource(request: _ParseRequest, is_async: bool) -> Any:
    """Stands in for the resource in a parse() call: its _post keeps the request and sends nothing."""

    def post(*_args: Any, body: Any = None, options: Any = None, **_kwargs: Any) -> None:
        request.body = body
        request.options = options

    async def post_async(*args: Any, **kwargs: Any) -> None:
        post(*args, **kwargs)

    class _Resource:
        _post = staticmethod(post_async if is_async else post)

    return _Resource()


def _request_input(request: _ParseRequest, kwargs: dict[str, Any]) -> dict[str, Any] | None:
    """The span's input: the request body (without the "stream": false parse() adds), and extra_body as create's
    input keeps it."""
    if not isinstance(request.body, Mapping):
        return None
    recorded = {key: value for key, value in request.body.items() if not (key == "stream" and value is False)}
    extra_body = kwargs.get("extra_body")
    if extra_body is not None and not _is_not_given(extra_body):
        recorded["extra_body"] = extra_body
    return recorded


def _post_parser(request: _ParseRequest) -> Any:
    parser = request.options.get("post_parser") if isinstance(request.options, Mapping) else None
    return parser if callable(parser) else None


def _drop(record: Any, key: str) -> Any:
    return {k: v for k, v in record.items() if k != key} if isinstance(record, dict) else record


def _without_parsed(record: dict[str, Any]) -> dict[str, Any]:
    """A ParsedChatCompletion or ParsedResponse as plain JSON, without the fields parse() derives: what create
    records for the same reply."""
    if isinstance(record.get("choices"), list):
        choices = []
        for choice in as_list(record.get("choices")):
            message = choice.get("message") if isinstance(choice, dict) else None
            if isinstance(message, dict):
                message = _drop(message, "parsed")
                if message.get("tool_calls", ()) is None:
                    # The parser rebuilds the message with tool_calls set, to None when there are none.
                    message = _drop(message, "tool_calls")
                if isinstance(message.get("tool_calls"), list):
                    message["tool_calls"] = [
                        {**call, "function": _drop(call["function"], "parsed_arguments")}
                        if isinstance(call, dict) and isinstance(call.get("function"), dict) else call
                        for call in message["tool_calls"]
                    ]
                choice = {**choice, "message": message}
            choices.append(choice)
        return {**record, "choices": choices}
    if isinstance(record.get("output"), list):
        output = []
        for item in as_list(record.get("output")):
            if isinstance(item, dict):
                item = _drop(item, "parsed_arguments")
                if isinstance(item.get("content"), list):
                    item["content"] = [_drop(part, "parsed") for part in item["content"]]
            output.append(item)
        return {**record, "output": output}
    return record


def _dump(response: Any) -> dict[str, Any] | None:
    """as_record, without pydantic's warnings: the Parsed types declare `parsed` as the generic type, so dumping
    the user's model in it warns."""
    to_dict = getattr(response, "model_dump", None)
    if callable(to_dict):
        try:
            dumped = to_dict(mode="json", exclude_unset=True, by_alias=True, warnings=False)
        except Exception:
            return as_record(response)
        return dumped if isinstance(dumped, dict) else None
    return as_record(response)


class ParseAdapter:
    """create's adapter for a parse() helper: the parsed fields are left out of the recorded output, and a served
    value goes through the call's own post_parser."""

    def __init__(self, base: LlmAdapter) -> None:
        self._base = base
        self.provider = base.provider

    def record_response(self, span: RecordingSpan, response: Any) -> BaseException | None:
        record = _dump(response)
        return self._base.record_response(span, response if record is None else _without_parsed(record))

    def record_failure(self, span: RecordingSpan, error: BaseException) -> None:
        # LengthFinishReasonError and ContentFilterFinishReasonError carry the completion the parser refused:
        # the tokens were spent.
        completion = getattr(error, "completion", None)
        if completion is not None:
            self.record_response(span, completion)

    def create_stream_accumulator(self) -> Any:
        return self._base.create_stream_accumulator()

    def replay_response(self, call: Any, params: dict[str, Any] | None) -> dict[str, Any]:
        return self._base.replay_response(call, params)

    def replay_events(self, call: Any, params: dict[str, Any] | None) -> list[dict[str, Any]]:
        return self._base.replay_events(call, params)

    def build_response(self, data: dict[str, Any], params: dict[str, Any] | None, is_async: bool) -> Any:
        built = self._base.build_response(data, params, is_async)
        parser = (params or {}).get(_POST_PARSER)
        return parser(built) if callable(parser) else built

    def build_stream(self, events: list[dict[str, Any]], params: dict[str, Any] | None, is_async: bool) -> Any:
        return self._base.build_stream(events, params, is_async)


def _untraced_report(tracer: Tracer) -> None:
    tracer.report(
        "internal",
        "Could not read a parse() request; it was not recorded as a parse() call (an openai release whose parse()"
        " calls create is still recorded through create)",
        RuntimeError("no request body"),
    )


def _materialized(kwargs: dict[str, Any]) -> dict[str, Any]:
    """The arguments with each one-shot iterator (messages, input or tools as a generator) made a list: the call
    is read once before it is made, and must not consume what it sends."""
    return {key: list(value) if isinstance(value, Iterator) else value for key, value in kwargs.items()}


def patch_parse(resource: Any, adapter: ParseAdapter, reincarn8: Any) -> None:
    """Replaces resource.parse on this instance with a traced version; idempotent, and a no-op where the resource
    has no parse (openai releases before it)."""
    if resource is None:
        return
    original = getattr(resource, "parse", None)
    unbound = getattr(type(resource), "parse", None)
    if not callable(original) or not callable(unbound) or getattr(original, _WRAPPED_MARK, False):
        return
    is_async = inspect.iscoroutinefunction(original)

    def prepared(tracer: Tracer, request: _ParseRequest, kwargs: dict[str, Any]) -> dict[str, Any] | None:
        recorded = _request_input(request, kwargs)
        parser = _post_parser(request)
        if recorded is None or parser is None:
            return None
        return {"recorded_input": recorded, "serve_params": {**kwargs, _POST_PARSER: parser}, "tracer": tracer}

    if is_async:

        @functools.wraps(original)
        async def traced_async(*args: Any, **kwargs: Any) -> Any:
            tracer = _resolve_tracer(reincarn8)
            if tracer is None or not tracer.active or args:
                return await original(*args, **kwargs)
            kwargs = _materialized(kwargs)
            request = _ParseRequest()
            try:
                await unbound(_capturing_resource(request, True), **kwargs)
            except Exception:
                # The SDK refused the arguments (it raises the same live), or the stand-in no longer fits it.
                result = await original(*args, **kwargs)
                _untraced_report(tracer)
                return result
            options = prepared(tracer, request, kwargs)
            if options is None:
                _untraced_report(tracer)
                return await original(*args, **kwargs)
            return await trace_llm_call_async(adapter, original, args, kwargs, reincarn8, **options)

        traced: Any = traced_async
    else:

        @functools.wraps(original)
        def traced_sync(*args: Any, **kwargs: Any) -> Any:
            tracer = _resolve_tracer(reincarn8)
            if tracer is None or not tracer.active or args:
                return original(*args, **kwargs)
            kwargs = _materialized(kwargs)
            request = _ParseRequest()
            try:
                unbound(_capturing_resource(request, False), **kwargs)
            except Exception:
                result = original(*args, **kwargs)
                _untraced_report(tracer)
                return result
            options = prepared(tracer, request, kwargs)
            if options is None:
                _untraced_report(tracer)
                return original(*args, **kwargs)
            return trace_llm_call(adapter, original, args, kwargs, reincarn8, **options)

        traced = traced_sync
    try:
        setattr(traced, _WRAPPED_MARK, True)
        resource.parse = traced
    except Exception:
        pass
