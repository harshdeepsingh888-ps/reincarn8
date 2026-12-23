"""trace_langchain_tools over a StructuredTool-shaped fake: LangChain is not installed.

The fake calls its function as langchain-core 1.9.6's StructuredTool._run does: the model's arguments and the values
LangChain or LangGraph injects (state, runtime, tool_call_id), all as keyword arguments.
"""

from __future__ import annotations

import dataclasses
import inspect
from collections.abc import Callable
from typing import Any

import pydantic
import pytest

from helpers import make_trace
from reincarn8 import ReplayBlockedError, trace_langchain_tools


class WeatherArgs(pydantic.BaseModel):
    city: str


@dataclasses.dataclass
class StructuredTool:
    """What @tool makes, as far as trace_langchain_tools and a tool call read it."""

    name: str
    func: Callable[..., Any] | None = None
    coroutine: Callable[..., Any] | None = None
    tool_call_schema: Any = WeatherArgs

    def model_copy(self, update: dict[str, Any]) -> StructuredTool:
        return dataclasses.replace(self, **update)

    def run(self, args: dict[str, Any], **injected: Any) -> Any:
        assert self.func is not None
        return self.func(**args, **injected)

    async def arun(self, args: dict[str, Any], **injected: Any) -> Any:
        assert self.coroutine is not None
        return await self.coroutine(**args, **injected)


class OtherTool:
    """A BaseTool subclass with its own _run: not a StructuredTool."""

    name = "other"


def injected(call_id: str) -> dict[str, Any]:
    return {"state": {"messages": [f"msg for {call_id}"]}, "runtime": object(), "tool_call_id": call_id}


def make_weather(calls: list[dict[str, Any]]) -> Callable[..., str]:
    def get_weather(city: str, state: dict[str, Any], runtime: Any, tool_call_id: str) -> str:
        """The weather in a city."""
        calls.append({"city": city, "state": state, "runtime": runtime, "tool_call_id": tool_call_id})
        return f"{city}: 14°C"

    return get_weather


def tool_spans(spans: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [span for span in spans if span["kind"] == "tool"]


def test_only_the_models_arguments_are_recorded() -> None:
    r8, transport = make_trace()
    calls: list[dict[str, Any]] = []
    [tool] = trace_langchain_tools([StructuredTool("get_weather", func=make_weather(calls))], reincarn8=r8)
    values = injected("call_1")
    result = r8.trace("agent")(lambda: tool.run({"city": "Oslo"}, **values))()
    r8.flush()
    assert result == "Oslo: 14°C"
    [span] = tool_spans(transport.spans)
    assert span["name"] == "get_weather"
    assert span["input"] == {"city": "Oslo"}
    assert span["output"] == "Oslo: 14°C"
    # The injected values reach the function unchanged.
    assert calls[0]["state"] is values["state"] and calls[0]["runtime"] is values["runtime"]
    assert calls[0]["tool_call_id"] == "call_1"


def test_a_json_schema_tool_call_schema_is_read_too() -> None:
    r8, transport = make_trace()
    schema = {"type": "object", "properties": {"city": {"type": "string"}}}
    [tool] = trace_langchain_tools(
        [StructuredTool("get_weather", func=make_weather([]), tool_call_schema=schema)], reincarn8=r8
    )
    r8.trace("agent")(lambda: tool.run({"city": "Oslo"}, **injected("call_1")))()
    r8.flush()
    assert tool_spans(transport.spans)[0]["input"] == {"city": "Oslo"}


def test_copies_are_returned_and_other_tools_are_left_alone() -> None:
    r8, _ = make_trace()
    original = StructuredTool("get_weather", func=make_weather([]))
    other = OtherTool()
    traced, same = trace_langchain_tools([original, other], reincarn8=r8)
    assert same is other
    assert traced is not original and original.func is not traced.func
    # LangChain reads the function's signature (injected arguments) and docstring: they show through.
    assert inspect.signature(traced.func) == inspect.signature(original.func)
    assert traced.func.__doc__ == "The weather in a city." and traced.func.__name__ == "get_weather"
    # Tracing twice does not wrap twice.
    [again] = trace_langchain_tools([traced], reincarn8=r8)
    assert again.func is traced.func


def test_an_unreadable_schema_leaves_the_tool_unchanged() -> None:
    tool = StructuredTool("get_weather", func=make_weather([]), tool_call_schema=None)
    assert trace_langchain_tools([tool])[0] is tool


def test_in_a_replay_served_then_blocked_unless_in_live_tools() -> None:
    r8, _ = make_trace()
    calls: list[dict[str, Any]] = []
    [tool] = trace_langchain_tools([StructuredTool("get_weather", func=make_weather(calls))], reincarn8=r8)
    third = ["Tromsø"]

    @r8.trace("agent")
    def agent() -> list[Any]:
        results: list[Any] = []
        for n, city in enumerate(["Oslo", "Bergen", third[0]]):
            try:
                # A new tool_call_id and state on every run, as with a live model.
                results.append(tool.run({"city": city}, **injected(f"call_{n}_{len(calls)}")))
            except ReplayBlockedError as error:
                results.append(error)
        return results

    rec = r8.record(agent)
    assert rec.outcome.ok, rec.outcome.error
    tools = [span for span in rec.cassette["spans"] if span["kind"] == "tool"]
    bergen = next(span for span in tools if span["input"]["city"] == "Bergen")

    calls.clear()
    third[0] = "Narvik"
    result = r8.replay(agent, cassette=rec.cassette, from_span_id=bergen["spanId"])
    assert result.outcome.ok, result.outcome.error
    oslo, bergen_result, narvik = result.outcome.value
    assert oslo == "Oslo: 14°C"  # served: the function did not run for it
    assert bergen_result == "Bergen: 14°C"
    assert isinstance(narvik, ReplayBlockedError)
    assert [call["city"] for call in calls] == ["Bergen"]
    assert [step.mode for step in result.steps if step.kind == "tool"] == ["cached", "live", "blocked"]

    calls.clear()
    live = r8.replay(agent, cassette=rec.cassette, from_span_id=bergen["spanId"], live_tools=["get_weather"])
    assert live.outcome.value[2] == "Narvik: 14°C"
    assert [call["city"] for call in calls] == ["Bergen", "Narvik"]


async def test_async_tools_are_recorded_and_served() -> None:
    r8, _ = make_trace()
    calls: list[str] = []

    async def get_weather(city: str, tool_call_id: str) -> str:
        calls.append(city)
        return f"{city}: 14°C"

    [tool] = trace_langchain_tools([StructuredTool("get_weather", coroutine=get_weather)], reincarn8=r8)
    assert inspect.iscoroutinefunction(tool.coroutine)

    async def run() -> str:
        return await tool.arun({"city": "Oslo"}, tool_call_id=f"call_{len(calls)}")

    agent = r8.trace("agent")(run)
    rec = await r8.arecord(agent)
    assert rec.outcome.value == "Oslo: 14°C"
    [span] = [span for span in rec.cassette["spans"] if span["kind"] == "tool"]
    assert span["input"] == {"city": "Oslo"}
    calls.clear()
    result = await r8.areplay(agent, cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C"
    assert calls == []


def test_untraced_the_tool_only_runs() -> None:
    calls: list[dict[str, Any]] = []
    not_a_reincarn8 = object()
    [tool] = trace_langchain_tools([StructuredTool("get_weather", func=make_weather(calls))], reincarn8=not_a_reincarn8)
    assert tool.run({"city": "Oslo"}, **injected("call_1")) == "Oslo: 14°C"
    assert len(calls) == 1


@pytest.mark.parametrize("schema", [WeatherArgs, {"properties": {"city": {}}}])
def test_positional_input_is_recorded_with_the_arguments(schema: Any) -> None:
    r8, transport = make_trace()

    def lookup(query: str, city: str = "", tool_call_id: str = "") -> str:
        return f"{query}/{city}"

    [tool] = trace_langchain_tools([StructuredTool("lookup", func=lookup, tool_call_schema=schema)], reincarn8=r8)
    r8.trace("agent")(lambda: tool.func("rain", city="Oslo", tool_call_id="call_1"))()
    r8.flush()
    assert tool_spans(transport.spans)[0]["input"] == ["rain", {"city": "Oslo"}]
