"""A span's input is what the function was called with: taken when the call starts, not when the span ends.

Agents mutate their arguments all the time (a state dict, a messages list appended to inside a step); a
recording of the later state would make the replay, which compares the call-time input, diverge on a call
it should serve.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import Reincarn8
from reincarn8._serialize import serialize_payload


def span_named(cassette: dict, name: str) -> dict:
    return next(span for span in cassette["spans"] if span["name"] == name)


def memo_agent(r8: Reincarn8, ran: list[str], replay: str | None) -> Any:
    """The reviewer's repro: a tool that writes into the memo it is given."""

    @r8.wrap(kind="tool", **({} if replay is None else {"replay": replay}))
    def remember(city: str, memo: dict) -> str:
        ran.append(f"remember {city}")
        memo["city"] = city
        return "ok"

    @r8.wrap(kind="tool")
    def plain(city: str, memo: dict) -> str:
        ran.append(f"plain {city}")
        return f"{city} after {memo.get('city', 'nothing')}"

    @r8.trace("ask")
    def ask() -> str:
        memo: dict = {}
        remember("Oslo", memo)
        return plain("Rome", memo)

    return ask


@pytest.mark.parametrize("replay", [None, "rerun"])
def test_a_function_that_mutates_its_argument_records_the_call_time_value(replay: str | None) -> None:
    r8, _ = make_trace()
    ran: list[str] = []
    rec = r8.record(memo_agent(r8, ran, replay))
    assert rec.outcome.ok
    assert span_named(rec.cassette, "remember")["input"] == ["Oslo", {}]
    assert span_named(rec.cassette, "plain")["input"] == ["Rome", {"city": "Oslo"}]

    ran.clear()
    result = r8.replay(memo_agent(r8, ran, replay), cassette=rec.cassette)
    if replay == "rerun":
        # Run again: it writes into the memo again, so the next call matches and is served.
        assert result.divergences == []
        assert result.outcome.ok
        assert ran == ["remember Oslo"]
    else:
        # Served: remember matches its recorded call-time input (before this fix it did not). Served, it does
        # not write into the memo, so plain really is called with another input than in the recording.
        assert [(d.kind, d.name) for d in result.divergences] == [("input_mismatch", "plain")]
        assert next(step for step in result.steps if step.name == "remember").mode == "cached"
        assert ran == []


def test_a_list_appended_to_inside_the_function_is_recorded_as_it_was_at_the_call() -> None:
    r8, _ = make_trace()

    # Run again in a replay: served, it would not append, and the 2nd call would get another list.
    @r8.wrap(kind="llm", replay="rerun")
    def step(messages: list) -> int:
        messages.append("assistant: done")
        return len(messages)

    @r8.trace("agent")
    def agent() -> int:
        messages = ["user: hi"]
        step(messages)
        return step(messages)

    rec = r8.record(agent)
    steps = [span["input"] for span in rec.cassette["spans"] if span["name"] == "step"]
    assert steps == [[["user: hi"]], [["user: hi", "assistant: done"]]]
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.divergences == []
    assert result.outcome.value == 3


async def test_an_async_tool_that_mutates_its_argument_across_an_await() -> None:
    r8, _ = make_trace()

    @r8.wrap(kind="tool")
    async def fetch_into(state: dict) -> str:
        await asyncio.sleep(0)
        state["weather"] = "rain"
        state["city"] = state["city"].upper()
        return state["weather"]

    @r8.trace("agent")
    async def agent() -> str:
        return await fetch_into({"city": "Oslo"})

    rec = await r8.arecord(agent)
    assert span_named(rec.cassette, "fetch_into")["input"] == [{"city": "Oslo"}]
    result = await r8.areplay(agent, cassette=rec.cassette)
    assert result.divergences == []
    assert result.outcome.value == "rain"


def test_a_function_that_raises_after_mutating_its_argument_records_the_call_time_value() -> None:
    r8, _ = make_trace()

    @r8.wrap(kind="tool")
    def failing(memo: dict) -> None:
        memo["tries"] += 1
        raise TimeoutError("timeout")

    rec = r8.record(r8.trace("agent")(lambda: failing({"tries": 0})))
    assert not rec.outcome.ok
    assert span_named(rec.cassette, "failing")["input"] == [{"tries": 0}]


def test_a_streamed_llm_call_records_the_messages_as_they_were_at_the_call() -> None:
    pytest.importorskip("openai")
    from llm_helpers import MockLlm, chat_chunks
    from reincarn8 import wrap_openai

    def run(r8: Reincarn8, mock: Any) -> Any:
        client = wrap_openai(mock.client(False), reincarn8=r8)

        @r8.trace("agent")
        def agent() -> int:
            messages = [{"role": "user", "content": "hello"}]
            stream = client.chat.completions.create(model="gpt-4o-mini", messages=messages, stream=True)
            # The caller appends to the same list before reading the stream.
            messages.append({"role": "assistant", "content": "(streaming)"})
            return len(list(stream))

        return agent

    r8, _ = make_trace()
    recording = MockLlm("openai")
    recording.sse(chat_chunks())
    rec = r8.record(run(r8, recording))
    assert rec.outcome.ok, rec.outcome.error
    llm = next(span for span in rec.cassette["spans"] if span["kind"] == "llm")
    assert llm["input"]["messages"] == [{"role": "user", "content": "hello"}]

    offline = MockLlm("openai")
    result = r8.replay(run(r8, offline), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == []
    assert result.calls["cached"] == 1


def big_agent(r8: Reincarn8, big: str) -> Any:
    @r8.wrap(kind="tool")
    def tool(text: str, memo: list) -> int:
        memo.append(text)
        return len(text)

    return r8.trace("agent")(lambda: tool(big, []))


def test_an_input_over_the_size_limit_is_cut_at_the_call_keeps_its_sha256_and_is_compared() -> None:
    limit = 1024
    r8, _ = make_trace(max_payload_bytes=limit)
    # Over the limit, under 8 times it: the marker carries the whole value's sha256.
    big = "x" * 3000
    rec = r8.record(big_agent(r8, big))
    expected = serialize_payload([big, []], limit)
    assert expected is not None and expected.truncated
    # Exactly what serializing the call-time arguments gives: the same marker and sha256 as before this change.
    recorded = span_named(rec.cassette, "tool")["input"]
    assert recorded == expected.value
    assert isinstance(recorded["sha256"], str)

    same = r8.replay(big_agent(r8, big), cassette=rec.cassette)
    assert same.divergences == []
    assert same.inputs_verified is True
    assert same.calls["cached"] == 1

    # Another string of the same length: the hashes differ.
    other = r8.replay(big_agent(r8, "y" * 3000), cassette=rec.cassette)
    assert [(d.kind, d.name) for d in other.divergences] == [("input_mismatch", "tool")]


def test_an_input_over_8_times_the_size_limit_has_no_sha256_and_is_not_compared() -> None:
    limit = 1024
    r8, _ = make_trace(max_payload_bytes=limit)
    big = "x" * 10_000
    rec = r8.record(big_agent(r8, big))
    expected = serialize_payload([big, []], limit)
    recorded = span_named(rec.cassette, "tool")["input"]
    assert expected is not None and recorded == expected.value
    assert "sha256" not in recorded
    result = r8.replay(big_agent(r8, "y" * 10_000), cassette=rec.cassette)
    assert result.divergences == []
    assert result.inputs_verified is False


class Counted:
    """An argument that counts how often serialization reads it."""

    def __init__(self) -> None:
        self.reads = 0

    def model_dump(self, **_kwargs: Any) -> dict:
        self.reads += 1
        return {"city": "Oslo"}


@pytest.mark.parametrize("options", [{"enabled": False}, {"api_key": ""}])
def test_a_span_that_is_never_exported_does_not_serialize_its_input(
    options: dict, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REINCARN8_API_KEY", raising=False)
    r8 = Reincarn8(logger=lambda _p: None, **options)
    value = Counted()

    @r8.wrap(kind="tool")
    def tool(arg: Counted) -> bool:
        return arg is value

    assert r8.trace("agent")(lambda: tool(value))() is True
    assert value.reads == 0


def test_a_recorded_input_is_read_once_when_the_call_starts() -> None:
    r8, _ = make_trace()
    value = Counted()
    reads_at_call: list[int] = []

    @r8.wrap(kind="tool")
    def tool(arg: Counted) -> None:
        reads_at_call.append(arg.reads)

    r8.trace("agent")(lambda: tool(value))()
    r8.flush()
    assert reads_at_call == [1]
    assert value.reads == 1


def test_a_value_mutated_after_set_output_records_its_state_when_it_was_set() -> None:
    r8, _ = make_trace()

    @r8.trace("agent")
    def agent() -> None:
        with r8.span("step", kind="tool") as span:
            result = {"status": "draft"}
            span.set_output(result)
            result["status"] = "sent"

    rec = r8.record(agent)
    assert span_named(rec.cassette, "step")["output"] == {"status": "draft"}


def test_a_root_input_mutated_inside_the_trace_records_the_call_time_value() -> None:
    r8, _ = make_trace()
    state = {"turns": ["hi"]}

    def agent() -> None:
        with r8.trace("agent", input=state):
            state["turns"].append("bye")

    rec = r8.record(agent)
    assert span_named(rec.cassette, "agent")["input"] == {"turns": ["hi"]}
