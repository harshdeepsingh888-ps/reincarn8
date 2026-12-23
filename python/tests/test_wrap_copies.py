"""A wrapped client's copies, from with_options() and copy(), are wrapped too: Pydantic AI sends every request
through client.with_options(max_retries=...) when ModelSettings sets max_retries, and a copy builds its resources
afresh, without the original's traced methods."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from helpers import make_trace
from llm_helpers import MockLlm, anthropic_events, anthropic_message, chat_chunks, chat_completion, response_object
from reincarn8 import wrap_anthropic, wrap_openai

CALLS: dict[str, Any] = {
    "chat": (
        "openai",
        lambda mock: mock.json(chat_completion()),
        lambda client: client.chat.completions.create(model="gpt-4o", messages=[{"role": "user", "content": "hi"}]),
    ),
    "chat stream": (
        "openai",
        lambda mock: mock.sse(chat_chunks()),
        lambda client: list(client.chat.completions.create(
            model="gpt-4o", messages=[{"role": "user", "content": "hi"}], stream=True)),
    ),
    "responses": (
        "openai",
        lambda mock: mock.json(response_object()),
        lambda client: client.responses.create(model="gpt-4.1", input="hi"),
    ),
    "anthropic": (
        "anthropic",
        lambda mock: mock.json(anthropic_message()),
        lambda client: client.messages.create(
            model="claude-sonnet-4-5", max_tokens=64, messages=[{"role": "user", "content": "hi"}]),
    ),
    "anthropic beta stream": (
        "anthropic",
        lambda mock: mock.sse(anthropic_events()),
        lambda client: list(client.beta.messages.create(
            model="claude-sonnet-4-5", max_tokens=64, messages=[{"role": "user", "content": "hi"}], stream=True)),
    ),
}


def wrapper(provider: str) -> Any:
    return wrap_openai if provider == "openai" else wrap_anthropic


@pytest.mark.parametrize("copy_method", ["with_options", "copy"])
@pytest.mark.parametrize("name", list(CALLS))
def test_a_copy_records_and_a_full_replay_makes_no_request(name: str, copy_method: str) -> None:
    provider, reply, call = CALLS[name]
    r8, _ = make_trace()
    recording = MockLlm(provider)
    reply(recording)
    client = wrapper(provider)(recording.client(), reincarn8=r8)
    agent = r8.trace("agent")(lambda: call(getattr(client, copy_method)(max_retries=1)))
    rec = r8.record(agent)
    assert rec.outcome.ok, rec.outcome.error
    assert len(recording.requests) == 1
    assert [span["kind"] for span in rec.cassette["spans"]] == ["agent", "llm"]

    offline = MockLlm(provider)
    client = wrapper(provider)(offline.client(), reincarn8=r8)
    agent = r8.trace("agent")(lambda: call(getattr(client, copy_method)(max_retries=1)))
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.ok, result.outcome.error
    assert offline.requests == []
    assert [step.mode for step in result.steps if step.kind == "llm"] == ["cached"]


def test_a_copy_keeps_its_options_and_copies_of_copies_are_wrapped() -> None:
    r8, _ = make_trace()
    mock = MockLlm("openai").json(chat_completion()).json(chat_completion())
    client = wrap_openai(mock.client(), reincarn8=r8)
    copy = client.with_options(max_retries=3, timeout=7)
    assert copy is not client and copy.max_retries == 3 and copy.timeout == 7
    again = copy.with_options(max_retries=0)
    assert again.max_retries == 0

    @r8.trace("agent")
    def agent() -> None:
        for each in (copy, again):
            each.chat.completions.create(model="gpt-4o", messages=[{"role": "user", "content": "hi"}])

    rec = r8.record(agent)
    assert rec.outcome.ok, rec.outcome.error
    assert [span["kind"] for span in rec.cassette["spans"]] == ["agent", "llm", "llm"]


def test_an_async_copy_records() -> None:
    r8, _ = make_trace()
    mock = MockLlm("anthropic").json(anthropic_message())
    client = wrap_anthropic(mock.client(is_async=True), reincarn8=r8)

    async def run() -> None:
        await client.with_options(max_retries=1).beta.messages.create(
            model="claude-sonnet-4-5", max_tokens=64, messages=[{"role": "user", "content": "hi"}])

    async def main() -> Any:
        return await r8.arecord(r8.trace("agent")(run))

    rec = asyncio.run(main())
    assert rec.outcome.ok, rec.outcome.error
    assert [span["kind"] for span in rec.cassette["spans"]] == ["agent", "llm"]


def test_wrapping_twice_does_not_wrap_copies_twice() -> None:
    r8, _ = make_trace()
    client = wrap_openai(MockLlm("openai").client(), reincarn8=r8)
    first = client.with_options
    wrap_openai(client, reincarn8=r8)
    assert client.with_options is first
