"""wrap_crewai_llm and trace_crewai_tools over stand-ins shaped as crewai 1.15.54's: CrewAI is not installed.

The stand-ins keep what the helpers and a call read: a BaseTool (a pydantic model from a crewai module) whose run()
validates the model's arguments with args_schema and calls _run, a Tool (what @tool makes) that calls its func, and a
native LLM that keeps its SDK clients in private attributes behind _get_sync_client() and _get_async_client().
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from typing import Any

import pydantic
import pytest

import reincarn8._crewai as crewai_helpers
from helpers import make_trace
from reincarn8 import trace_crewai_tools, wrap_crewai_llm


class WeatherArgs(pydantic.BaseModel):
    city: str
    units: str = "C"


class BaseTool(pydantic.BaseModel):
    """crewai.tools.base_tool.BaseTool, as far as a tool call reads it."""

    name: str
    args_schema: type[pydantic.BaseModel] = WeatherArgs

    def run(self, **kwargs: Any) -> Any:
        return self._run(**self.args_schema.model_validate(kwargs).model_dump())

    async def arun(self, **kwargs: Any) -> Any:
        return await self._arun(**self.args_schema.model_validate(kwargs).model_dump())

    def _run(self, **kwargs: Any) -> Any:
        raise NotImplementedError

    async def _arun(self, **kwargs: Any) -> Any:
        # As crewai 1.15.54's: a tool that runs asynchronously overrides it.
        raise NotImplementedError


BaseTool.__module__ = "crewai.tools.base_tool"


class Tool(BaseTool):
    """What @tool makes: run() calls func."""

    func: Callable[..., Any]

    def run(self, **kwargs: Any) -> Any:
        return self.func(**self.args_schema.model_validate(kwargs).model_dump())

    def _run(self, **kwargs: Any) -> Any:
        return self.func(**kwargs)


Tool.__module__ = "crewai.tools.base_tool"

RAN: list[str] = []


class GetWeather(BaseTool):
    name: str = "get_weather"

    def _run(self, city: str, units: str) -> str:
        RAN.append(city)
        return f"{city}: 14°{units}"


class AsyncWeather(GetWeather):
    async def _arun(self, city: str, units: str) -> str:
        RAN.append(f"async {city}")
        return f"{city}: 15°{units}"


@pytest.fixture(autouse=True)
def _clear_ran() -> None:
    RAN.clear()


def tool_spans(r8, transport) -> list[dict[str, Any]]:
    assert r8.flush(5)
    return [span for span in transport.spans if span["kind"] == "tool"]


# -- tools --


def test_a_base_tool_records_the_validated_arguments_once() -> None:
    r8, transport = make_trace()
    [tool] = trace_crewai_tools([GetWeather()], reincarn8=r8)
    assert r8.trace("agent")(lambda: tool.run(city="Oslo"))() == "Oslo: 14°C"
    [span] = tool_spans(r8, transport)
    assert span["name"] == "get_weather"
    # After args_schema: the default CrewAI filled in is recorded with what the model gave.
    assert span["input"] == {"city": "Oslo", "units": "C"}
    assert span["output"] == "Oslo: 14°C"
    # BaseTool's own _arun only raises NotImplementedError: it is left alone.
    assert "_arun" not in tool.__dict__


def test_a_recorded_tool_call_is_served_in_a_replay() -> None:
    r8, _ = make_trace()
    [tool] = trace_crewai_tools([GetWeather()], reincarn8=r8)
    agent = r8.trace("agent")(lambda: tool.run(city="Oslo"))
    rec = r8.record(agent)
    assert rec.outcome.ok and RAN == ["Oslo"]
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.value == "Oslo: 14°C"
    assert result.divergences == [] and result.calls["cached"] == 1
    assert RAN == ["Oslo"], "served, not run again"


def test_an_overridden_arun_is_traced() -> None:
    r8, transport = make_trace()
    [tool] = trace_crewai_tools([AsyncWeather()], reincarn8=r8)

    @r8.trace("agent")
    async def agent() -> str:
        return await tool.arun(city="Oslo")

    assert asyncio.run(agent()) == "Oslo: 15°C"
    [span] = tool_spans(r8, transport)
    assert span["input"] == {"city": "Oslo", "units": "C"} and RAN == ["async Oslo"]


def test_a_tool_made_by_the_decorator_has_its_func_traced() -> None:
    r8, transport = make_trace()

    def get_weather(city: str, units: str) -> str:
        """The weather in a city."""
        RAN.append(city)
        return f"{city}: 13°{units}"

    [tool] = trace_crewai_tools([Tool(name="get_weather", func=get_weather)], reincarn8=r8)
    r8.trace("agent")(lambda: tool.run(city="Bergen", units="F"))()
    # The ReAct path calls _run, which calls func: one span either way.
    r8.trace("agent")(lambda: tool._run(city="Oslo", units="C"))()
    spans = tool_spans(r8, transport)
    assert [span["input"] for span in spans] == [{"city": "Bergen", "units": "F"}, {"city": "Oslo", "units": "C"}]
    assert "_run" not in tool.__dict__
    assert tool.func.__name__ == "get_weather" and tool.func.__doc__ == "The weather in a city."


def test_tools_are_changed_in_place_once_and_others_are_left_alone() -> None:
    r8, _ = make_trace()
    weather = GetWeather()
    other = object()
    traced, same = trace_crewai_tools([weather, other], reincarn8=r8)
    assert traced is weather and same is other
    run = weather.__dict__["_run"]
    trace_crewai_tools([weather], reincarn8=r8)
    assert weather.__dict__["_run"] is run, "not wrapped twice"


# -- models --


class OpenAI:
    pass


OpenAI.__module__ = "openai._client"


class AsyncOpenAI:
    pass


AsyncOpenAI.__module__ = "openai._client"


class Anthropic:
    pass


Anthropic.__module__ = "anthropic._client"


class NativeLLM(pydantic.BaseModel):
    """CrewAI's native provider LLM: its SDK clients are private attributes behind two getters."""

    model: str = "gpt-4.1"
    _client: Any = pydantic.PrivateAttr(default=None)
    _async_client: Any = pydantic.PrivateAttr(default=None)

    def _get_sync_client(self) -> Any:
        return self._client

    def _get_async_client(self) -> Any:
        return self._async_client


def recording_wrappers(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, Any, Any]]:
    wrapped: list[tuple[str, Any, Any]] = []

    def fake(kind: str) -> Callable[[Any, Any], Any]:
        def wrap(client: Any, reincarn8: Any = None) -> Any:
            wrapped.append((kind, client, reincarn8))
            return client

        return wrap

    monkeypatch.setattr(crewai_helpers, "wrap_openai", fake("openai"))
    monkeypatch.setattr(crewai_helpers, "wrap_anthropic", fake("anthropic"))
    return wrapped


def test_an_openai_llm_has_both_of_its_own_clients_wrapped(monkeypatch: pytest.MonkeyPatch) -> None:
    wrapped = recording_wrappers(monkeypatch)
    r8, _ = make_trace()
    llm = NativeLLM()
    sync, async_ = OpenAI(), AsyncOpenAI()
    llm._client, llm._async_client = sync, async_
    assert wrap_crewai_llm(llm, reincarn8=r8) is llm
    assert wrapped == [("openai", sync, r8), ("openai", async_, r8)]
    assert llm._get_sync_client() is sync and llm._get_async_client() is async_


def test_an_anthropic_llm_without_an_async_client_is_wrapped(monkeypatch: pytest.MonkeyPatch) -> None:
    wrapped = recording_wrappers(monkeypatch)
    llm = NativeLLM(model="claude-sonnet-4-5")
    client = Anthropic()
    llm._client = client
    wrap_crewai_llm(llm)
    assert wrapped == [("anthropic", client, None)]


def test_an_llm_it_cannot_wrap_is_refused_clearly() -> None:
    with pytest.raises(TypeError, match="no _get_sync_client"):
        wrap_crewai_llm(object())
    llm = NativeLLM()
    with pytest.raises(TypeError, match="no client to wrap"):
        wrap_crewai_llm(llm)
    llm._client = object()
    with pytest.raises(TypeError, match="not an OpenAI or Anthropic client"):
        wrap_crewai_llm(llm)


def test_a_crewai_openai_call_records_and_replays_with_no_request() -> None:
    pytest.importorskip("openai")
    from llm_helpers import MockLlm, chat_completion

    class OpenAICompletion(NativeLLM):
        """CrewAI's OpenAI call (1.15.54): with_raw_response, raw.text checked for a gateway error, then parse()."""

        def call(self, prompt: str) -> str:
            raw = self._get_sync_client().chat.completions.with_raw_response.create(
                model=self.model, messages=[{"role": "user", "content": prompt}]
            )
            assert "error" not in json.loads(raw.text)
            return raw.parse().choices[0].message.content

    r8, _ = make_trace()
    llm = OpenAICompletion()
    llm._client = MockLlm("openai").json(chat_completion()).client()
    wrap_crewai_llm(llm, reincarn8=r8)
    agent = r8.trace("agent")(lambda: llm.call("Weather in Oslo?"))
    rec = r8.record(agent)
    assert rec.outcome.ok and rec.outcome.value == "Sunny, 21°C", rec.outcome.error
    assert [span["kind"] for span in rec.cassette["spans"]] == ["agent", "llm"]

    offline = MockLlm("openai")
    llm._client = offline.client()
    wrap_crewai_llm(llm, reincarn8=r8)
    result = r8.replay(agent, cassette=rec.cassette)
    assert offline.requests == []
    assert result.outcome.value == "Sunny, 21°C"
    assert result.divergences == [] and result.calls["cached"] == 1
