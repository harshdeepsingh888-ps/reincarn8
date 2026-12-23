"""agno_tool_hook and raise_agno_error over stand-ins shaped as agno 3.3.5's: Agno is not installed.

The stand-ins keep what a tool call reads: FunctionCall.execute() and aexecute() (tools/function.py) run the tool
through the tool_hooks as nested middleware, pass each hook only the parameters it declares, by name, and give it a
func that calls the next hook, or the tool. The sync chain skips an async hook; the async chain's func is async, and
it awaits what a sync hook returns.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Callable
from enum import Enum
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import AgnoRunError, agno_tool_hook, raise_agno_error

RAN: list[str] = []


@pytest.fixture(autouse=True)
def _clear() -> None:
    RAN.clear()


def get_weather(city: str) -> str:
    RAN.append(city)
    return f"{city}: 14°C"


async def get_weather_async(city: str) -> str:
    RAN.append(f"async {city}")
    return f"{city}: 14°C"


# Agno's names for the parameters a hook may declare (FunctionCall._build_hook_args).
HOOK_ARGUMENTS = {"function_name", "name", "func", "function", "function_call", "args", "arguments", "agent", "team",
                  "run_context"}


def _hook_args(hook: Callable[..., Any], name: str, func: Callable[..., Any], args: dict[str, Any]) -> dict[str, Any]:
    """The arguments Agno passes a hook: only those it declares, by name."""
    given = {"function_name": name, "name": name, "func": func, "function": func, "function_call": func,
             "args": args, "arguments": args, "agent": None, "team": None, "run_context": None}
    return {key: given[key] for key in inspect.signature(hook).parameters if key in given}


def execute(name: str, entrypoint: Callable[..., Any], args: dict[str, Any], hooks: list[Callable[..., Any]]) -> Any:
    """FunctionCall.execute(): the hooks nested around the tool, the first outermost; async hooks are skipped."""
    call: Callable[..., Any] = entrypoint
    for hook in reversed([hook for hook in hooks if not inspect.iscoroutinefunction(hook)]):
        def nested(hook: Callable[..., Any] = hook, inner: Callable[..., Any] = call, **kwargs: Any) -> Any:
            return hook(**_hook_args(hook, name, inner, kwargs))
        call = nested
    return call(**args)


async def aexecute(name: str, entrypoint: Callable[..., Any], args: dict[str, Any],
                   hooks: list[Callable[..., Any]]) -> Any:
    """FunctionCall.aexecute(): each func is async, and what a hook returns is awaited if it is awaitable."""
    async def tool(**kwargs: Any) -> Any:
        result = entrypoint(**kwargs)
        return await result if inspect.isawaitable(result) else result

    call: Callable[..., Any] = tool
    for hook in reversed(hooks):
        async def nested(hook: Callable[..., Any] = hook, inner: Callable[..., Any] = call, **kwargs: Any) -> Any:
            result = hook(**_hook_args(hook, name, inner, kwargs))
            return await result if inspect.isawaitable(result) else result
        call = nested
    return await call(**args)


def tool_spans(transport: Any) -> list[dict[str, Any]]:
    return [span for span in transport.spans if span["kind"] == "tool"]


def test_the_hook_takes_parameters_agno_passes_by_name_and_is_sync() -> None:
    hook = agno_tool_hook()
    assert set(inspect.signature(hook).parameters) <= HOOK_ARGUMENTS
    # The sync chain skips an async hook, with a warning.
    assert not inspect.iscoroutinefunction(hook)


def test_a_sync_tool_call_is_a_tool_span_named_after_the_function() -> None:
    r8, transport = make_trace()
    hook = agno_tool_hook(reincarn8=r8)
    agent = r8.trace("agent")(lambda: execute("get_weather", get_weather, {"city": "Oslo"}, [hook]))
    assert agent() == "Oslo: 14°C"
    r8.flush()
    [span] = tool_spans(transport)
    assert span["name"] == "get_weather"
    assert span["input"] == {"city": "Oslo"}
    assert span["output"] == "Oslo: 14°C"
    assert RAN == ["Oslo"]


@pytest.mark.parametrize("entrypoint", [get_weather, get_weather_async], ids=["sync tool", "async tool"])
def test_in_an_async_run_the_sync_hook_records_through_the_async_func(entrypoint: Callable[..., Any]) -> None:
    r8, transport = make_trace()
    hook = agno_tool_hook(reincarn8=r8)

    @r8.trace("agent")
    async def agent() -> Any:
        return await aexecute("get_weather", entrypoint, {"city": "Oslo"}, [hook])

    assert asyncio.run(agent()) == "Oslo: 14°C"
    r8.flush()
    [span] = tool_spans(transport)
    assert (span["name"], span["input"], span["output"]) == ("get_weather", {"city": "Oslo"}, "Oslo: 14°C")


def test_a_recorded_tool_call_is_served_in_a_replay_sync_and_async() -> None:
    r8, _ = make_trace()
    hook = agno_tool_hook(reincarn8=r8)
    agent = r8.trace("agent")(lambda: execute("get_weather", get_weather, {"city": "Oslo"}, [hook]))
    rec = r8.record(agent)
    assert rec.outcome.ok and RAN == ["Oslo"]
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C"
    assert result.divergences == [] and result.calls["cached"] == 1
    assert RAN == ["Oslo"], "served, not run again"

    @r8.trace("agent")
    async def async_agent() -> Any:
        return await aexecute("get_weather", get_weather_async, {"city": "Oslo"}, [hook])

    rec = r8.record(lambda: asyncio.run(async_agent()))
    RAN.clear()
    result = r8.replay(lambda: asyncio.run(async_agent()), cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C" and result.calls["cached"] == 1
    assert RAN == []


def test_a_new_input_after_the_replay_point_runs_only_if_the_tool_is_live() -> None:
    r8, _ = make_trace()
    hook = agno_tool_hook(reincarn8=r8)
    city = ["Oslo"]
    agent = r8.trace("agent")(lambda: execute("get_weather", get_weather, {"city": city[0]}, [hook]))
    rec = r8.record(agent)
    root = next(span for span in rec.cassette["spans"] if span["kind"] == "agent")
    city[0] = "Bergen"
    result = r8.replay(agent, cassette=rec.cassette, from_span_id=root["spanId"], live_tools=["get_weather"])
    assert result.outcome.value == "Bergen: 14°C"
    assert RAN == ["Oslo", "Bergen"]


def test_other_hooks_still_run_around_it() -> None:
    r8, transport = make_trace()
    seen: list[str] = []

    def logging_hook(name: str, function: Callable[..., Any], arguments: dict[str, Any]) -> Any:
        seen.append(f"{name}({arguments['city']})")
        return function(**arguments)

    agent = r8.trace("agent")(
        lambda: execute("get_weather", get_weather, {"city": "Oslo"}, [logging_hook, agno_tool_hook(reincarn8=r8)])
    )
    assert agent() == "Oslo: 14°C"
    r8.flush()
    assert seen == ["get_weather(Oslo)"] and len(tool_spans(transport)) == 1


class RunStatus(str, Enum):
    """agno.run.base.RunStatus, as far as raise_agno_error reads it."""

    completed = "COMPLETED"
    error = "ERROR"


class RunOutput:
    def __init__(self, status: RunStatus, content: Any) -> None:
        self.status, self.content = status, content


class Event:
    def __init__(self, event: str, content: Any = None) -> None:
        self.event, self.content = event, content


def test_raise_agno_error_raises_for_a_failed_run_and_returns_any_other() -> None:
    done = RunOutput(RunStatus.completed, "Take an umbrella.")
    assert raise_agno_error(done) is done
    failed = RunOutput(RunStatus.error, "llm \"chat gpt-4.1\" has another input than the recorded one")
    with pytest.raises(AgnoRunError, match="another input") as caught:
        raise_agno_error(failed)
    assert caught.value.run is failed
    assert isinstance(caught.value, RuntimeError)


def test_raise_agno_error_raises_for_a_run_error_event_of_a_stream() -> None:
    content = Event("RunContent", "Take")
    assert raise_agno_error(content) is content
    with pytest.raises(AgnoRunError, match="rate limited"):
        raise_agno_error(Event("RunError", "rate limited"))
    with pytest.raises(AgnoRunError, match="the Agno run failed"):
        raise_agno_error(Event("RunError"))


def test_a_divergence_agno_swallowed_still_fails_the_recorded_function() -> None:
    """Agno returns a failed run normally: raise_agno_error makes the traced function fail, as the run did."""
    r8, _ = make_trace()
    agent = r8.trace("agent")(lambda: raise_agno_error(RunOutput(RunStatus.error, "connection refused")))
    rec = r8.record(agent)
    assert not rec.outcome.ok and isinstance(rec.outcome.error, AgnoRunError)


def test_an_agno_agent_records_and_replays_with_no_request() -> None:
    """Real Agno, a mocked OpenAI: agent → llm → tool → llm, then a replay with no request and no tool run."""
    pytest.importorskip("agno")
    pytest.importorskip("openai")
    from agno.agent import Agent
    from agno.models.openai import OpenAIChat

    from llm_helpers import MockLlm, chat_completion
    from reincarn8 import wrap_openai

    tool_call = chat_completion(content=None)
    tool_call["choices"][0]["message"]["tool_calls"] = [
        {"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": '{"city": "Oslo"}'}}
    ]
    tool_call["choices"][0]["finish_reason"] = "tool_calls"
    r8, _ = make_trace()

    def agent_for(mock: MockLlm) -> Any:
        model = OpenAIChat(id="gpt-4.1", client=wrap_openai(mock.client(), reincarn8=r8))
        agent = Agent(model=model, tools=[get_weather], tool_hooks=[agno_tool_hook(reincarn8=r8)], telemetry=False)
        return r8.trace("ask")(lambda: raise_agno_error(agent.run("Umbrella in Oslo?")).content)

    rec = r8.record(agent_for(MockLlm("openai").json(tool_call).json(chat_completion("Yes, take one."))))
    assert rec.outcome.ok and rec.outcome.value == "Yes, take one.", rec.outcome.error
    kinds = [span["kind"] for span in rec.cassette["spans"]]
    assert kinds.count("llm") == 2 and kinds.count("tool") == 1
    [tool] = [span for span in rec.cassette["spans"] if span["kind"] == "tool"]
    assert (tool["name"], tool["input"]) == ("get_weather", {"city": "Oslo"})

    offline = MockLlm("openai")
    RAN.clear()
    result = r8.replay(agent_for(offline), cassette=rec.cassette)
    assert offline.requests == [] and RAN == []
    assert result.outcome.value == "Yes, take one."
    assert result.divergences == [] and result.calls["cached"] == 3
