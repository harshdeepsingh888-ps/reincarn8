"""r8.find_break: the same cases as the TypeScript SDK's find-break.test.ts."""

from __future__ import annotations

import asyncio
import re
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import FindBreakResult, Reincarn8, ReplaySetupError
from reincarn8.testing import OutcomeMatcher, output_matches, satisfies, tool_called, tool_not_called


class Booking:
    """A booking agent: plan, look the city up, take some notes, pick the city to book, book it,
    reply. The buggy version picks a misspelt city, so booking fails; the fixed one picks it right.
    Live llm steps report usage."""

    def __init__(self, r8: Reincarn8, *, fixed: bool, notes: int = 0, retried: bool = False) -> None:
        self.calls = {"llm": 0, "lookup": 0, "book": 0}

        def llm(name: str, prompt: str, answer: str) -> str:
            @r8.span(name, kind="llm")
            def call(prompt: str) -> str:
                self.calls["llm"] += 1
                r8.current_span().set_usage(input_tokens=10, output_tokens=2, cost_usd=0.001)
                return answer

            return call(prompt)

        @r8.span("plan", kind="llm")
        def rate_limited(prompt: str) -> str:
            raise RuntimeError("Error code: 429 - rate limited")

        @r8.span(kind="tool")
        def lookup(city: str) -> dict[str, Any]:
            self.calls["lookup"] += 1
            return {"city": city, "hotels": 3}

        @r8.span(kind="tool")
        def book(city: str) -> dict[str, Any]:
            self.calls["book"] += 1
            if city != "Paris":
                raise ValueError(f"no such city: {city}")
            return {"booked": city}

        @r8.trace("agent")
        def agent() -> str:
            if retried:  # The first plan call is rate limited, and retried.
                try:
                    rate_limited("plan the trip")
                except Exception:
                    pass
            llm("plan", "plan the trip", "look Paris up, then book it")
            lookup("Paris")
            for note in range(1, notes + 1):
                llm("note", f"note {note}", f"noted {note}")
            city = llm("pick", "which city to book?", "Paris" if fixed else "Pariss")
            book(city)
            return llm("reply", f"booked {city}", f"Booked {city}.")

        self.run = agent


def record_failure(notes: int = 0) -> dict[str, Any]:
    r8, _ = make_trace()
    recorded = r8.record(Booking(r8, fixed=False, notes=notes).run)
    assert not recorded.outcome.ok and recorded.cassette is not None
    cassette = recorded.cassette

    def named(name: str) -> list[dict[str, Any]]:
        return [span for span in cassette["spans"] if span["name"] == name]

    return {
        "cassette": cassette,
        "plan": named("plan")[0],
        "notes": named("note"),
        "pick": named("pick")[0],
        "book": named("book")[0],
    }


def summary(result: FindBreakResult) -> dict[str, Any]:
    return {
        "found": None if result.found is None else result.found.name,
        "stopped_by": result.stopped_by,
        "attempts": [(attempt.name, attempt.status) for attempt in result.attempts],
    }


def test_linear_walks_back_from_the_failure_to_the_first_success() -> None:
    source = record_failure()
    r8, transport = make_trace()
    agent = Booking(r8, fixed=True)

    result = r8.find_break(agent.run, cassette=source["cassette"], live_tools=["book"])

    # The lookup tool may not run live, so it is skipped, never replayed from.
    assert [c.name for c in result.candidates] == ["plan", "pick", "book"]
    assert [s.name for s in result.skipped] == ["lookup"]
    # From book, the recorded "Pariss" is served and booking fails again; from pick, the fixed
    # agent picks Paris and the run succeeds.
    assert summary(result) == {
        "found": "pick",
        "stopped_by": "found",
        "attempts": [("book", "failed"), ("pick", "succeeded")],
    }
    assert result.found is not None and result.found.span_id == source["pick"]["spanId"]
    assert result.source_trace_id == source["cassette"]["trace"]["traceId"]
    assert "no such city: Pariss" in (result.attempts[0].error or "")
    assert agent.calls["lookup"] == 0

    # The successful replay was sent as a trace of its own, to make a test of.
    r8.flush()
    replayed = [span for span in transport.spans if span["traceId"] == result.found.replay_trace_id]
    assert next(span for span in replayed if span.get("parentSpanId") is None)["status"] == "ok"
    assert result.attempts[1].replay_trace_id == result.found.replay_trace_id

    # Spent: only the live steps. From pick, pick and reply ran live; plan was served.
    assert result.attempts[1].usage == {"input_tokens": 20, "output_tokens": 4, "cost_usd": pytest.approx(0.002)}
    assert result.attempts[1].calls == {"cached": 2, "live": 4, "blocked": 0}


def test_a_failed_call_the_run_recovered_from_is_not_where_it_failed() -> None:
    # A rate-limited plan call, retried: the run went on, so the failure point is book, not the 429.
    r8, _ = make_trace()
    recorded = r8.record(Booking(r8, fixed=False, retried=True).run)
    assert recorded.cassette is not None
    failed = [span["name"] for span in recorded.cassette["spans"] if span["status"] == "error"]
    assert failed == ["agent", "plan", "book"]

    result = r8.find_break(Booking(r8, fixed=True, retried=True).run, cassette=recorded.cassette,
                           live_tools=["book"])

    assert [c.name for c in result.candidates] == ["plan", "plan", "pick", "book"]
    assert summary(result) == {
        "found": "pick",
        "stopped_by": "found",
        "attempts": [("book", "failed"), ("pick", "succeeded")],
    }


def test_bisect_finds_the_same_step_by_halving_the_candidates() -> None:
    source = record_failure(6)
    r8, _ = make_trace()
    linear = r8.find_break(Booking(r8, fixed=True, notes=6).run, cassette=source["cassette"],
                           live_tools=["book"], max_attempts=20)
    bisect = r8.find_break(Booking(r8, fixed=True, notes=6).run, cassette=source["cassette"],
                           live_tools=["book"], strategy="bisect")

    assert len(bisect.candidates) == 9  # plan, six notes, pick, book
    assert linear.found is not None and linear.found.span_id == source["pick"]["spanId"]
    assert bisect.found is not None and bisect.found.span_id == source["pick"]["spanId"]
    assert bisect.strategy == "bisect"
    # Successes are plan..pick (0-7), book (8) fails: the middle (4, a note), then 7, then 8.
    assert summary(bisect) == {
        "found": "pick",
        "stopped_by": "found",
        "attempts": [("note", "succeeded"), ("pick", "succeeded"), ("book", "failed")],
    }
    assert bisect.attempts[0].span_id == source["notes"][3]["spanId"]
    assert len(linear.attempts) == 2


def test_bisect_with_no_success_says_so() -> None:
    source = record_failure(2)
    r8, _ = make_trace()
    result = r8.find_break(Booking(r8, fixed=False, notes=2).run, cassette=source["cassette"],
                           live_tools=["book"], strategy="bisect")
    assert result.found is None and result.stopped_by == "exhausted"
    assert all(attempt.status == "failed" for attempt in result.attempts)
    assert result.attempts[-1].name == "plan"


def agent_code_bug(r8: Reincarn8, *, fixed: bool) -> tuple[Any, dict[str, int]]:
    calls = {"llm": 0, "weather": 0}

    @r8.span(kind="llm")
    def plan(prompt: str) -> str:
        calls["llm"] += 1
        r8.current_span().set_usage(input_tokens=10, output_tokens=2, cost_usd=0.01)
        return "get the weather"

    @r8.span(kind="tool")
    def get_weather(city: str) -> dict[str, float]:
        calls["weather"] += 1
        return {"rain": 0.8}

    @r8.span(kind="llm")
    def forecast(prompt: str) -> str:
        calls["llm"] += 1
        r8.current_span().set_usage(input_tokens=10, output_tokens=2, cost_usd=0.01)
        return "rain likely"

    @r8.span(kind="function")
    def advice(text: str, weather: dict[str, float]) -> str:
        if not fixed:
            raise TypeError("'float' object is not subscriptable")
        return "Take an umbrella." if weather["rain"] > 0.5 else "No umbrella."

    @r8.trace("agent")
    def agent() -> str:
        plan("plan")
        weather = get_weather("Pune")
        return advice(forecast("forecast"), weather)

    return agent, calls


@pytest.mark.parametrize("strategy", ["linear", "bisect"])
def test_a_bug_in_the_agents_own_code_is_found_at_its_function_span_with_no_live_llm_call(strategy: str) -> None:
    recorder, _ = make_trace()
    buggy, _ = agent_code_bug(recorder, fixed=False)
    cassette = recorder.record(buggy).cassette

    r8, _ = make_trace()
    agent, calls = agent_code_bug(r8, fixed=True)
    result = r8.find_break(agent, cassette=cassette, strategy=strategy)

    assert [c.name for c in result.candidates] == ["plan", "forecast", "advice"]
    assert result.found is not None and result.found.name == "advice"
    # The replay from advice served plan, get_weather and forecast, and ran only the fixed code.
    found = next(a for a in result.attempts if a.replay_trace_id == result.found.replay_trace_id)
    assert found.usage == {"input_tokens": None, "output_tokens": None, "cost_usd": None}
    assert found.calls == {"cached": 3, "live": 2, "blocked": 0}
    if strategy == "linear":
        assert summary(result)["attempts"] == [("advice", "succeeded")]
        assert calls == {"llm": 0, "weather": 0}
    else:
        # Bisect tries the middle candidate (forecast, one live LLM call) first.
        assert summary(result)["attempts"] == [("forecast", "succeeded"), ("advice", "succeeded")]


def root_body_agent(r8: Reincarn8, *, tool: bool = False, body: bool = False) -> tuple[Any, dict[str, int]]:
    """plan (llm), get_weather (tool), answer (llm), then the root itself raises when the answer
    reports an error (a tool bug) or on its own (a bug in its body)."""
    calls = {"llm": 0, "weather": 0}

    def llm(name: str, prompt: str, answer: str) -> str:
        @r8.span(name, kind="llm")
        def call(prompt: str) -> str:
            calls["llm"] += 1
            r8.current_span().set_usage(input_tokens=10, output_tokens=2, cost_usd=0.01)
            return answer

        return call(prompt)

    @r8.span(kind="tool")
    def get_weather(city: str) -> str:
        calls["weather"] += 1
        return "sunny" if tool else "ERROR 500"

    @r8.trace("agent")
    def agent() -> str:
        llm("plan", "plan", "call get_weather")
        weather = get_weather("Pune")
        answer = llm("answer", f"weather: {weather}", f"It is {weather}")
        if "ERROR" in answer:
            raise RuntimeError(f"the weather API failed: {answer}")
        if not body:
            raise AttributeError("'str' object has no attribute 'upper_case'")
        return answer

    return agent, calls


def record_root_body(**fix: bool) -> dict[str, Any]:
    r8, _ = make_trace()
    agent, _ = root_body_agent(r8, **fix)
    recorded = r8.record(agent)
    assert not recorded.outcome.ok and recorded.cassette is not None
    return recorded.cassette


@pytest.mark.parametrize("strategy", ["linear", "bisect"])
def test_the_roots_own_body_raises_after_a_tool_bug_and_the_tool_is_found(strategy: str) -> None:
    cassette = record_root_body(body=True)
    r8, _ = make_trace()
    agent, _ = root_body_agent(r8, tool=True, body=True)

    result = r8.find_break(agent, cassette=cassette, live_tools=["get_weather"], strategy=strategy)

    # The steps the root made before it raised are candidates; the root itself is the latest,
    # replayed in full.
    assert [(c.name, c.full_replay) for c in result.candidates] == [
        ("plan", False), ("get_weather", False), ("answer", False), ("agent", True),
    ]
    assert result.found is not None and result.found.name == "get_weather" and not result.found.full_replay
    if strategy == "linear":
        # The root in full serves "ERROR 500" again; from answer, the served tool result still
        # fails; from the tool, the fixed tool runs live.
        assert summary(result)["attempts"] == [("agent", "failed"), ("answer", "failed"), ("get_weather", "succeeded")]
        assert result.attempts[0].full_replay
        assert result.attempts[0].calls == {"cached": 3, "live": 1, "blocked": 0}
    else:
        # The middle candidate (answer) fails, then the tool succeeds, and nothing lies between them.
        assert summary(result)["attempts"] == [("answer", "failed"), ("get_weather", "succeeded")]


def test_a_bug_in_the_roots_own_body_is_found_at_the_root_replayed_in_full_with_no_live_call() -> None:
    cassette = record_root_body(tool=True)
    r8, _ = make_trace()
    agent, calls = root_body_agent(r8, tool=True, body=True)

    result = r8.find_break(agent, cassette=cassette, live_tools=["get_weather"])

    assert summary(result) == {"found": "agent", "stopped_by": "found", "attempts": [("agent", "succeeded")]}
    assert result.found is not None and result.found.full_replay
    attempt = result.attempts[0]
    assert attempt.calls == {"cached": 3, "live": 1, "blocked": 0}
    assert attempt.usage == {"input_tokens": None, "output_tokens": None, "cost_usd": None}
    assert calls == {"llm": 0, "weather": 0}


def test_a_sub_agent_that_calls_the_llm_then_raises_is_replayed_in_full() -> None:
    def sub_agent(r8: Reincarn8, *, fixed: bool) -> tuple[Any, dict[str, int]]:
        calls = {"llm": 0}

        def llm(name: str, answer: str) -> str:
            @r8.span(name, kind="llm")
            def call(prompt: str) -> str:
                calls["llm"] += 1
                return answer

            return call(name)

        @r8.span(kind="agent")
        def researcher() -> str:
            notes = llm("research", "three sources")
            if not fixed:
                raise IndexError("list index out of range")
            return f"Found {notes}."

        @r8.trace("agent")
        def agent() -> str:
            llm("plan", "research it")
            return researcher()

        return agent, calls

    recorder, _ = make_trace()
    cassette = recorder.record(sub_agent(recorder, fixed=False)[0]).cassette
    r8, _ = make_trace()
    agent, calls = sub_agent(r8, fixed=True)

    result = r8.find_break(agent, cassette=cassette)

    assert [(c.name, c.full_replay) for c in result.candidates] == [
        ("plan", False), ("research", False), ("researcher", True),
    ]
    assert summary(result) == {"found": "researcher", "stopped_by": "found", "attempts": [("researcher", "succeeded")]}
    assert result.attempts[0].full_replay
    assert calls["llm"] == 0


def test_bisect_stopped_by_max_attempts_keeps_the_latest_success_it_found() -> None:
    source = record_failure(6)
    r8, _ = make_trace()
    result = r8.find_break(Booking(r8, fixed=True, notes=6).run, cassette=source["cassette"],
                           live_tools=["book"], strategy="bisect", max_attempts=1)
    assert summary(result) == {"found": "note", "stopped_by": "max_attempts", "attempts": [("note", "succeeded")]}
    assert result.found is not None and result.found.span_id == source["notes"][3]["spanId"]
    assert result.found.replay_trace_id == result.attempts[0].replay_trace_id


def test_a_tool_that_may_not_run_live_is_reported_as_blocked_and_never_runs() -> None:
    source = record_failure()
    r8, _ = make_trace()
    agent = Booking(r8, fixed=True)

    # No live_tools: replaying from pick or plan reaches book with another input ("Paris",
    # recorded "Pariss"), which would book for real.
    result = r8.find_break(agent.run, cassette=source["cassette"])

    assert [s.name for s in result.skipped] == ["lookup", "book"]
    assert summary(result) == {
        "found": None,
        "stopped_by": "exhausted",
        "attempts": [("pick", "blocked"), ("plan", "blocked")],
    }
    for attempt in result.attempts:
        assert attempt.blocked_tools == ["book"]
        assert attempt.calls["blocked"] == 1
    assert agent.calls["book"] == 0 and agent.calls["lookup"] == 0


def test_max_attempts_stops_the_search() -> None:
    source = record_failure(3)
    r8, _ = make_trace()
    agent = Booking(r8, fixed=True, notes=3)
    result = r8.find_break(agent.run, cassette=source["cassette"], live_tools=["book"], max_attempts=1)
    assert summary(result) == {"found": None, "stopped_by": "max_attempts", "attempts": [("book", "failed")]}
    assert agent.calls["book"] == 1


def test_a_replay_that_fails_an_expectation_does_not_count_as_a_success() -> None:
    source = record_failure()
    r8, _ = make_trace()
    agent = Booking(r8, fixed=True)

    passing = r8.find_break(agent.run, cassette=source["cassette"], live_tools=["book"],
                            expect=[output_matches(re.compile(r"^Booked Paris")), tool_called("book", times=1),
                                    tool_not_called("refund")])
    assert passing.found is not None and passing.found.name == "pick"

    def boom(_run: Any) -> bool:
        raise RuntimeError("boom")

    failing = r8.find_break(agent.run, cassette=source["cassette"], live_tools=["book"],
                            expect=[output_matches("Rome"), satisfies("the check runs", boom)])
    assert summary(failing) == {
        "found": None,
        "stopped_by": "exhausted",
        "attempts": [("book", "failed"), ("pick", "expect_failed"), ("plan", "expect_failed")],
    }
    assert failing.attempts[1].expect_failures == [
        'the output contains "Rome": it does not: "Booked Paris."',
        "the check runs: the check threw RuntimeError: boom",
    ]

    seen: list[list[str]] = []

    def record_tools(run: Any) -> None:
        seen.append(list(run.tool_calls))

    r8.find_break(agent.run, cassette=source["cassette"], live_tools=["book"],
                  candidates=[source["pick"]["spanId"]], expect=[OutcomeMatcher("records the tools", record_tools)])
    assert seen == [["lookup", "book"]]


def test_afind_break_runs_an_async_agent_and_awaits_async_checks() -> None:
    source = record_failure()
    r8, _ = make_trace()
    agent = Booking(r8, fixed=True)

    async def run() -> str:
        await asyncio.sleep(0)
        return agent.run()

    async def booked(outcome: Any) -> bool:
        await asyncio.sleep(0)
        return outcome.value == "Booked Paris."

    result = asyncio.run(r8.afind_break(run, cassette=source["cassette"], live_tools=["book"],
                                        expect=[satisfies("booked", booked)]))
    assert summary(result) == {
        "found": "pick",
        "stopped_by": "found",
        "attempts": [("book", "failed"), ("pick", "succeeded")],
    }


def test_candidates_given_are_replayed_in_recorded_order_and_bad_options_raise_before_any_replay() -> None:
    source = record_failure(2)
    r8, _ = make_trace()
    agent = Booking(r8, fixed=True, notes=2)

    result = r8.find_break(agent.run, cassette=source["cassette"], live_tools="all", candidates=[
        source["plan"]["spanId"], source["book"]["spanId"], source["notes"][1]["spanId"], source["plan"]["spanId"],
    ])
    assert [c.name for c in result.candidates] == ["plan", "note", "book"]
    assert summary(result)["attempts"] == [("book", "failed"), ("note", "succeeded")]

    before = dict(agent.calls)
    cases: list[tuple[dict[str, Any], str]] = [
        ({"cassette": source["cassette"], "candidates": ["0123456789abcdef"]}, "span_not_found"),
        ({"cassette": source["cassette"], "max_attempts": 0}, "invalid_options"),
        ({"cassette": source["cassette"], "strategy": "random"}, "invalid_options"),
        ({}, "invalid_options"),
        ({"cassette": source["cassette"], "source_trace_id": "a" * 32}, "invalid_options"),
    ]
    for options, code in cases:
        with pytest.raises(ReplaySetupError) as raised:
            r8.find_break(agent.run, **options)
        assert raised.value.code == code
    assert agent.calls == before


def test_each_attempts_replay_trace_is_sent_before_the_next_attempt_so_none_is_dropped() -> None:
    # A queue that holds one attempt's replay trace but not eight: without a flush between attempts, the
    # attempts would push each other's spans out of it.
    source = record_failure(notes=10)
    r8, transport = make_trace(max_queue_size=40)
    agent = Booking(r8, fixed=False, notes=10)

    result = r8.find_break(agent.run, cassette=source["cassette"], live_tools=["book"])

    assert result.stopped_by == "max_attempts" and len(result.attempts) == 8
    r8.flush()
    assert r8.stats().dropped_spans == 0
    for attempt in result.attempts:
        replayed = [span for span in transport.spans if span["traceId"] == attempt.replay_trace_id]
        assert next(span for span in replayed if span.get("parentSpanId") is None)["name"] == "agent"
    assert len(transport.spans) > 40
