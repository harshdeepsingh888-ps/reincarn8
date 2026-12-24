"""A traced function that returns a generator or an async generator: the span stays open while the caller reads it,
so the body's spans nest, its error is the span's, and a consumer that stops early marks it incomplete. Its values
are not recorded (reincarn8.output.source is "iterator" or "async_iterable"), so a replay refuses it rather than
serving something else as a success."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterator
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import ReplaySetupError, agno_tool_hook

SOURCE = "reincarn8.output.source"
INCOMPLETE = "reincarn8.stream.incomplete"


def _spans(cassette: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {span["name"]: span for span in cassette["spans"]}


def _tools(r8: Any, how: str) -> tuple[Any, Any]:
    """A sync and an async tool that yield 1, 2 (raising between them when asked), opening a span in the body."""

    def numbers(fail: bool) -> Iterator[int]:
        with r8.span("inner", kind="function"):
            pass
        yield 1
        if fail:
            raise ValueError("boom in the generator")
        yield 2

    async def async_numbers(fail: bool) -> AsyncIterator[int]:
        with r8.span("inner", kind="function"):
            pass
        yield 1
        if fail:
            raise ValueError("boom in the async generator")
        yield 2

    if how == "span":
        return r8.span(kind="tool", name="tool")(numbers), r8.span(kind="tool", name="tool")(async_numbers)
    if how == "wrap":
        return r8.wrap(numbers, name="tool", kind="tool"), r8.wrap(async_numbers, name="tool", kind="tool")

    # A plain function that returns a generator, and a coroutine function that returns an async generator.
    def returns_generator(fail: bool) -> Iterator[int]:
        return numbers(fail)

    async def returns_async_generator(fail: bool) -> AsyncIterator[int]:
        return async_numbers(fail)

    return (r8.span(kind="tool", name="tool")(returns_generator),
            r8.span(kind="tool", name="tool")(returns_async_generator))


def _read(tool: Any, async_tool: Any, is_async: bool, fail: bool, how: str) -> Any:
    try:
        if not is_async:
            return list(tool(fail))

        async def go() -> list[int]:
            stream = async_tool(fail)
            if how == "returns":
                stream = await stream
            return [item async for item in stream]

        return asyncio.run(go())
    except ValueError as error:
        return f"raised: {error}"


HOWS = ["span", "wrap", "returns"]


@pytest.mark.parametrize("is_async", [False, True], ids=["generator", "async generator"])
@pytest.mark.parametrize("how", HOWS)
def test_the_span_lasts_while_the_generator_runs_and_has_no_output(how: str, is_async: bool) -> None:
    r8, _ = make_trace()
    tool, async_tool = _tools(r8, how)
    rec = r8.record(r8.trace("agent")(lambda: _read(tool, async_tool, is_async, False, how)))
    assert rec.outcome.value == [1, 2]
    spans = _spans(rec.cassette)
    assert spans["tool"]["status"] == "ok"
    assert "output" not in spans["tool"]
    assert spans["tool"]["attributes"][SOURCE] == ("async_iterable" if is_async else "iterator")
    assert INCOMPLETE not in spans["tool"]["attributes"]
    assert spans["inner"]["parentSpanId"] == spans["tool"]["spanId"]  # the body runs inside the tool's span
    assert spans["inner"]["endTime"] <= spans["tool"]["endTime"]


@pytest.mark.parametrize("is_async", [False, True], ids=["generator", "async generator"])
@pytest.mark.parametrize("how", HOWS)
def test_an_error_in_the_generator_is_the_span_s_and_its_replay_is_refused(how: str, is_async: bool) -> None:
    r8, _ = make_trace()
    tool, async_tool = _tools(r8, how)
    agent = r8.trace("agent")(lambda: _read(tool, async_tool, is_async, True, how))
    rec = r8.record(agent)
    kind = "async generator" if is_async else "generator"
    assert rec.outcome.value == f"raised: boom in the {kind}"
    span = _spans(rec.cassette)["tool"]
    assert span["status"] == "error"
    assert span["error"]["type"] == "ValueError" and span["error"]["message"] == f"boom in the {kind}"
    with pytest.raises(ReplaySetupError) as raised:
        r8.replay(agent, cassette=rec.cassette)
    assert raised.value.code == "not_replayable"
    assert f"it returned {'an async generator' if is_async else 'a generator'}, whose values were not recorded" in str(
        raised.value)


def _stopped(stop: str) -> dict[str, Any]:
    r8, _ = make_trace()
    tool, async_tool = _tools(r8, "span")

    def sync_agent() -> None:
        stream = tool(False)
        for _ in stream:
            break
        if stop == "close":
            stream.close()
        else:
            del stream  # let go: CPython closes it at once

    async def async_agent() -> None:
        stream = async_tool(False)
        async for _ in stream:
            break
        if stop == "aclose":
            await stream.aclose()
        # else left for the event loop's finalizer, as a task asyncio.run cancels before it returns

    agent = sync_agent if stop in ("break", "close") else (lambda: asyncio.run(async_agent()))
    rec = r8.record(r8.trace("agent")(agent))
    assert rec.outcome.ok, rec.outcome.error
    return _spans(rec.cassette)["tool"]


@pytest.mark.parametrize("stop", ["break", "close", "aclose", "async break"])
def test_a_generator_stopped_early_ends_its_span_incomplete(stop: str) -> None:
    span = _stopped(stop)
    assert span["status"] == "ok"
    assert span["attributes"][INCOMPLETE] is True
    assert "output" not in span


def test_send_throw_and_the_return_value_reach_the_generator() -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def echo() -> Any:
        received = []
        while True:
            try:
                value = yield len(received)
            except KeyError:
                received.append("thrown")
                continue
            if value is None:
                return received
            received.append(value)

    def agent() -> Any:
        stream = echo()
        assert next(stream) == 0
        assert stream.send("a") == 1
        assert stream.throw(KeyError("k")) == 2
        try:
            stream.send(None)
        except StopIteration as stop:
            return stop.value
        return None

    rec = r8.record(r8.trace("agent")(agent))
    assert rec.outcome.value == ["a", "thrown"]
    assert _spans(rec.cassette)["echo"]["status"] == "ok"


@pytest.mark.parametrize("source,reason", [
    ("iterator", "it returned a generator, whose values were not recorded"),
    ("async_iterable", "it returned an async generator, whose values were not recorded"),
])
def test_a_typescript_span_with_an_iterable_output_source_is_refused(source: str, reason: str) -> None:
    span_base = {"startTime": "2026-12-24T09:00:00.000Z", "endTime": "2026-12-24T09:00:01.000Z", "status": "ok",
                 "model": None, "provider": None, "usage": {"inputTokens": None, "outputTokens": None,
                                                            "costUsd": None}}
    root = {"spanId": "a" * 16, "parentSpanId": None, "name": "agent", "kind": "agent", "sequence": 0,
            "attributes": {}, **span_base}
    tool = {"spanId": "b" * 16, "parentSpanId": "a" * 16, "name": "search", "kind": "tool", "sequence": 1,
            "input": [], "attributes": {SOURCE: source}, **span_base}
    cassette = {"format": "reincarn8.cassette", "version": 1, "exportedAt": span_base["endTime"],
                "trace": {"traceId": "1" * 32, "name": "agent", "status": "ok", "startedAt": span_base["startTime"],
                          "endedAt": span_base["endTime"], "durationMs": 1000, "spanCount": 2},
                "spans": [root, tool]}
    r8, _ = make_trace()

    def agent() -> None:
        with r8.trace("agent"):
            r8.span(kind="tool", name="search")(lambda: None)()

    with pytest.raises(ReplaySetupError) as raised:
        r8.replay(agent, cassette=cassette)
    assert raised.value.code == "not_replayable" and reason in str(raised.value)


def test_an_agno_generator_tool_that_raised_is_recorded_failed_and_its_replay_refused() -> None:
    r8, _ = make_trace()
    hook = agno_tool_hook(r8)

    def search(query: str) -> Iterator[str]:
        yield f"first result for {query}"
        raise ConnectionError("search backend down")

    def agent() -> Any:
        try:
            return list(hook("search", search, {"query": "umbrella"}))
        except ConnectionError as error:
            return f"raised: {error}"

    traced = r8.trace("agent")(agent)
    rec = r8.record(traced)
    assert rec.outcome.value == "raised: search backend down"
    span = _spans(rec.cassette)["search"]
    assert span["status"] == "error" and span["error"]["type"] == "ConnectionError"
    assert span["attributes"][SOURCE] == "iterator" and "output" not in span
    # Before this, the replay served the generator's repr as the tool's value: a silent success.
    with pytest.raises(ReplaySetupError, match="it returned a generator, whose values were not recorded"):
        r8.replay(traced, cassette=rec.cassette)
