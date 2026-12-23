"""Served Anthropic values and replayed errors have the classes the live ones had:
- beta.messages.create gives anthropic.types.beta classes (Pydantic AI asserts BetaRawMessageStartEvent);
- messages.stream() and beta.messages.stream(), which never call create, are recorded and served;
- a replayed built-in error is an instance of that built-in, so `except ValueError` catches it."""

from __future__ import annotations

import asyncio
from typing import Any

import anthropic
import pytest
from anthropic.types import Message, RawMessageStartEvent
from anthropic.types.beta import BetaMessage, BetaRawMessageStartEvent

from helpers import make_trace
from llm_helpers import MockLlm, anthropic_events, anthropic_message
from reincarn8 import RecordedCallError, wrap_anthropic
from reincarn8._replay_session import replayed_error

ASK: dict[str, Any] = {"model": "claude-sonnet-4-5", "max_tokens": 64, "messages": [{"role": "user", "content": "hi"}]}


def record_then_replay(reply: Any, call: Any, is_async: bool = False) -> tuple[Any, Any, Any, MockLlm]:
    """Records call(client), then replays it fully with a client that has no replies: (recorded value, replayed
    value, the recording's cassette, the offline mock)."""
    r8, _ = make_trace()
    recording = MockLlm("anthropic")
    reply(recording)
    client = wrap_anthropic(recording.client(is_async), reincarn8=r8)

    def run_with(client: Any) -> Any:
        return asyncio.run(call(client)) if is_async else call(client)

    rec = r8.record(r8.trace("agent")(lambda: run_with(client)))
    assert rec.outcome.ok, rec.outcome.error
    assert len(recording.requests) == 1
    offline = MockLlm("anthropic")
    client = wrap_anthropic(offline.client(is_async), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: run_with(client)), cassette=rec.cassette)
    assert result.outcome.ok, result.outcome.error
    assert offline.requests == []
    assert [step.mode for step in result.steps if step.kind == "llm"] == ["cached"]
    return rec.outcome.value, result.outcome.value, rec.cassette, offline


# -- beta classes ------------------------------------------------------------------------------------------------


def test_beta_create_is_served_as_a_beta_message() -> None:
    live, served, _, _ = record_then_replay(lambda m: m.json(anthropic_message()),
                                            lambda client: client.beta.messages.create(**ASK))
    assert isinstance(live, BetaMessage) and isinstance(served, BetaMessage)
    assert served.content[0].text == "Sunny in Paris."


def test_a_beta_stream_is_served_as_beta_events() -> None:
    live, served, _, _ = record_then_replay(lambda m: m.sse(anthropic_events()),
                                            lambda client: list(client.beta.messages.create(**ASK, stream=True)))
    assert isinstance(live[0], BetaRawMessageStartEvent)
    assert isinstance(served[0], BetaRawMessageStartEvent)
    assert [event.type for event in served][-1] == "message_stop"


def test_non_beta_create_and_stream_keep_their_classes() -> None:
    _, served, _, _ = record_then_replay(lambda m: m.json(anthropic_message()),
                                         lambda client: client.messages.create(**ASK))
    assert type(served) is Message
    _, events, _, _ = record_then_replay(lambda m: m.sse(anthropic_events()),
                                         lambda client: list(client.messages.create(**ASK, stream=True)))
    assert type(events[0]) is RawMessageStartEvent


# -- messages.stream() -------------------------------------------------------------------------------------------


def use_stream(resource: str) -> Any:
    def stream(client: Any) -> tuple[str, Any]:
        messages = client.messages if resource == "messages" else client.beta.messages
        with messages.stream(**ASK) as s:
            text = "".join(s.text_stream)
            return text, s.get_final_message()

    return stream


@pytest.mark.parametrize(("resource", "final_type"), [("messages", Message), ("beta", BetaMessage)])
def test_the_stream_helper_is_recorded_and_served(resource: str, final_type: type) -> None:
    (live_text, live_final), (text, final), cassette, _ = record_then_replay(
        lambda m: m.sse(anthropic_events()), use_stream(resource))
    assert live_text == text == "Checking weather."
    # The helper gives ParsedMessage / ParsedBetaMessage, subclasses of the create classes.
    assert isinstance(final, final_type) and type(final) is type(live_final)
    assert final.content[1].input == {"city": "Paris"} == live_final.content[1].input
    assert final.stop_reason == "tool_use"
    [llm] = [span for span in cassette["spans"] if span["kind"] == "llm"]
    assert llm["input"]["stream"] is True and llm["input"]["model"] == "claude-sonnet-4-5"
    assert llm["usage"]["outputTokens"] == 30


@pytest.mark.parametrize(("resource", "final_type"), [("messages", Message), ("beta", BetaMessage)])
def test_the_async_stream_helper_is_recorded_and_served(resource: str, final_type: type) -> None:
    async def stream(client: Any) -> tuple[str, Any]:
        messages = client.messages if resource == "messages" else client.beta.messages
        async with messages.stream(**ASK) as s:
            text = "".join([chunk async for chunk in s.text_stream])
            return text, await s.get_final_message()

    (live_text, _), (text, final), _, _ = record_then_replay(
        lambda m: m.sse(anthropic_events()), stream, is_async=True)
    assert live_text == text == "Checking weather."
    assert isinstance(final, final_type)


def test_the_stream_helper_is_untraced_outside_a_trace() -> None:
    mock = MockLlm("anthropic").sse(anthropic_events())
    client = wrap_anthropic(mock.client())
    with client.messages.stream(**ASK) as s:
        assert s.get_final_message().stop_reason == "tool_use"
    assert len(mock.requests) == 1


# -- built-in errors ---------------------------------------------------------------------------------------------


@pytest.mark.parametrize(("name", "builtin"), [("ValueError", ValueError), ("KeyError", KeyError),
                                               ("ConnectionError", ConnectionError), ("TimeoutError", OSError)])
def test_a_replayed_builtin_error_is_an_instance_of_the_builtin(name: str, builtin: type) -> None:
    error = replayed_error({"type": name, "message": "boom", "stack": "at call()"})
    assert isinstance(error, builtin) and isinstance(error, RecordedCallError)
    assert type(error).__name__ == name and str(error) == "boom"
    assert error.recorded_stack == "at call()"


@pytest.mark.parametrize("name", ["RateLimitError", "Exception", "UnicodeDecodeError", "KeyboardInterrupt",
                                  "print", "not a name"])
def test_other_names_give_a_plain_recorded_error(name: str) -> None:
    error = replayed_error({"type": name, "message": "boom"})
    assert type(error).__bases__ == (RecordedCallError,)
    assert type(error).__name__ == name and str(error) == "boom"


def test_except_value_error_catches_a_served_value_error() -> None:
    r8, _ = make_trace()
    calls: list[int] = []

    @r8.wrap(name="call", kind="llm")
    def call() -> str:
        calls.append(1)
        raise ValueError("Streaming is required for operations that may take longer than 10 minutes")

    @r8.trace("agent")
    def agent() -> str:
        try:
            return call()
        except ValueError as error:
            return f"fell back: {error}"

    rec = r8.record(agent)
    calls.clear()
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.value == rec.outcome.value
    assert result.outcome.value.startswith("fell back: Streaming is required")
    assert calls == []


def test_anthropic_api_errors_stay_plain() -> None:
    assert not issubclass(anthropic.RateLimitError, OSError)
    error = replayed_error({"type": "RateLimitError", "message": "429", "status": 429})
    assert not isinstance(error, (ValueError, OSError)) and error.status_code == 429
