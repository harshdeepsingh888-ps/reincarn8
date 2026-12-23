"""trace_adk_tools over stand-ins shaped as google-adk 2.17.1's: ADK is not installed.

The stand-in keeps what a tool call reads: FunctionTool (tools/function_tool.py) reads the function's signature,
passes ADK's context to a parameter named tool_context or annotated with ToolContext or Context, calls the function
with the model's arguments as keyword arguments, and awaits it if it is a coroutine function.
"""

from __future__ import annotations

import asyncio
import inspect
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import trace_adk_tools

RAN: list[str] = []


@pytest.fixture(autouse=True)
def _clear() -> None:
    RAN.clear()


class ToolContext:
    """google.adk.tools.ToolContext, as far as a tool reads it."""

    def __init__(self) -> None:
        self.state: dict[str, Any] = {}


class FunctionTool:
    """google.adk.tools.FunctionTool, as far as a call goes."""

    def __init__(self, func: Any) -> None:
        self.func = func
        self.name = func.__name__

    def _context_parameter(self) -> str | None:
        for name, parameter in inspect.signature(self.func).parameters.items():
            annotation = parameter.annotation
            text = annotation if isinstance(annotation, str) else getattr(annotation, "__name__", "")
            if name == "tool_context" or text in ("ToolContext", "CallbackContext", "Context"):
                return name
        return None

    async def run_async(self, args: dict[str, Any], tool_context: ToolContext) -> Any:
        call = dict(args)
        context = self._context_parameter()
        if context is not None:
            call[context] = tool_context
        if inspect.iscoroutinefunction(self.func):
            return await self.func(**call)
        return self.func(**call)


def get_weather(city: str, units: str = "C") -> str:
    """The current weather in a city."""
    RAN.append(city)
    return f"{city}: 14°{units}"


async def get_weather_async(city: str) -> str:
    """The current weather in a city."""
    RAN.append(f"async {city}")
    return f"{city}: 14°C"


def remember(city: str, tool_context: ToolContext) -> str:
    tool_context.state["city"] = city
    RAN.append(city)
    return "saved"


def remember_annotated(city: str, ctx: ToolContext) -> str:
    """ctx is ADK's context by its annotation, which is text here (from __future__ import annotations)."""
    ctx.state["city"] = city
    RAN.append(city)
    return "saved"


def remember_callback(city: str, context: CallbackContext) -> str:  # noqa: F821
    """ADK's CallbackContext is its ToolContext under another name: a string annotation here too."""
    context.state["city"] = city
    RAN.append(city)
    return "saved"


def tool_spans(transport: Any) -> list[dict[str, Any]]:
    return [span for span in transport.spans if span["kind"] == "tool"]


def call(r8: Any, tool: Any, args: dict[str, Any], context: ToolContext | None = None) -> Any:
    @r8.trace("agent")
    async def agent() -> Any:
        return await FunctionTool(tool).run_async(args, context or ToolContext())

    return asyncio.run(agent())


def test_a_sync_and_an_async_function_record_their_arguments_by_name() -> None:
    r8, transport = make_trace()
    sync_tool, async_tool = trace_adk_tools([get_weather, get_weather_async], reincarn8=r8)
    assert call(r8, sync_tool, {"city": "Oslo"}) == "Oslo: 14°C"
    assert call(r8, async_tool, {"city": "Bergen"}) == "Bergen: 14°C"
    assert inspect.iscoroutinefunction(async_tool) and not inspect.iscoroutinefunction(sync_tool)
    r8.flush()
    assert [(span["name"], span["input"], span["output"]) for span in tool_spans(transport)] == [
        ("get_weather", {"city": "Oslo"}, "Oslo: 14°C"),
        ("get_weather_async", {"city": "Bergen"}, "Bergen: 14°C"),
    ]


def test_positional_arguments_are_recorded_by_name_too() -> None:
    r8, transport = make_trace()
    [tool] = trace_adk_tools([get_weather], reincarn8=r8)
    assert r8.trace("agent")(lambda: tool("Oslo", "F"))() == "Oslo: 14°F"
    r8.flush()
    assert tool_spans(transport)[0]["input"] == {"city": "Oslo", "units": "F"}


def test_adk_reads_the_same_signature_name_and_docstring() -> None:
    [tool, async_tool, context_tool] = trace_adk_tools([get_weather, get_weather_async, remember])
    assert inspect.signature(tool) == inspect.signature(get_weather)
    assert (tool.__name__, tool.__doc__) == ("get_weather", get_weather.__doc__)
    assert inspect.signature(async_tool) == inspect.signature(get_weather_async)
    # The context parameter stays in the signature: ADK finds it there to pass its context.
    assert list(inspect.signature(context_tool).parameters) == ["city", "tool_context"]


@pytest.mark.parametrize(
    "fn",
    [remember, remember_annotated, remember_callback],
    ids=["named tool_context", "annotated ToolContext", "annotated CallbackContext"],
)
def test_adk_s_context_is_passed_through_and_left_out_of_the_input(fn: Any) -> None:
    r8, transport = make_trace()
    [tool] = trace_adk_tools([fn], reincarn8=r8)
    context = ToolContext()
    assert call(r8, tool, {"city": "Oslo"}, context) == "saved"
    assert context.state == {"city": "Oslo"}
    r8.flush()
    assert tool_spans(transport)[0]["input"] == {"city": "Oslo"}


def test_a_live_tool_s_input_stream_is_left_out_of_the_input() -> None:
    """In live (bidi) mode ADK passes a LiveRequestQueue to a parameter named input_stream."""
    r8, transport = make_trace()

    async def monitor(symbol: str, input_stream: object) -> str:
        return f"{symbol} watched"

    [tool] = trace_adk_tools([monitor], reincarn8=r8)
    queue = object()
    assert asyncio.run(r8.trace("agent")(lambda: tool(symbol="ACME", input_stream=queue))()) == "ACME watched"
    r8.flush()
    assert tool_spans(transport)[0]["input"] == {"symbol": "ACME"}


def test_a_recorded_call_is_served_in_a_replay_and_the_tool_does_not_run() -> None:
    r8, _ = make_trace()
    [tool] = trace_adk_tools([remember], reincarn8=r8)
    context = ToolContext()

    @r8.trace("agent")
    async def agent() -> Any:
        return await FunctionTool(tool).run_async({"city": "Oslo"}, context)

    rec = r8.record(lambda: asyncio.run(agent()))
    assert rec.outcome.ok and RAN == ["Oslo"]
    RAN.clear()
    context.state.clear()
    result = r8.replay(lambda: asyncio.run(agent()), cassette=rec.cassette)
    assert result.outcome.value == "saved" and result.divergences == [] and result.calls["cached"] == 1
    # Served, so not run: the context's side effects do not happen either (docs/ADK.md).
    assert RAN == [] and context.state == {}


def test_rerun_runs_a_context_tool_in_every_replay_so_its_state_is_written() -> None:
    r8, _ = make_trace()
    remember_tool, weather = trace_adk_tools([remember, get_weather], reincarn8=r8, rerun=["remember"])

    def run(context: ToolContext) -> Any:
        @r8.trace("agent")
        async def agent() -> Any:
            saved = await FunctionTool(remember_tool).run_async({"city": "Oslo"}, context)
            return saved, await FunctionTool(weather).run_async({"city": "Bergen"}, context)

        return lambda: asyncio.run(agent())

    rec = r8.record(run(ToolContext()))
    assert RAN == ["Oslo", "Bergen"]
    remember_span = next(span for span in rec.cassette["spans"] if span["name"] == "remember")
    assert remember_span["input"] == {"city": "Oslo"}  # tool_context is left out

    RAN.clear()
    context = ToolContext()
    result = r8.replay(run(context), cassette=rec.cassette)
    # A full replay: remember runs and writes the state; get_weather is served.
    assert result.outcome.value == ("saved", "Bergen: 14°C")
    assert context.state == {"city": "Oslo"} and RAN == ["Oslo"]
    assert result.divergences == [] and result.calls["cached"] == 1


def test_rerun_names_are_checked_before_anything_is_wrapped() -> None:
    r8, _ = make_trace()
    with pytest.raises(ValueError, match=r"'remembr', which matches none of its tools.*'remember', 'get_weather'"):
        trace_adk_tools([remember, get_weather], reincarn8=r8, rerun=["remembr"])
    with pytest.raises(TypeError, match="not a string"):
        trace_adk_tools([remember], reincarn8=r8, rerun="remember")
    with pytest.raises(ValueError, match="wrap the function before building a FunctionTool"):
        trace_adk_tools([FunctionTool(remember)], reincarn8=r8, rerun=["remember"])
    with pytest.raises(ValueError, match=r"traced already.*replay='rerun'"):
        trace_adk_tools([r8.wrap(kind="tool")(remember)], reincarn8=r8, rerun=["remember"])
    once = trace_adk_tools([remember], reincarn8=r8, rerun=["remember"])
    assert trace_adk_tools(once, reincarn8=r8, rerun=["remember"]) == once


def test_other_tools_pass_through_and_wrapping_twice_changes_nothing() -> None:
    r8, _ = make_trace()
    built = FunctionTool(get_weather)
    once = trace_adk_tools([get_weather, built, FunctionTool], reincarn8=r8)
    assert once[1] is built and once[2] is FunctionTool
    assert once[0] is not get_weather
    assert trace_adk_tools(once, reincarn8=r8)[0] is once[0]


def test_it_returns_a_new_list() -> None:
    tools = [get_weather]
    traced = trace_adk_tools(tools)
    assert traced is not tools and tools == [get_weather]


def test_a_function_wrapped_with_r8_wrap_as_a_tool_is_traced_once() -> None:
    r8, transport = make_trace()
    wrapped = r8.wrap(kind="tool")(get_weather)
    [tool] = trace_adk_tools([wrapped], reincarn8=r8)
    assert tool is wrapped
    assert call(r8, tool, {"city": "Oslo"}) == "Oslo: 14°C"
    r8.flush()
    assert [span["name"] for span in tool_spans(transport)] == ["get_weather"]
