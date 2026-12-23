"""trace_pydantic_ai_tools on a real Pydantic AI Agent, driven by a FunctionModel (no network). Skipped unless
pydantic-ai is installed: it is not a dependency. Written against pydantic-ai-slim 2.84.0."""

from __future__ import annotations

from typing import Any

import pytest

pytest.importorskip("pydantic_ai")

from pydantic_ai import Agent, ModelRetry, ToolFailed
from pydantic_ai.messages import ModelMessage, ModelRequest, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

from helpers import make_trace
from reincarn8 import trace_pydantic_ai_tools


def scripted_model(cities: list[str]) -> FunctionModel:
    """Asks for the weather in each city in turn, then answers with what the tool calls returned."""

    def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        requests = [message for message in messages if isinstance(message, ModelRequest)]
        asked = len(requests) - 1
        if asked < len(cities):
            return ModelResponse(parts=[ToolCallPart("get_weather", {"city": cities[asked]})])
        seen = [str(getattr(part, "content", "")) for request in requests[1:] for part in request.parts]
        return ModelResponse(parts=[TextPart(" | ".join(seen))])

    return FunctionModel(respond)


def weather_agent(r8: Any, cities: list[str], calls: list[str], on_blocked: str = "raise") -> Any:
    def get_weather(city: str) -> str:
        """The weather in a city."""
        calls.append(city)
        if city == "Atlantis":
            raise ToolFailed("no such city: Atlantis")
        if city == "Nowhere":
            raise ModelRetry("try another city")
        return f"{city}: 14°C"

    agent = Agent(scripted_model(cities), tools=[get_weather],
                  capabilities=[trace_pydantic_ai_tools(reincarn8=r8, on_blocked=on_blocked)])

    @r8.trace("agent")
    async def run() -> str:
        return (await agent.run("What's the weather?")).output

    return run


async def test_tool_calls_are_recorded_and_served_by_a_real_agent() -> None:
    r8, _ = make_trace()
    calls: list[str] = []
    run = weather_agent(r8, ["Paris", "Atlantis", "Nowhere"], calls)

    rec = await r8.arecord(run)
    assert rec.outcome.ok, rec.outcome.error
    for seen in ("Paris: 14°C", "no such city: Atlantis", "try another city"):
        assert seen in rec.outcome.value
    tools = [span for span in rec.cassette["spans"] if span["kind"] == "tool"]
    assert [(span["input"], span["status"], (span.get("error") or {}).get("type")) for span in tools] == [
        ({"city": "Paris"}, "ok", None), ({"city": "Atlantis"}, "error", "ToolFailed"),
        ({"city": "Nowhere"}, "error", "ModelRetry")]

    calls.clear()
    result = await r8.areplay(run, cassette=rec.cassette)
    assert result.outcome.ok, result.outcome.error
    assert result.outcome.value == rec.outcome.value  # the model saw the same failed result and retry prompt
    assert calls == []


@pytest.mark.parametrize("on_blocked", ["raise", "tell_model"])
async def test_a_blocked_call_fails_the_run_or_tells_the_model(on_blocked: str) -> None:
    r8, _ = make_trace()
    calls: list[str] = []
    cities = ["Paris", "Oslo"]
    run = weather_agent(r8, cities, calls, on_blocked)
    rec = await r8.arecord(run)
    paris = next(span for span in rec.cassette["spans"] if span["kind"] == "tool")

    calls.clear()
    cities[1] = "Narvik"
    result = await r8.areplay(run, cassette=rec.cassette, from_span_id=paris["spanId"])
    assert calls == ["Paris"]
    if on_blocked == "raise":
        assert not result.outcome.ok
        assert "would run live with a new input" in str(result.outcome.error)
    else:
        assert result.outcome.ok, result.outcome.error
        assert '"get_weather" would run live with a new input' in result.outcome.value
