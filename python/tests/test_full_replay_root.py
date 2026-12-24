"""A full replay (no from_span_id) serves the root too when it is an llm, tool or retrieval call, as the TypeScript
SDK does: a replay of a bare wrapped call makes no request and does not run the tool. Before, the root always ran
live, so a cassette test of a bare model call called the real API."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from helpers import make_trace
from llm_helpers import MockLlm, chat_completion
from reincarn8 import ReplaySetupError, wrap_openai
from reincarn8.testing import cassette_test


def _tool(r8: Any, runs: list[str], is_async: bool) -> Any:
    def lookup(city: str) -> str:
        runs.append(city)
        return f"{city}: 14°C"

    async def alookup(city: str) -> str:
        runs.append(city)
        return f"{city}: 14°C"

    return r8.wrap(alookup if is_async else lookup, name="lookup", kind="tool")


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_a_tool_root_is_served_in_a_full_replay(is_async: bool) -> None:
    r8, _ = make_trace()
    runs: list[str] = []
    lookup = _tool(r8, runs, is_async)
    rec = asyncio.run(r8.arecord(lambda: lookup("Oslo"))) if is_async else r8.record(lambda: lookup("Oslo"))
    assert rec.outcome.value == "Oslo: 14°C" and runs == ["Oslo"]

    runs.clear()
    if is_async:
        result = asyncio.run(r8.areplay(lambda: lookup("Oslo"), cassette=rec.cassette))
    else:
        result = r8.replay(lambda: lookup("Oslo"), cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C" and runs == []
    assert result.divergences == [] and result.calls == {"cached": 1, "live": 0, "blocked": 0}


def _ask(client: Any) -> Any:
    return client.chat.completions.create(model="gpt-4o-mini", messages=[{"role": "user", "content": "Umbrella?"}])


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_a_model_call_root_makes_no_request_in_a_full_replay(is_async: bool) -> None:
    r8, _ = make_trace()
    recording = MockLlm("openai").json(chat_completion("Yes, take one."))
    client = wrap_openai(recording.client(is_async=is_async), reincarn8=r8)
    rec = asyncio.run(r8.arecord(lambda: _ask(client))) if is_async else r8.record(lambda: _ask(client))
    assert rec.outcome.ok, rec.outcome.error
    assert [span["kind"] for span in rec.cassette["spans"]] == ["llm"]

    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=is_async), reincarn8=r8)
    if is_async:
        result = asyncio.run(r8.areplay(lambda: _ask(client), cassette=rec.cassette))
    else:
        result = r8.replay(lambda: _ask(client), cassette=rec.cassette)
    assert offline.requests == []
    assert result.outcome.ok and result.outcome.value.choices[0].message.content == "Yes, take one."
    assert result.divergences == [] and result.calls["cached"] == 1


def test_a_root_whose_output_was_set_with_set_output_is_refused_up_front() -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def lookup() -> str:
        r8.current_span().set_output("chosen")
        return "returned"

    rec = r8.record(lookup)
    assert rec.outcome.value == "returned"
    with pytest.raises(ReplaySetupError) as raised:
        r8.replay(lookup, cassette=rec.cassette)
    assert raised.value.code == "not_replayable" and "span.set_output()" in str(raised.value)


def test_an_agent_root_still_runs_and_its_calls_are_served() -> None:
    r8, _ = make_trace()
    runs: list[str] = []
    agent_runs: list[int] = []
    lookup = _tool(r8, runs, False)

    @r8.trace("agent")
    def agent() -> str:
        agent_runs.append(1)
        return lookup("Oslo")

    rec = r8.record(agent)
    runs.clear()
    agent_runs.clear()
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C" and agent_runs == [1] and runs == []
    assert result.calls == {"cached": 1, "live": 1, "blocked": 0}


def test_a_replay_from_the_root_itself_still_runs_it_live() -> None:
    r8, _ = make_trace()
    runs: list[str] = []
    lookup = _tool(r8, runs, False)
    rec = r8.record(lambda: lookup("Oslo"))
    root = rec.cassette["spans"][0]["spanId"]
    runs.clear()
    result = r8.replay(lambda: lookup("Oslo"), cassette=rec.cassette, from_span_id=root)
    assert result.outcome.value == "Oslo: 14°C" and runs == ["Oslo"]
    assert result.reached_replay_point and result.calls == {"cached": 0, "live": 1, "blocked": 0}


def test_a_cassette_test_of_a_bare_model_call_makes_no_request(tmp_path: Any) -> None:
    r8, _ = make_trace()
    path = tmp_path / "ask.json"
    recording = MockLlm("openai").json(chat_completion("Yes, take one."))
    recorded = cassette_test(lambda: _ask(wrap_openai(recording.client(), reincarn8=r8)), path, reincarn8=r8,
                             record="missing")
    assert recorded.mode == "recorded"

    offline = MockLlm("openai")
    replayed = cassette_test(lambda: _ask(wrap_openai(offline.client(), reincarn8=r8)), path, reincarn8=r8,
                             record="none")
    assert replayed.mode == "replayed" and offline.requests == []
    assert replayed.value.choices[0].message.content == "Yes, take one."


def test_an_agent_root_marked_replay_cache_is_served_in_a_full_replay() -> None:
    r8, _ = make_trace()
    agent_runs: list[int] = []

    @r8.trace("agent", replay="cache")
    def agent() -> str:
        agent_runs.append(1)
        return "Oslo: 14°C"

    rec = r8.record(agent)
    agent_runs.clear()
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C" and agent_runs == []
    assert result.divergences == [] and result.calls == {"cached": 1, "live": 0, "blocked": 0}


def test_a_tool_root_marked_replay_rerun_runs_live_in_a_full_replay() -> None:
    r8, _ = make_trace()
    runs: list[str] = []

    @r8.wrap(kind="tool", replay="rerun")
    def lookup(city: str) -> str:
        runs.append(city)
        return f"{city}: 14°C"

    rec = r8.record(lambda: lookup("Oslo"))
    runs.clear()
    result = r8.replay(lambda: lookup("Oslo"), cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C" and runs == ["Oslo"]
    assert result.divergences == [] and result.calls == {"cached": 0, "live": 1, "blocked": 0}
