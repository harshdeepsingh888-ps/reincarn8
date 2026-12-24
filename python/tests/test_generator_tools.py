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
    assert f"it returned {'an async iterable' if is_async else 'an iterator'}, whose values were not recorded" in str(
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


def _typescript_cassette(kind: str, attributes: dict[str, Any], **child: Any) -> dict[str, Any]:
    """A hand-made cassette shaped as the TypeScript SDK exports one: an agent span and one child, "step"."""
    span_base = {"startTime": "2026-12-24T09:00:00.000Z", "endTime": "2026-12-24T09:00:01.000Z", "status": "ok",
                 "model": None, "provider": None, "usage": {"inputTokens": None, "outputTokens": None,
                                                            "costUsd": None}}
    root = {"spanId": "a" * 16, "parentSpanId": None, "name": "agent", "kind": "agent", "sequence": 0,
            "attributes": {}, **span_base}
    step = {**span_base, "spanId": "b" * 16, "parentSpanId": "a" * 16, "name": "step", "kind": kind, "sequence": 1,
            "input": [], "attributes": attributes, **child}
    return {"format": "reincarn8.cassette", "version": 1, "exportedAt": span_base["endTime"],
            "trace": {"traceId": "1" * 32, "name": "agent", "status": "ok", "startedAt": span_base["startTime"],
                      "endedAt": span_base["endTime"], "durationMs": 1000, "spanCount": 2},
            "spans": [root, step]}


def _replay_typescript(cassette: dict[str, Any], kind: str) -> Any:
    r8, _ = make_trace()

    def agent() -> Any:
        with r8.trace("agent"):
            return r8.span(kind=kind, name="step")(lambda: "live")()

    return r8.replay(agent, cassette=cassette)


@pytest.mark.parametrize("attributes,reason", [
    ({SOURCE: "iterator"}, "it returned an iterator, whose values were not recorded"),
    ({SOURCE: "async_iterable"}, "it returned an async iterable, whose values were not recorded"),
    ({INCOMPLETE: True}, "its streamed result was cut short (the run stopped reading it), so what the caller got "
                         "was not recorded"),
], ids=["iterator", "async_iterable", "tool stream cut short"])
def test_a_typescript_tool_span_whose_values_were_not_recorded_is_refused(
    attributes: dict[str, Any], reason: str
) -> None:
    with pytest.raises(ReplaySetupError) as raised:
        _replay_typescript(_typescript_cassette("tool", attributes), "tool")
    assert raised.value.code == "not_replayable" and reason in str(raised.value)


def test_a_typescript_model_stream_left_early_is_still_served() -> None:
    cassette = _typescript_cassette("llm", {INCOMPLETE: True}, output="recorded")
    result = _replay_typescript(cassette, "llm")
    assert result.outcome.ok and result.outcome.value == "recorded", result.outcome.error


def test_without_captured_content_a_generator_span_has_no_output_source() -> None:
    r8, _ = make_trace(capture_content=False)

    @r8.span(kind="tool", name="tool")
    def numbers() -> Iterator[int]:
        yield 1

    rec = r8.record(r8.trace("agent")(lambda: list(numbers())))
    assert rec.outcome.value == [1]
    assert SOURCE not in _spans(rec.cassette)["tool"].get("attributes", {})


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
    with pytest.raises(ReplaySetupError, match="it returned an iterator, whose values were not recorded"):
        r8.replay(traced, cassette=rec.cassette)


@pytest.mark.parametrize("is_async", [False, True], ids=["generator", "async generator"])
def test_a_span_the_body_holds_across_a_yield_stays_the_active_one(is_async: bool) -> None:
    r8, _ = make_trace()
    seen: list[str] = []

    @r8.span(kind="tool", name="tool")
    def numbers() -> Iterator[int]:
        with r8.span("outer"):
            yield 1
            with r8.span("child"):
                pass
            yield 2

    @r8.span(kind="tool", name="tool")
    async def async_numbers() -> AsyncIterator[int]:
        with r8.span("outer"):
            yield 1
            with r8.span("child"):
                pass
            yield 2

    def agent() -> list[int]:
        if not is_async:
            values = []
            for value in numbers():
                seen.append(r8.current_span().span_id)  # the caller's span between steps, not the body's
                values.append(value)
            return values

        async def go() -> list[int]:
            values = []
            async for value in async_numbers():
                seen.append(r8.current_span().span_id)
                values.append(value)
            return values

        return asyncio.run(go())

    rec = r8.record(r8.trace("agent")(agent))
    assert rec.outcome.value == [1, 2]
    spans = _spans(rec.cassette)
    assert spans["outer"]["parentSpanId"] == spans["tool"]["spanId"]
    assert spans["child"]["parentSpanId"] == spans["outer"]["spanId"]
    assert seen == [spans["agent"]["spanId"]] * 2


def test_a_generator_never_read_ends_its_span_when_it_is_let_go() -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool", name="tool")
    def numbers() -> Iterator[int]:
        yield 1

    def agent() -> str:
        return type(numbers()).__name__  # made and dropped, as a framework that only formats a result would

    rec = r8.record(r8.trace("agent")(agent))
    assert rec.outcome.value == "generator"
    span = _spans(rec.cassette)["tool"]
    assert span["status"] == "ok" and span["attributes"][INCOMPLETE] is True
    assert span["attributes"][SOURCE] == "iterator"


def test_a_generator_tool_after_the_replay_point_is_blocked_unless_it_may_run_live() -> None:
    from reincarn8 import ReplayBlockedError

    r8, _ = make_trace()
    ran: list[str] = []

    @r8.span(kind="tool")
    def plan() -> str:
        return "search"

    @r8.span(kind="tool")
    def search(query: str) -> Iterator[str]:
        ran.append(query)
        yield f"result for {query}"

    agent = r8.trace("agent")(lambda: [plan(), *search("umbrella")])
    rec = r8.record(agent)
    point = _spans(rec.cassette)["plan"]["spanId"]
    ran.clear()
    blocked = r8.replay(agent, cassette=rec.cassette, from_span_id=point)
    assert isinstance(blocked.outcome.error, ReplayBlockedError) and ran == []
    allowed = r8.replay(agent, cassette=rec.cassette, from_span_id=point, live_tools=["search"])
    assert allowed.outcome.value == ["search", "result for umbrella"] and ran == ["umbrella"]


def _streaming(r8: Any, is_async: bool) -> Any:
    """An agent whose traced function returns a generator unread: record and replay would end it unread."""

    @r8.trace("agent")
    def numbers() -> Iterator[int]:
        yield 1

    @r8.trace("agent")
    async def async_numbers() -> AsyncIterator[int]:
        yield 1

    return async_numbers if is_async else numbers


@pytest.mark.parametrize("is_async", [False, True], ids=["generator", "async generator"])
@pytest.mark.parametrize("method", ["record", "arecord", "replay", "areplay"])
def test_record_and_replay_refuse_a_function_that_returns_a_generator(method: str, is_async: bool) -> None:
    r8, _ = make_trace()
    good = r8.record(r8.trace("agent")(lambda: [1]))
    agent = _streaming(r8, is_async)
    kwargs = {"cassette": good.cassette} if "replay" in method else {}
    call = getattr(r8, method)
    with pytest.raises(TypeError) as raised:
        if method.startswith("a"):
            asyncio.run(call(agent, **kwargs))
        else:
            call(agent, **kwargs)
    message = str(raised.value)
    kind = "an async generator" if is_async else "a generator"
    assert message.startswith(f"r8.{method} ran a function that returned {kind}, which it would end before reading")
    if is_async:
        assert f"then await r8.{method}(run)" in message
    else:
        assert f"e.g. r8.{method}(lambda: list(agent()))" in message


def test_a_generator_record_refuses_closes_the_generator_first() -> None:
    r8, _ = make_trace()
    closed: list[bool] = []

    def numbers() -> Iterator[int]:
        try:
            yield 1
        finally:
            closed.append(True)

    stream = numbers()
    next(stream)  # started, so closing it runs its finally
    with pytest.raises(TypeError, match=r"r8\.record ran a function that returned a generator"):
        r8.record(lambda: stream)
    assert closed == [True]


def test_cassette_test_s_record_path_refuses_a_generator_too(tmp_path: Any) -> None:
    from reincarn8.testing import cassette_test

    r8, _ = make_trace()
    path = tmp_path / "agent.json"
    with pytest.raises(TypeError, match=r"cassette_test ran a function that returned a generator"):
        cassette_test(_streaming(r8, False), path, reincarn8=r8, record="all")
    assert not path.exists()
