"""LLM calls served from a recording: responses and streams rebuilt in the provider's shapes."""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from typing import Any

from ._served_errors import served_provider_error
from .llm._recorded import RecordedLlmCall

_NO_METHOD = "reincarn8: a stream served from a replay recording has no {}; iterate it instead"


class _ServedRequest:
    """The `request` of a served stream's response: no request was sent."""

    def __init__(self) -> None:
        self.headers: dict[str, str] = {}


class ServedHttpResponse:
    """The `response` of a served stream: there was no HTTP exchange, so the status is 200, the headers are empty
    and closing it closes the stream. The providers' stream helpers (chat.completions.stream, responses.stream)
    close it when they finish."""

    status_code = 200

    def __init__(self, stream: Any) -> None:
        self._stream = stream
        self.headers: dict[str, str] = {}
        #: The request it answered, as anthropic's beta stream helper reads it (request.headers, for which beta
        #: features were asked for): none was sent, so its headers are empty too.
        self.request = _ServedRequest()

    def close(self) -> None:
        self._stream._closed = True

    async def aclose(self) -> None:
        self._stream._closed = True


class ReplayStream:
    """A served stream: iterate it (or use it as a context manager) like the provider's Stream."""

    def __init__(self, items: list[Any]) -> None:
        self._items = items
        self._iterator: Iterator[Any] | None = None
        self._closed = False
        self.response = ServedHttpResponse(self)

    def _events(self) -> Iterator[Any]:
        for item in self._items:
            if self._closed:
                return
            yield item

    def __iter__(self) -> Iterator[Any]:
        if self._iterator is not None:
            raise RuntimeError("Cannot iterate over a consumed stream")
        self._iterator = self._events()
        return self._iterator

    def __next__(self) -> Any:
        if self._iterator is None:
            self._iterator = self._events()
        return next(self._iterator)

    def close(self) -> None:
        self._closed = True

    def __enter__(self) -> ReplayStream:
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    def until_done(self) -> ReplayStream:
        for _ in self:
            pass
        return self

    def tee(self, *_: Any) -> Any:
        raise RuntimeError(_NO_METHOD.format("tee()"))


class ReplayAsyncStream:
    """A served async stream: `async for` it like the provider's AsyncStream."""

    def __init__(self, items: list[Any]) -> None:
        self._items = items
        self._iterator: AsyncIterator[Any] | None = None
        self._closed = False
        self.response = ServedHttpResponse(self)

    async def _events(self) -> AsyncIterator[Any]:
        for item in self._items:
            if self._closed:
                return
            yield item

    def __aiter__(self) -> AsyncIterator[Any]:
        if self._iterator is not None:
            raise RuntimeError("Cannot iterate over a consumed stream")
        self._iterator = self._events()
        return self._iterator

    async def __anext__(self) -> Any:
        if self._iterator is None:
            self._iterator = self._events()
        return await self._iterator.__anext__()

    async def close(self) -> None:
        self._closed = True

    async def __aenter__(self) -> ReplayAsyncStream:
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    def tee(self, *_: Any) -> Any:
        raise RuntimeError(_NO_METHOD.format("tee()"))


def settle_llm_from_recording(adapter: Any, span: Any, params: dict[str, Any], streamed: bool, is_async: bool) -> Any:
    """Ends a replayed llm span without calling the provider; returns the served value or raises."""
    replay = span.replay
    source = replay.source
    if replay.action == "serve" and source is not None:
        ok, value = replay.session.served_outcome(source)
        if ok:
            recorded = source.span
            usage = recorded.get("usage") or {}
            call = RecordedLlmCall(
                span_id=recorded["spanId"],
                output=value,
                model=recorded.get("model"),
                start_time=recorded.get("startTime", ""),
                attributes=recorded.get("attributes") or {},
                input_tokens=usage.get("inputTokens"),
                output_tokens=usage.get("outputTokens"),
            )
            try:
                if streamed:
                    result = adapter.build_stream(adapter.replay_events(call, params), params, is_async)
                else:
                    result = adapter.build_response(adapter.replay_response(call, params), params, is_async)
            except Exception as error:
                # A parse() helper's parser refused the served response, as it would have refused it live.
                span.end(False, error=error)
                raise
            span.set_model(recorded.get("model"), recorded.get("provider") or adapter.provider)
            span.set_output(value)
            span.end(True, None)
            return result
        # An openai or anthropic call that failed raises the SDK's own error class, as it did live.
        value = served_provider_error(adapter.provider, value, source.span.get("error"))
        span.end(False, error=value)
        raise value
    error = replay.error or RuntimeError("reincarn8: replay refused this call")
    span.end(False, error=error)
    raise error
