"""A replay run by one Reincarn8 client while the agent is traced with another (#77).

Each client sees only its own replay, so an agent traced with its module's client and replayed by a new one makes
every call live. The replaying client says so: a warning at the first span another client opens, and, if the replay
diverges, an other_client divergence first, which names the fix.
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path

import pytest

from reincarn8 import Reincarn8
from reincarn8 import _tracer as tracer_module
from reincarn8._replay_messages import no_own_span_message, nothing_recorded_message, other_client_message
from reincarn8.testing import cassette_test


def make_agent(r8: Reincarn8):
    """A weather agent traced with `r8`: a trace with one tool call."""
    get_weather = r8.wrap(lambda city: {"city": city, "sky": "rain"}, name="get_weather", kind="tool")

    def agent() -> str:
        with r8.trace("weather-agent"):
            return get_weather("Oslo")["sky"]

    return agent


def record(r8: Reincarn8, fn) -> dict:
    result = r8.record(fn)
    assert result.cassette is not None
    return result.cassette


def kinds(result) -> list[str]:
    return [divergence.kind for divergence in result.divergences]


def warnings(caplog: pytest.LogCaptureFixture) -> list[str]:
    messages = [record.getMessage() for record in caplog.records if record.name == "reincarn8"]
    return [message for message in messages if "different Reincarn8 client" in message]


def test_a_replay_by_another_client_than_the_agents_says_so_first(caplog: pytest.LogCaptureFixture) -> None:
    agents_r8 = Reincarn8(enabled=False)
    agent = make_agent(agents_r8)
    cassette = record(agents_r8, agent)

    with caplog.at_level(logging.WARNING, logger="reincarn8"):
        result = Reincarn8(enabled=False).replay(agent, cassette=cassette)

    assert result.calls == {"cached": 0, "live": 0, "blocked": 0}
    assert kinds(result)[0] == "other_client"
    assert "missing_call" in kinds(result)
    first = result.divergences[0]
    # The agent's client is disabled, so each of its calls is a root span: the trace, then the tool.
    assert (first.span_kind, first.name) == ("agent", "weather-agent")
    assert first.message == other_client_message("agent", "weather-agent", 1)
    assert len(warnings(caplog)) == 1  # Once per replay, not once per span.


def test_the_agents_own_client_replays_with_no_warning(caplog: pytest.LogCaptureFixture) -> None:
    r8 = Reincarn8(enabled=False)
    agent = make_agent(r8)
    cassette = record(r8, agent)

    with caplog.at_level(logging.WARNING, logger="reincarn8"):
        result = r8.replay(agent, cassette=cassette)

    assert result.divergences == []
    assert result.calls["cached"] == 1
    assert warnings(caplog) == []


def test_a_second_client_used_on_purpose_leaves_a_matching_replay_clean(caplog: pytest.LogCaptureFixture) -> None:
    r8 = Reincarn8(enabled=False)
    other = Reincarn8(enabled=False)
    audit = other.wrap(lambda event: None, name="audit", kind="tool")
    inner = make_agent(r8)

    def agent() -> str:
        audit("start")  # Another project's client: its call runs live, and the replay is not about it.
        return inner()

    cassette = record(r8, agent)
    with caplog.at_level(logging.WARNING, logger="reincarn8"):
        result = r8.replay(agent, cassette=cassette)

    assert result.divergences == []
    assert len(warnings(caplog)) == 1


def test_a_function_that_opens_no_span_gets_the_hint() -> None:
    r8 = Reincarn8(enabled=False)
    cassette = record(r8, make_agent(r8))

    result = r8.replay(lambda: "rain", cassette=cassette)

    assert kinds(result) == ["other_client", "missing_call"]
    assert result.divergences[0].message == no_own_span_message()
    assert result.divergences[0].source_span_id == cassette["spans"][0]["spanId"]


def test_nested_replays_restore_the_outer_one() -> None:
    outer_r8, inner_r8, third = Reincarn8(enabled=False), Reincarn8(enabled=False), Reincarn8(enabled=False)
    outer_cassette = record(outer_r8, make_agent(outer_r8))
    inner_agent = make_agent(inner_r8)
    inner_cassette = record(inner_r8, inner_agent)
    stray = third.wrap(lambda: None, name="stray", kind="tool")
    seen = {}

    def fn() -> None:
        seen["inner"] = inner_r8.replay(inner_agent, cassette=inner_cassette)
        stray()  # After the inner replay: the outer one is in progress again.

    result = outer_r8.replay(fn, cassette=outer_cassette)

    assert seen["inner"].divergences == []  # The inner client's own spans are not another client's to it.
    assert result.divergences[0].message == other_client_message("tool", "stray", 0)
    assert tracer_module._ACTIVE_REPLAY.get() is None


def test_an_exception_in_fn_leaves_no_replay_in_progress() -> None:
    r8 = Reincarn8(enabled=False)
    cassette = record(r8, make_agent(r8))

    def fails() -> None:
        raise ValueError("boom")

    result = r8.replay(fails, cassette=cassette)

    assert result.outcome.ok is False
    assert tracer_module._ACTIVE_REPLAY.get() is None


def test_async_tasks_carry_the_replay_to_another_clients_spans() -> None:
    agents_r8 = Reincarn8(enabled=False)
    get_weather = agents_r8.wrap(lambda city: "rain", name="get_weather", kind="tool")

    async def call() -> str:
        return get_weather("Oslo")

    async def agent() -> str:
        return await asyncio.create_task(call())  # A task runs in a copy of the context.

    replayer = Reincarn8(enabled=False)
    cassette = record(replayer, make_agent(replayer))

    result = asyncio.run(replayer.areplay(agent, cassette=cassette))

    assert result.divergences[0].message == other_client_message("tool", "get_weather", 0)
    assert tracer_module._ACTIVE_REPLAY.get() is None


def test_recording_through_another_client_writes_no_cassette(tmp_path: Path) -> None:
    agent = make_agent(Reincarn8(enabled=False))
    path = tmp_path / "weather.cassette.json"

    with pytest.raises(AssertionError) as raised:
        cassette_test(agent, path, reincarn8=Reincarn8(enabled=False), record="all")

    assert str(raised.value) == nothing_recorded_message()
    assert not path.exists()


def test_a_cassette_test_replayed_through_another_client_fails_with_the_fix(tmp_path: Path) -> None:
    agents_r8 = Reincarn8(enabled=False)
    agent = make_agent(agents_r8)
    path = tmp_path / "weather.cassette.json"
    cassette_test(agent, path, reincarn8=agents_r8, record="all")

    with pytest.raises(AssertionError) as raised:
        cassette_test(agent, path, reincarn8=Reincarn8(enabled=False), record="none")

    assert other_client_message("agent", "weather-agent", 1) in str(raised.value)
    assert "record the cassette again" not in str(raised.value)  # Recording through that client fails too.


def test_a_cassette_test_that_diverges_otherwise_keeps_the_rerecord_hint(tmp_path: Path) -> None:
    r8 = Reincarn8(enabled=False)
    path = tmp_path / "weather.cassette.json"
    cassette_test(make_agent(r8), path, reincarn8=r8, record="all")

    with pytest.raises(AssertionError) as raised:
        cassette_test(lambda: r8.wrap(lambda: None, name="other", kind="tool")(), path, reincarn8=r8, record="none")

    assert "other_client" not in str(raised.value)
    assert "record the cassette again" in str(raised.value)
