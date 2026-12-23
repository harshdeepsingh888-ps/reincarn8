"""trace_pydantic_ai_tools over stand-ins for Pydantic AI's AbstractCapability, ToolFailed and ModelRetry: Pydantic AI
is not installed. The stand-ins call the hook as pydantic-ai-slim 2.84.0's tool_manager does:
wrap_tool_execute(ctx, call=..., tool_def=..., args=<validated dict>, handler=<async (args) -> result>).
tests/test_pydantic_ai_e2e.py runs a real Agent when pydantic-ai is installed.
"""

from __future__ import annotations

import sys
import types
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import pytest

import reincarn8._pydantic_ai as pydantic_ai_module
from helpers import make_trace
from reincarn8 import ReplayBlockedError, trace_pydantic_ai_tools


class AbstractCapability:
    def __class_getitem__(cls, item: Any) -> Any:
        return cls


class ToolFailed(Exception):
    def __init__(self, message: str) -> None:
        self.message = message
        super().__init__(message)


class ModelRetry(Exception):
    def __init__(self, message: str) -> None:
        self.message = message
        super().__init__(message)


@pytest.fixture(autouse=True)
def fake_pydantic_ai(monkeypatch: pytest.MonkeyPatch) -> None:
    package = types.ModuleType("pydantic_ai")
    capabilities = types.ModuleType("pydantic_ai.capabilities")
    exceptions = types.ModuleType("pydantic_ai.exceptions")
    capabilities.AbstractCapability = AbstractCapability  # type: ignore[attr-defined]
    exceptions.ToolFailed = ToolFailed  # type: ignore[attr-defined]
    exceptions.ModelRetry = ModelRetry  # type: ignore[attr-defined]
    for name, module in [("pydantic_ai", package), ("pydantic_ai.capabilities", capabilities),
                         ("pydantic_ai.exceptions", exceptions)]:
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setattr(pydantic_ai_module, "_capability_class", None)


@dataclass
class ToolDef:
    name: str


Handler = Callable[[dict[str, Any]], Awaitable[Any]]


async def call_tool(capability: Any, name: str, args: dict[str, Any], handler: Handler) -> Any:
    """A tool call, as Pydantic AI makes it: through the capability's hook, the tool running in handler."""
    return await capability.wrap_tool_execute(object(), call=object(), tool_def=ToolDef(name), args=args,
                                              handler=handler)


def weather_tool(calls: list[str]) -> Handler:
    async def handler(args: dict[str, Any]) -> dict[str, Any]:
        calls.append(args["city"])
        if args["city"] == "Atlantis":
            raise ToolFailed("no such city: Atlantis")
        if args["city"] == "":
            raise ModelRetry("give a city")
        return {"city": args["city"], "temperature": 14}

    return handler


def tool_spans(spans: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [span for span in spans if span["kind"] == "tool"]


async def test_recorded_with_the_validated_arguments_then_served_without_running() -> None:
    r8, _ = make_trace()
    capability = trace_pydantic_ai_tools(reincarn8=r8)
    assert capability.id == "reincarn8_tools"
    calls: list[str] = []

    @r8.trace("agent")
    async def agent() -> Any:
        return await call_tool(capability, "get_weather", {"city": "Paris"}, weather_tool(calls))

    rec = await r8.arecord(agent)
    assert rec.outcome.value == {"city": "Paris", "temperature": 14}
    [span] = tool_spans(rec.cassette["spans"])
    assert (span["name"], span["input"], span["output"]) == ("get_weather", {"city": "Paris"},
                                                             {"city": "Paris", "temperature": 14})
    calls.clear()
    result = await r8.areplay(agent, cassette=rec.cassette)
    assert result.outcome.value == {"city": "Paris", "temperature": 14}
    assert calls == []
    assert [step.mode for step in result.steps if step.kind == "tool"] == ["cached"]


@pytest.mark.parametrize(("city", "error_type"), [("Atlantis", ToolFailed), ("", ModelRetry)])
async def test_a_failure_the_model_saw_is_raised_again_as_itself(city: str, error_type: type[Exception]) -> None:
    r8, _ = make_trace()
    capability = trace_pydantic_ai_tools(reincarn8=r8)
    calls: list[str] = []

    @r8.trace("agent")
    async def agent() -> str:
        try:
            await call_tool(capability, "get_weather", {"city": city}, weather_tool(calls))
        except (ToolFailed, ModelRetry) as error:
            return f"{type(error).__name__}: {error.message}"
        return "no error"

    rec = await r8.arecord(agent)
    calls.clear()
    result = await r8.areplay(agent, cassette=rec.cassette)
    assert result.outcome.value == rec.outcome.value
    assert result.outcome.value.startswith(f"{error_type.__name__}: ")
    assert calls == []


async def test_any_other_recorded_error_is_raised_as_recorded() -> None:
    r8, _ = make_trace()
    capability = trace_pydantic_ai_tools(reincarn8=r8)

    async def broken(args: dict[str, Any]) -> Any:
        raise KeyError("city")

    @r8.trace("agent")
    async def agent() -> str:
        try:
            await call_tool(capability, "get_weather", {"city": "Oslo"}, broken)
        except KeyError as error:
            return f"{type(error).__name__} {error}"
        return "no error"

    rec = await r8.arecord(agent)
    result = await r8.areplay(agent, cassette=rec.cassette)
    assert (rec.outcome.value, result.outcome.value) == ("KeyError 'city'", "KeyError 'city'")


@pytest.mark.parametrize("on_blocked", ["raise", "tell_model"])
async def test_a_new_call_after_the_replay_point_is_blocked_unless_live(on_blocked: str) -> None:
    r8, _ = make_trace()
    capability = trace_pydantic_ai_tools(reincarn8=r8, on_blocked=on_blocked)
    calls: list[str] = []
    cities = ["Oslo", "Bergen"]

    @r8.trace("agent")
    async def agent() -> list[Any]:
        results: list[Any] = []
        for city in cities:
            try:
                results.append(await call_tool(capability, "get_weather", {"city": city}, weather_tool(calls)))
            except (ReplayBlockedError, ToolFailed) as error:
                results.append(error)
        return results

    rec = await r8.arecord(agent)
    oslo = next(span for span in tool_spans(rec.cassette["spans"]) if span["input"]["city"] == "Oslo")
    calls.clear()
    cities[1] = "Narvik"
    result = await r8.areplay(agent, cassette=rec.cassette, from_span_id=oslo["spanId"])
    refused = result.outcome.value[1]
    if on_blocked == "raise":
        assert type(refused) is ReplayBlockedError
    else:
        assert type(refused) is ToolFailed
        assert "get_weather would run live with new input" in refused.message
    assert calls == ["Oslo"]

    calls.clear()
    live = await r8.areplay(agent, cassette=rec.cassette, from_span_id=oslo["spanId"], live_tools=["get_weather"])
    assert live.outcome.value[1] == {"city": "Narvik", "temperature": 14}
    assert calls == ["Oslo", "Narvik"]


async def test_untraced_the_tool_only_runs() -> None:
    calls: list[str] = []
    capability = trace_pydantic_ai_tools(reincarn8=object())
    assert await call_tool(capability, "get_weather", {"city": "Oslo"}, weather_tool(calls)) == {
        "city": "Oslo", "temperature": 14}
    assert calls == ["Oslo"]


def test_on_blocked_is_checked() -> None:
    with pytest.raises(ValueError, match="on_blocked must be one of raise, tell_model"):
        trace_pydantic_ai_tools(on_blocked="ignore")


def test_without_pydantic_ai_it_says_what_to_install(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "pydantic_ai.capabilities", None)
    with pytest.raises(ImportError, match="trace_pydantic_ai_tools needs pydantic-ai"):
        trace_pydantic_ai_tools()
