"""trace_adk_tools and wrap_openai with real google-adk and a mocked OpenAI API: skipped unless both are installed.

An LlmAgent on OpenAILlm with a wrapped AsyncOpenAI client (on httpx.MockTransport, so nothing leaves the machine),
run by InMemoryRunner: agent → llm → tool → llm, recorded, then replayed with no request and the tool not run.
"""

from __future__ import annotations

import asyncio
import warnings
from typing import Any

import pytest

# ADK's telemetry imports opentelemetry._logs, deprecated in opentelemetry 1.46: a DeprecationWarning on import,
# which -W error would turn into a collection error.
with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)
    pytest.importorskip("google.adk")
    pytest.importorskip("openai")

    from google.adk.agents import LlmAgent
    from google.adk.integrations.openai import OpenAILlm
    from google.adk.runners import InMemoryRunner
    from google.adk.tools import FunctionTool, ToolContext
    from google.genai import types

from helpers import make_trace
from llm_helpers import MockLlm, chat_completion
from reincarn8 import trace_adk_tools, wrap_openai

RAN: list[str] = []


def get_weather(city: str) -> str:
    """The current weather in a city."""
    RAN.append(city)
    return f"{city}: 14°C"


def remember_city(city: str, tool_context: ToolContext) -> str:
    """Remembers the city the user asked about."""
    tool_context.state["city"] = city
    RAN.append(f"remember {city}")
    return "saved"


def tool_call(name: str) -> dict[str, Any]:
    reply = chat_completion(content=None)
    reply["choices"][0]["message"]["tool_calls"] = [
        {"id": "call_1", "type": "function", "function": {"name": name, "arguments": '{"city": "Oslo"}'}}
    ]
    reply["choices"][0]["finish_reason"] = "tool_calls"
    return reply


def ask_with(r8: Any, mock: MockLlm, tools: list[Any]) -> Any:
    model = OpenAILlm(model="gpt-4.1", client=wrap_openai(mock.client(is_async=True), reincarn8=r8))
    agent = LlmAgent(name="forecaster", model=model, instruction="Answer weather questions.", tools=tools)

    @r8.trace("ask")
    async def ask() -> str:
        runner = InMemoryRunner(agent=agent, app_name="weather")
        session = await runner.session_service.create_session(app_name="weather", user_id="u")
        message = types.Content(role="user", parts=[types.Part(text="Umbrella in Oslo?")])
        text = ""
        async for event in runner.run_async(user_id="u", session_id=session.id, new_message=message):
            if event.is_final_response() and event.content and event.content.parts:
                text = "".join(part.text or "" for part in event.content.parts)
        return text

    return lambda: asyncio.run(ask())


def test_adk_reads_the_same_declaration_from_a_traced_function() -> None:
    for fn in (get_weather, remember_city):
        [traced] = trace_adk_tools([fn])
        declared = FunctionTool(traced)._get_declaration()
        assert declared is not None
        assert declared.model_dump() == FunctionTool(fn)._get_declaration().model_dump()


@pytest.mark.parametrize("fn", [get_weather, remember_city], ids=["plain tool", "tool with tool_context"])
def test_an_adk_agent_records_and_replays_with_no_request(fn: Any) -> None:
    RAN.clear()
    r8, _ = make_trace()
    tools = trace_adk_tools([fn], reincarn8=r8)
    rec = r8.record(ask_with(r8, MockLlm("openai").json(tool_call(fn.__name__)).json(chat_completion("Yes.")), tools))
    assert rec.outcome.ok and rec.outcome.value == "Yes.", rec.outcome.error
    spans = rec.cassette["spans"]
    assert [span["kind"] for span in spans].count("llm") == 2
    [tool] = [span for span in spans if span["kind"] == "tool"]
    # The model's arguments only: ADK's tool_context is left out.
    assert (tool["name"], tool["input"]) == (fn.__name__, {"city": "Oslo"})
    assert len(RAN) == 1

    offline = MockLlm("openai")
    RAN.clear()
    result = r8.replay(ask_with(r8, offline, tools), cassette=rec.cassette)
    assert offline.requests == [] and RAN == []
    assert result.outcome.value == "Yes."
    assert result.divergences == [] and result.calls["cached"] == 3


@pytest.mark.parametrize("rerun", [True, False], ids=["rerun", "served"])
def test_a_rerun_tool_writes_the_real_session_state_in_a_full_replay(rerun: bool) -> None:
    RAN.clear()
    r8, _ = make_trace()
    tools = trace_adk_tools([remember_city], reincarn8=r8, rerun=["remember_city"] if rerun else ())

    def ask_for_state(mock: MockLlm) -> Any:
        model = OpenAILlm(model="gpt-4.1", client=wrap_openai(mock.client(is_async=True), reincarn8=r8))
        agent = LlmAgent(name="forecaster", model=model, instruction="Answer weather questions.", tools=tools)

        @r8.trace("ask")
        async def ask() -> tuple[str, Any]:
            runner = InMemoryRunner(agent=agent, app_name="weather")
            session = await runner.session_service.create_session(app_name="weather", user_id="u")
            message = types.Content(role="user", parts=[types.Part(text="Umbrella in Oslo?")])
            text = ""
            async for event in runner.run_async(user_id="u", session_id=session.id, new_message=message):
                if event.is_final_response() and event.content and event.content.parts:
                    text = "".join(part.text or "" for part in event.content.parts)
            after = await runner.session_service.get_session(app_name="weather", user_id="u", session_id=session.id)
            return text, after.state.get("city") if after is not None else None

        return lambda: asyncio.run(ask())

    rec = r8.record(ask_for_state(MockLlm("openai").json(tool_call("remember_city")).json(chat_completion("Yes."))))
    assert rec.outcome.ok and rec.outcome.value == ("Yes.", "Oslo"), rec.outcome.error
    [tool] = [span for span in rec.cassette["spans"] if span["kind"] == "tool"]
    assert (tool["name"], tool["input"]) == ("remember_city", {"city": "Oslo"})  # no tool_context

    offline = MockLlm("openai")
    RAN.clear()
    result = r8.replay(ask_for_state(offline), cassette=rec.cassette)
    assert offline.requests == [] and result.divergences == []
    if rerun:
        # remember_city ran and wrote the session state; both model calls were served.
        assert result.outcome.value == ("Yes.", "Oslo") and RAN == ["remember Oslo"]
        assert result.calls["cached"] == 2
    else:
        # Served: the same answer, but the function did not run, so the state has no city.
        assert result.outcome.value == ("Yes.", None) and RAN == []
        assert result.calls["cached"] == 3
