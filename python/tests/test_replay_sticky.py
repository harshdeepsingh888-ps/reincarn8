"""Once a replay has raised a divergence, every later model, tool or retrieval call of it raises the same divergence
and does not run: a retry (a framework's, such as CrewAI's task retry, or the user's) would otherwise be matched to
the next recorded call, could start the replay point and run live from there, and the replay would end as a
success."""

from __future__ import annotations

from helpers import make_trace
from reincarn8 import Reincarn8, ReplayBlockedError, ReplayDivergenceError

BLOCKED_REASON = "reincarn8.replay.blocked_reason"


class Agent:
    """plan (llm), get_weather (tool), answer (llm), retried up to `attempts` times on any error."""

    def __init__(self, r8: Reincarn8, plan: str, attempts: int = 3) -> None:
        self.calls = {"chat": 0, "weather": 0}
        self.errors: list[BaseException] = []

        @r8.span(name="chat", kind="llm")
        def chat(prompt: str) -> str:
            self.calls["chat"] += 1
            return f"It is {prompt[len('answer: '):]}" if prompt.startswith("answer: ") else "call get_weather"

        @r8.span(name="get_weather", kind="tool")
        def get_weather(city: str) -> str:
            self.calls["weather"] += 1
            return f"{city}: sunny"

        def once() -> str:
            chat(plan)
            return chat(f"answer: {get_weather('Paris')}")

        @r8.trace("agent")
        def run() -> str:
            attempt = 0
            while True:
                attempt += 1
                try:
                    return once()
                except Exception as error:
                    self.errors.append(error)
                    if attempt >= attempts:
                        raise

        self.chat = chat
        self.get_weather = get_weather
        self.run = run


def recorded():
    r8, transport = make_trace()
    rec = r8.record(Agent(r8, "plan: Paris").run)
    assert rec.outcome.ok, rec.outcome.error
    plan, answer = (span["spanId"] for span in rec.cassette["spans"] if span["name"] == "chat")
    return r8, transport, rec.cassette, plan, answer


def replay_spans(r8: Reincarn8, transport, result) -> list[dict]:
    assert r8.flush(5)
    spans = [span for span in transport.spans if span["traceId"] == result.trace_id]
    return sorted(spans, key=lambda span: span["sequence"])


def divergence_errors(errors: list[BaseException]) -> list[ReplayDivergenceError]:
    assert all(isinstance(error, ReplayDivergenceError) for error in errors), errors
    return errors  # type: ignore[return-value]


def test_a_retry_after_a_divergence_before_the_point_does_not_start_the_point_and_run_live() -> None:
    r8, transport, cassette, plan, answer = recorded()
    agent = Agent(r8, "plan: Oslo")

    result = r8.replay(agent.run, cassette=cassette, from_span_id=answer, live_tools=["get_weather"])

    # Before: the retry's plan call was matched to the answer (the replay point), ran live, and so did everything
    # after it.
    assert not result.outcome.ok
    assert agent.calls == {"chat": 0, "weather": 0}
    assert result.reached_replay_point is False
    first, *later = divergence_errors(agent.errors)
    assert len(later) == 2
    assert first.divergence.kind == "input_mismatch" and first.divergence.source_span_id == plan
    for error in later:
        assert error.divergence is first.divergence
        assert str(error) == f"llm \"chat\" was not run: the replay already diverged at llm \"chat\" ({plan})"
    assert result.outcome.error is later[1]
    # One divergence that happened; the rest is what was never reached.
    assert [(d.kind, d.name) for d in result.divergences] == [
        ("input_mismatch", "chat"),
        ("missing_call", "get_weather"),
        ("replay_point_not_reached", "chat"),
    ]
    # Every model and tool call after the divergence counts as blocked; the root agent span ran.
    assert [(s.kind, s.mode, s.source_span_id is None) for s in result.steps] == [
        ("agent", "live", False),
        ("llm", "blocked", False),
        ("llm", "blocked", True),
        ("llm", "blocked", True),
    ]
    assert result.calls["blocked"] == 3

    chats = [span for span in replay_spans(r8, transport, result) if span["name"] == "chat"]
    assert len(chats) == 3
    assert chats[0]["attributes"]["reincarn8.replay.divergence"] == "input_mismatch"
    assert BLOCKED_REASON not in chats[0]["attributes"]
    for span in chats[1:]:
        assert span["attributes"]["reincarn8.replay.mode"] == "blocked"
        assert span["attributes"][BLOCKED_REASON] == "after_divergence"
        assert "reincarn8.replay.divergence" not in span["attributes"], "not a divergence of its own"
        assert span["error"]["type"] == "ReplayDivergenceError"
        assert "was not run: the replay already diverged" in span["error"]["message"]


def test_in_a_full_replay_retries_raise_the_first_divergence_and_are_not_matched_to_later_recordings() -> None:
    r8, _transport, cassette, _plan, _answer = recorded()
    agent = Agent(r8, "plan: Oslo")

    result = r8.replay(agent.run, cassette=cassette)

    first, *later = divergence_errors(agent.errors)
    assert len(later) == 2 and all(error.divergence is first.divergence for error in later)
    assert agent.calls == {"chat": 0, "weather": 0}
    # Before, each retry was matched to the next recording and added an input_mismatch, then an unexpected_call.
    assert [d.kind for d in result.divergences if d.kind != "missing_call"] == ["input_mismatch"]
    assert result.outcome.error is later[1]


def test_after_a_divergence_a_call_equal_to_a_later_recording_is_not_served_and_functions_still_run() -> None:
    r8, _transport, cassette, _plan, _answer = recorded()
    agent = Agent(r8, "plan: Oslo")
    caught: list[BaseException] = []
    ran: list[str] = []

    def attempt(call, *args):
        try:
            call(*args)
        except ReplayDivergenceError as error:
            caught.append(error)

    @r8.span(name="summarize", kind="function")
    def summarize() -> None:
        ran.append("summarize")
        attempt(agent.chat, "answer: Paris: sunny")

    @r8.span(name="notes", kind="retrieval")
    def notes() -> str:
        return "notes"

    @r8.trace("agent")
    def run() -> str:
        attempt(agent.chat, "plan: Oslo")
        attempt(agent.get_weather, "Paris")  # equal to the recorded call: served before, not now
        summarize()
        attempt(notes)
        return "done"

    result = r8.replay(run, cassette=cassette)

    assert result.outcome.ok and result.outcome.value == "done"
    assert ran == ["summarize"]
    assert agent.calls == {"chat": 0, "weather": 0}
    _first, *later = divergence_errors(caught)
    assert [str(error).split(" was not run")[0] for error in later] == [
        'tool "get_weather"', 'llm "chat"', 'retrieval "notes"',
    ]
    assert result.calls["cached"] == 0
    assert [(s.kind, s.name, s.mode) for s in result.steps] == [
        ("agent", "agent", "live"),
        ("llm", "chat", "blocked"),
        ("tool", "get_weather", "blocked"),
        ("function", "summarize", "live"),
        ("llm", "chat", "blocked"),
        ("retrieval", "notes", "blocked"),
    ]


def test_on_divergence_live_is_not_sticky() -> None:
    r8, _transport, cassette, _plan, _answer = recorded()
    agent = Agent(r8, "plan: Oslo")

    result = r8.replay(agent.run, cassette=cassette, on_divergence="live", live_tools=["get_weather"])

    assert result.outcome.ok and result.outcome.value == "It is Paris: sunny"
    assert agent.errors == []
    assert agent.calls["chat"] >= 1
    assert result.calls["blocked"] == 0


def test_a_blocked_tool_is_not_sticky() -> None:
    r8, transport, cassette, plan, _answer = recorded()
    agent = Agent(r8, "plan: Paris")
    caught: list[BaseException] = []

    @r8.trace("agent")
    def run() -> str:
        agent.chat("plan: Paris")
        try:
            weather = agent.get_weather("Oslo")  # a new input after the point, not in live_tools
        except ReplayBlockedError as error:
            caught.append(error)
            weather = "unknown"
        return agent.chat(f"answer: {weather}")

    result = r8.replay(run, cassette=cassette, from_span_id=plan)

    assert len(caught) == 1
    assert result.outcome.ok and result.outcome.value == "It is unknown"
    assert agent.calls == {"chat": 2, "weather": 0}
    assert all(BLOCKED_REASON not in span["attributes"] for span in replay_spans(r8, transport, result))


async def test_an_async_replay_is_sticky_too() -> None:
    r8, _transport, cassette, _plan, answer = recorded()
    calls = {"chat": 0}
    errors: list[BaseException] = []

    @r8.span(name="chat", kind="llm")
    async def chat(prompt: str) -> str:
        calls["chat"] += 1
        return prompt

    @r8.trace("agent")
    async def run() -> str:
        for _ in range(3):
            try:
                await chat("plan: Oslo")
            except ReplayDivergenceError as error:
                errors.append(error)
        return "gave up"

    result = await r8.areplay(run, cassette=cassette, from_span_id=answer)

    assert calls == {"chat": 0}
    first, *later = divergence_errors(errors)
    assert len(later) == 2 and all(error.divergence is first.divergence for error in later)
    assert result.reached_replay_point is False


def test_the_error_after_a_divergence_is_a_replay_divergence_error() -> None:
    r8, _transport, cassette, _plan, _answer = recorded()
    agent = Agent(r8, "plan: Oslo", attempts=2)
    r8.replay(agent.run, cassette=cassette)
    _first, after = divergence_errors(agent.errors)
    assert isinstance(after, ReplayDivergenceError) and "was not run" in str(after)
