"""trace_pydantic_ai_tools over stand-ins for Pydantic AI: it is not installed.

FakeToolManager runs a tool call as pydantic-ai-slim 2.84.0's ToolManager does (tool_manager.py):
- _raw_execute turns a tool's ToolFailed into ToolFailedError, and a ModelRetry into ToolRetryError after checking the
  tool's retries (ToolRetriesExceeded when they are used up), each raised from the tool's exception;
- _execute_with_hooks calls the capability's wrap_tool_execute(ctx, call=, tool_def=, args=<validated dict>,
  handler=<the lifecycle around _raw_execute>), and converts a ToolFailed or ModelRetry raised from the hook itself the
  same way;
- at the end of a step, each tool that asked for a retry has its retry count go up.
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


class ToolFailedError(Exception):
    pass


class ToolRetryError(Exception):
    pass


class ToolRetriesExceeded(Exception):
    pass


@pytest.fixture(autouse=True)
def fake_pydantic_ai(monkeypatch: pytest.MonkeyPatch) -> None:
    package = types.ModuleType("pydantic_ai")
    capabilities = types.ModuleType("pydantic_ai.capabilities")
    exceptions = types.ModuleType("pydantic_ai.exceptions")
    capabilities.AbstractCapability = AbstractCapability  # type: ignore[attr-defined]
    for error in (ToolFailed, ModelRetry, ToolFailedError, ToolRetryError, ToolRetriesExceeded):
        setattr(exceptions, error.__name__, error)
    for name, module in [("pydantic_ai", package), ("pydantic_ai.capabilities", capabilities),
                         ("pydantic_ai.exceptions", exceptions)]:
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setattr(pydantic_ai_module, "_capability_class", None)


@dataclass
class ToolDef:
    name: str


Tool = Callable[[dict[str, Any]], Awaitable[Any]]


class FakeToolManager:
    def __init__(self, capability: Any, max_retries: int = 1) -> None:
        self.capability = capability
        self.max_retries = max_retries
        self.retries: dict[str, int] = {}
        self.failed: set[str] = set()
        self.checks = 0
        self.raised: list[BaseException] = []  # what _raw_execute raised

    def _check(self, name: str, error: Exception) -> None:
        self.checks += 1
        if self.retries.get(name, 0) >= self.max_retries:
            raise ToolRetriesExceeded(f"Tool {name!r} exceeded max retries count of {self.max_retries}") from error
        self.failed.add(name)

    async def call(self, name: str, args: dict[str, Any], tool: Tool) -> Any:
        async def raw_execute(arguments: dict[str, Any]) -> Any:
            try:
                return await tool(arguments)
            except ToolFailed as error:
                wrapped: BaseException = ToolFailedError(error.message)
                self.raised.append(wrapped)
                raise wrapped from error
            except ModelRetry as error:
                try:
                    self._check(name, error)
                except ToolRetriesExceeded as exceeded:
                    self.raised.append(exceeded)
                    raise
                wrapped = ToolRetryError(error.message)
                self.raised.append(wrapped)
                raise wrapped from error

        try:
            return await self.capability.wrap_tool_execute(object(), call=object(), tool_def=ToolDef(name), args=args,
                                                           handler=raw_execute)
        except ModelRetry as error:
            self._check(name, error)
            raise ToolRetryError(error.message) from error
        except ToolFailed as error:
            raise ToolFailedError(error.message) from error

    async def step(self, name: str, args: dict[str, Any], tool: Tool) -> Any:
        """A tool call and what the model is shown of it; ToolRetriesExceeded ends the run."""
        try:
            return await self.call(name, args, tool)
        except ToolFailedError as error:
            return f"failed: {error}"
        except ToolRetryError as error:
            return f"retry: {error}"
        finally:
            for failed in self.failed:
                self.retries[failed] = self.retries.get(failed, 0) + 1
            self.failed.clear()


async def call_tool(capability: Any, name: str, args: dict[str, Any], tool: Tool) -> Any:
    return await FakeToolManager(capability).step(name, args, tool)


def weather_tool(calls: list[str]) -> Tool:
    async def tool(args: dict[str, Any]) -> dict[str, Any]:
        calls.append(args["city"])
        if args["city"] == "Atlantis":
            raise ToolFailed("no such city: Atlantis")
        if args["city"] == "":
            raise ModelRetry("give a city")
        return {"city": args["city"], "temperature": 14}

    return tool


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


@pytest.mark.parametrize(
    ("city", "recorded_type", "shown"),
    [("Atlantis", "ToolFailed", "failed: no such city: Atlantis"), ("", "ModelRetry", "retry: give a city")],
)
async def test_a_failure_the_model_saw_is_recorded_as_the_tools_and_shown_again(
        city: str, recorded_type: str, shown: str) -> None:
    r8, _ = make_trace()
    capability = trace_pydantic_ai_tools(reincarn8=r8)
    calls: list[str] = []
    managers: list[FakeToolManager] = []

    @r8.trace("agent")
    async def agent() -> str:
        manager = FakeToolManager(capability)
        managers.append(manager)
        return await manager.step("get_weather", {"city": city}, weather_tool(calls))

    rec = await r8.arecord(agent)
    assert rec.outcome.value == shown
    # The tool's own exception is recorded, not the error Pydantic AI wrapped it in.
    [span] = tool_spans(rec.cassette["spans"])
    assert (span["status"], span["error"]["type"]) == ("error", recorded_type)
    assert span["error"]["message"] == shown.split(": ", 1)[1]
    # Live, the retry was checked once, by _raw_execute: the hook let its error through unchanged.
    assert managers[0].checks == (1 if recorded_type == "ModelRetry" else 0)

    calls.clear()
    result = await r8.areplay(agent, cassette=rec.cassette)
    assert result.outcome.value == shown
    assert calls == []
    assert managers[1].checks == managers[0].checks


async def test_live_the_wrapped_error_goes_on_unchanged() -> None:
    r8, _ = make_trace()
    capability = trace_pydantic_ai_tools(reincarn8=r8)
    manager = FakeToolManager(capability)

    @r8.trace("agent")
    async def agent() -> BaseException:
        try:
            await manager.call("get_weather", {"city": "Atlantis"}, weather_tool([]))
        except ToolFailedError as error:
            return error
        raise AssertionError("no error")

    error = (await r8.arecord(agent)).outcome.value
    [raised] = manager.raised
    assert error is raised
    assert isinstance(error.__cause__, ToolFailed) and error.__cause__.message == "no such city: Atlantis"
    assert error.__suppress_context__ and error.__cause__.__cause__ is None


async def test_a_retry_is_counted_once_and_running_out_fails_the_same_way_in_a_replay() -> None:
    r8, _ = make_trace()
    capability = trace_pydantic_ai_tools(reincarn8=r8)
    calls: list[str] = []
    managers: list[FakeToolManager] = []

    @r8.trace("agent")
    async def agent() -> list[Any]:
        # max_retries 1: the first ModelRetry is a retry, the second uses the retries up.
        manager = FakeToolManager(capability, max_retries=1)
        managers.append(manager)
        return [await manager.step("get_weather", {"city": ""}, weather_tool(calls)) for _ in range(2)]

    rec = await r8.arecord(agent)
    assert not rec.outcome.ok and isinstance(rec.outcome.error, ToolRetriesExceeded)
    assert [span["error"]["type"] for span in tool_spans(rec.cassette["spans"])] == ["ModelRetry", "ModelRetry"]
    assert managers[0].checks == 2

    calls.clear()
    result = await r8.areplay(agent, cassette=rec.cassette)
    assert not result.outcome.ok and isinstance(result.outcome.error, ToolRetriesExceeded)
    assert str(result.outcome.error) == str(rec.outcome.error)
    assert (calls, managers[1].checks) == ([], 2)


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
            except ReplayBlockedError as error:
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
        assert refused.startswith('failed: The tool "get_weather" would run live with a new input')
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
