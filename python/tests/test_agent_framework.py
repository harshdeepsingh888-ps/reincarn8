"""trace_agent_framework_tools over stand-ins shaped as agent-framework-core 1.29.0's: Agent Framework is not
installed.

The stand-ins keep what a tool call reads:
- FunctionTool (_tools.py) keeps the function as func, finds the parameter annotated FunctionInvocationContext by
  its type hints (_context_parameter_name), passes the bound instance first for a method (_instance), runs a sync
  function in asyncio.to_thread, and parses what it returns into the tool result.
- The function-invocation layer turns an exception into "Error: Function failed.", with " Exception: <text>" when
  include_detailed_errors is on (_function_error_result).
- HandoffBuilder's handoff tools have their function defined in agent_framework_orchestrations._handoff.
"""

import asyncio
import inspect
import json
import typing
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import trace_agent_framework_tools

RAN: list[str] = []


@pytest.fixture(autouse=True)
def _clear() -> None:
    RAN.clear()


class FunctionInvocationContext:
    """agent_framework.FunctionInvocationContext, as far as a tool reads it."""

    def __init__(self) -> None:
        self.metadata: dict[str, Any] = {}
        self.kwargs: dict[str, Any] = {}


class FunctionTool:
    """agent_framework.FunctionTool, as far as a call goes."""

    def __init__(self, func: Any, name: str | None = None) -> None:
        self.func = func
        self.name = name or func.__name__
        self._instance: Any = None
        self._context_parameter_name: str | None = None
        hints = typing.get_type_hints(func)
        for parameter in inspect.signature(func).parameters:
            hint = hints.get(parameter)
            if hint is FunctionInvocationContext or FunctionInvocationContext in typing.get_args(hint):
                self._context_parameter_name = parameter

    def bind(self, instance: Any) -> "FunctionTool":
        """__get__: a method's tool, with the instance bound."""
        bound = FunctionTool(self.func, self.name)
        bound._instance = instance
        return bound

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        if self._instance is not None:
            return self.func(self._instance, *args, **kwargs)
        return self.func(*args, **kwargs)

    async def invoke(self, *, arguments: dict[str, Any], context: FunctionInvocationContext | None = None) -> str:
        call_kwargs = dict(arguments)
        if self._context_parameter_name is not None:
            call_kwargs[self._context_parameter_name] = context or FunctionInvocationContext()
        if inspect.iscoroutinefunction(self.func):
            result = await self(**call_kwargs)
        else:
            result = await asyncio.to_thread(self, **call_kwargs)
        return result if isinstance(result, str) else json.dumps(result)


def tool(func: Any) -> FunctionTool:
    return FunctionTool(func)


class Agent:
    """agent_framework.Agent, as far as its tools go: normalized into FunctionTools in default_options."""

    def __init__(self, tools: list[Any]) -> None:
        self.default_options: dict[str, Any] = {
            "tools": [t if isinstance(t, FunctionTool) else tool(t) for t in tools]
        }

    @property
    def tools(self) -> list[FunctionTool]:
        return self.default_options["tools"]


async def invoke_tool(tool_: FunctionTool, arguments: dict[str, Any], detailed: bool,
                      context: FunctionInvocationContext | None = None) -> str:
    """The function-invocation layer: an exception becomes the tool result."""
    try:
        return await tool_.invoke(arguments=arguments, context=context)
    except Exception as exception:
        message = "Error: Function failed."
        return f"{message} Exception: {exception}" if detailed else message


def run_tools(r8: Any, calls: list[tuple[FunctionTool, dict[str, Any]]], detailed: bool = False,
              context: FunctionInvocationContext | None = None) -> Any:
    @r8.trace("agent")
    async def agent() -> list[str]:
        return [await invoke_tool(t, args, detailed, context) for t, args in calls]

    return lambda: asyncio.run(agent())


def tool_spans(transport: Any) -> list[dict[str, Any]]:
    return [span for span in transport.spans if span["kind"] == "tool"]


def get_weather(city: str, units: str = "C") -> str:
    """The current weather in a city."""
    RAN.append(city)
    return f"{city}: 14°{units}"


async def get_weather_async(city: str) -> dict[str, Any]:
    """The current weather in a city."""
    RAN.append(f"async {city}")
    return {"city": city, "temperature": 14}


def remember(city: str, ctx: FunctionInvocationContext) -> str:
    """Remembers the city."""
    ctx.metadata["city"] = city
    RAN.append(f"remember {city}")
    return "saved"


def remember_annotated_as_text(city: str, ctx: "FunctionInvocationContext | None" = None) -> str:
    """The context by a string annotation, in a union: Agent Framework reads it through its type hints."""
    assert ctx is not None
    ctx.metadata["city"] = city
    RAN.append(f"remember {city}")
    return "saved"


def broken(city: str) -> str:
    RAN.append(f"broken {city}")
    raise ValueError(f"no station near {city}")


class Stations:
    def __init__(self) -> None:
        self.prefix = "OSL"

    def look_up(self, city: str) -> str:
        """The station nearest a city."""
        RAN.append(f"look up {city}")
        return f"{self.prefix}-1"


def test_plain_functions_come_back_wrapped_and_agent_framework_reads_the_same_tool() -> None:
    r8, transport = make_trace()
    sync_tool, async_tool, context_tool = trace_agent_framework_tools([get_weather, get_weather_async, remember],
                                                                      reincarn8=r8)
    assert inspect.signature(sync_tool) == inspect.signature(get_weather)
    assert (sync_tool.__name__, sync_tool.__doc__) == ("get_weather", get_weather.__doc__)
    assert inspect.iscoroutinefunction(async_tool) and not inspect.iscoroutinefunction(sync_tool)
    assert tool(context_tool)._context_parameter_name == "ctx"

    agent = Agent([sync_tool, async_tool])
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"}), (agent.tools[1], {"city": "Bergen"})])
    assert run() == ["Oslo: 14°C", '{"city": "Bergen", "temperature": 14}']
    r8.flush()
    assert [(span["name"], span["input"]) for span in tool_spans(transport)] == [
        ("get_weather", {"city": "Oslo"}),
        ("get_weather_async", {"city": "Bergen"}),
    ]


def test_a_function_tool_and_an_agent_are_traced_in_place_once() -> None:
    r8, transport = make_trace()
    named = FunctionTool(get_weather, name="weather")
    assert trace_agent_framework_tools([named], reincarn8=r8) == [named]
    assert trace_agent_framework_tools(named, reincarn8=r8) is named
    agent = Agent([named, get_weather_async])
    assert trace_agent_framework_tools(agent, reincarn8=r8) is agent
    trace_agent_framework_tools(agent, reincarn8=r8)
    assert run_tools(r8, [(agent.tools[0], {"city": "Oslo"}), (agent.tools[1], {"city": "Bergen"})])()[0] == (
        "Oslo: 14°C"
    )
    r8.flush()
    assert [span["name"] for span in tool_spans(transport)] == ["weather", "get_weather_async"]


def test_a_function_traced_already_is_traced_once() -> None:
    r8, transport = make_trace()
    wrapped = r8.wrap(kind="tool")(get_weather)
    agent = Agent(trace_agent_framework_tools([wrapped], reincarn8=r8))
    trace_agent_framework_tools(agent, reincarn8=r8)
    run_tools(r8, [(agent.tools[0], {"city": "Oslo"})])()
    r8.flush()
    assert [span["name"] for span in tool_spans(transport)] == ["get_weather"]


def test_record_then_replay_serves_the_tool_and_agent_framework_parses_the_same_result() -> None:
    r8, _ = make_trace()
    agent = Agent(trace_agent_framework_tools([get_weather, get_weather_async], reincarn8=r8))
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo", "units": "F"}), (agent.tools[1], {"city": "Bergen"})])
    recorded = r8.record(run)
    assert RAN == ["Oslo", "async Bergen"]

    RAN.clear()
    replay = r8.replay(run, cassette=recorded.cassette)
    assert replay.outcome.value == recorded.outcome.value and RAN == []
    assert replay.divergences == [] and replay.calls["cached"] == 2


@pytest.mark.parametrize("fn", [remember, remember_annotated_as_text], ids=["annotated", "string annotation"])
def test_the_context_is_passed_through_and_left_out_of_the_input(fn: Any) -> None:
    r8, transport = make_trace()
    agent = Agent(trace_agent_framework_tools([fn], reincarn8=r8))
    context = FunctionInvocationContext()
    assert run_tools(r8, [(agent.tools[0], {"city": "Oslo"})], context=context)() == ["saved"]
    assert agent.tools[0]._context_parameter_name == "ctx" and context.metadata == {"city": "Oslo"}
    r8.flush()
    assert [span["input"] for span in tool_spans(transport)] == [{"city": "Oslo"}]


def test_a_method_s_instance_is_passed_through_and_left_out_of_the_input() -> None:
    r8, transport = make_trace()
    method_tool = FunctionTool(Stations.look_up)
    trace_agent_framework_tools([method_tool], reincarn8=r8)
    bound = method_tool.bind(Stations())
    run = run_tools(r8, [(bound, {"city": "Oslo"})])
    recorded = r8.record(run)
    assert recorded.outcome.value == ["OSL-1"]
    [span] = [span for span in recorded.cassette["spans"] if span["kind"] == "tool"]
    assert (span["name"], span["input"]) == ("look_up", {"city": "Oslo"})

    RAN.clear()
    replay = r8.replay(run, cassette=recorded.cassette)
    assert replay.outcome.value == ["OSL-1"] and RAN == [] and replay.divergences == []
    del transport


@pytest.mark.parametrize("detailed", [False, True], ids=["plain errors", "detailed errors"])
def test_a_served_tool_error_gives_the_model_the_same_result(detailed: bool) -> None:
    r8, _ = make_trace()
    agent = Agent(trace_agent_framework_tools([broken], reincarn8=r8))
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"})], detailed=detailed)
    recorded = r8.record(run)
    expected = "Error: Function failed." + (" Exception: no station near Oslo" if detailed else "")
    assert recorded.outcome.value == [expected]

    RAN.clear()
    replay = r8.replay(run, cassette=recorded.cassette)
    assert replay.outcome.value == [expected] and RAN == [] and replay.divergences == []


def test_a_handoff_tool_is_never_traced_and_a_user_tool_named_handoff_to_is() -> None:
    r8, transport = make_trace()

    def _handoff_tool() -> None:
        """HandoffBuilder's: a middleware answers it, so it never runs."""

    _handoff_tool.__module__ = "agent_framework_orchestrations._handoff"
    handoff = FunctionTool(_handoff_tool, name="handoff_to_forecaster")

    def handoff_to_desk(city: str) -> str:
        RAN.append(f"desk {city}")
        return "queued"

    user_tool = FunctionTool(handoff_to_desk)
    trace_agent_framework_tools([handoff, user_tool], reincarn8=r8)
    assert handoff.func is _handoff_tool
    assert trace_agent_framework_tools([_handoff_tool])[0] is _handoff_tool
    run_tools(r8, [(user_tool, {"city": "Oslo"})])()
    r8.flush()
    assert [span["name"] for span in tool_spans(transport)] == ["handoff_to_desk"]


def test_rerun_runs_a_context_tool_in_every_replay_so_its_state_is_written() -> None:
    r8, _ = make_trace()
    agent = Agent([FunctionTool(remember, name="save_city"), get_weather])
    trace_agent_framework_tools(agent, reincarn8=r8, rerun=["save_city"])
    calls = [(agent.tools[0], {"city": "Oslo"}), (agent.tools[1], {"city": "Bergen"})]
    recorded = r8.record(run_tools(r8, calls))
    assert RAN == ["remember Oslo", "Bergen"]
    save_span = next(span for span in recorded.cassette["spans"] if span["name"] == "save_city")
    assert save_span["input"] == {"city": "Oslo"}  # the context is left out

    RAN.clear()
    context = FunctionInvocationContext()
    replay = r8.replay(run_tools(r8, calls, context=context), cassette=recorded.cassette)
    # A full replay: save_city runs and writes the state; get_weather is served.
    assert replay.outcome.value == recorded.outcome.value
    assert context.metadata == {"city": "Oslo"} and RAN == ["remember Oslo"]
    assert replay.divergences == [] and replay.calls["cached"] == 1


def test_rerun_names_are_checked_before_anything_is_traced() -> None:
    r8, _ = make_trace()
    agent = Agent([remember, get_weather])
    before = agent.tools[0].func
    with pytest.raises(ValueError, match=r"'remembr', which matches none of its tools.*'remember', 'get_weather'"):
        trace_agent_framework_tools(agent, reincarn8=r8, rerun=["remembr"])
    assert agent.tools[0].func is before
    with pytest.raises(TypeError, match="not a string"):
        trace_agent_framework_tools(agent, reincarn8=r8, rerun="remember")
    with pytest.raises(ValueError, match=r"traced already.*replay='rerun'"):
        trace_agent_framework_tools([r8.wrap(kind="tool")(get_weather)], reincarn8=r8, rerun=["get_weather"])

    def _handoff_tool() -> None:
        """HandoffBuilder's."""

    _handoff_tool.__module__ = "agent_framework_orchestrations._handoff"
    with pytest.raises(ValueError, match="handoff tools are never traced"):
        trace_agent_framework_tools([FunctionTool(_handoff_tool, name="handoff_to_x")], reincarn8=r8,
                                    rerun=["handoff_to_x"])
    trace_agent_framework_tools(agent, reincarn8=r8, rerun=["remember"])
    traced = agent.tools[0].func
    trace_agent_framework_tools(agent, reincarn8=r8, rerun=["remember"])
    assert agent.tools[0].func is traced


def test_anything_else_is_returned_unchanged() -> None:
    marker, hosted = object(), {"type": "web_search"}
    assert trace_agent_framework_tools([marker, hosted]) == [marker, hosted]
    assert trace_agent_framework_tools(marker) is marker
    declared = FunctionTool(get_weather)
    declared.func = None
    trace_agent_framework_tools([declared])
    assert declared.func is None
