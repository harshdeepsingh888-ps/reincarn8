"""trace_adk_tools with real google-adk, on a mocked OpenAI API (wrap_openai) and a mocked Gemini API (wrap_genai):
skipped unless google-adk and openai are installed.

An LlmAgent on OpenAILlm with a wrapped AsyncOpenAI client, or on ADK's Gemini model given a wrapped google-genai
client (both on httpx.MockTransport, so nothing leaves the machine), run by InMemoryRunner: agent → llm → tool → llm,
recorded, then replayed with no request and the tool not run.
"""

from __future__ import annotations

import asyncio
import json
import warnings
from typing import Any

import pytest

# ADK's telemetry imports opentelemetry._logs, deprecated in opentelemetry 1.46: a DeprecationWarning on import,
# which -W error would turn into a collection error.
with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)
    pytest.importorskip("google.adk")
    pytest.importorskip("openai")

    import httpx
    from google import genai
    from google.adk.agents import LlmAgent
    from google.adk.agents.run_config import RunConfig, StreamingMode
    from google.adk.integrations.openai import OpenAILlm
    from google.adk.models.google_llm import Gemini
    from google.adk.runners import InMemoryRunner
    from google.adk.tools import FunctionTool, ToolContext
    from google.genai import types

from helpers import make_trace
from llm_helpers import MockLlm, chat_completion
from reincarn8 import trace_adk_tools, wrap_genai, wrap_openai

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


# -- Gemini: ADK's own model, given a wrapped google-genai client -----------------------------------------------------

GEMINI_MODEL = "gemini-2.5-flash"
_GOOGLE_ENVIRONMENT = ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT",
                       "GOOGLE_CLOUD_LOCATION", "GOOGLE_GENAI_HTTP_CLIENT")


class FakeGemini:
    """The Gemini API on httpx.MockTransport: each request gets the next reply, as JSON or (streamed) as SSE."""

    def __init__(self, replies: list[dict[str, Any]], stream: bool) -> None:
        self.replies = list(replies)
        self.stream = stream
        self.requests: list[str] = []

    def handler(self, request: Any) -> Any:
        self.requests.append(str(request.url))
        if not self.replies:
            raise AssertionError(f"unexpected request to {request.url}")
        reply = self.replies.pop(0)
        if self.stream:
            return httpx.Response(200, content=f"data: {json.dumps(reply)}\n\n".encode(),
                                  headers={"content-type": "text/event-stream"})
        return httpx.Response(200, json=reply)

    def client(self) -> Any:
        transport = {"client_args": {"transport": httpx.MockTransport(self.handler)},
                     "async_client_args": {"transport": httpx.MockTransport(self.handler)}}
        return genai.Client(api_key="secret-test-key", http_options=transport)


def gemini_reply(part: dict[str, Any], prompt: int, output: int) -> dict[str, Any]:
    return {"candidates": [{"content": {"role": "model", "parts": [part]}, "finishReason": "STOP", "index": 0}],
            "usageMetadata": {"promptTokenCount": prompt, "candidatesTokenCount": output,
                              "totalTokenCount": prompt + output},
            "modelVersion": GEMINI_MODEL}


def gemini_replies() -> list[dict[str, Any]]:
    return [gemini_reply({"functionCall": {"name": "get_weather", "args": {"city": "Oslo"}}}, 30, 8),
            gemini_reply({"text": "Yes, take an umbrella."}, 45, 6)]


def ask_gemini(r8: Any, fake: FakeGemini, tools: list[Any]) -> Any:
    @r8.trace("ask")
    async def ask() -> str:
        # ADK's Gemini keeps the client it is given for its lifetime: one agent per event loop, so build it here.
        model = Gemini(model=GEMINI_MODEL, client=wrap_genai(fake.client(), reincarn8=r8))
        agent = LlmAgent(name="forecaster", model=model, instruction="Answer weather questions.", tools=tools)
        runner = InMemoryRunner(agent=agent, app_name="weather")
        session = await runner.session_service.create_session(app_name="weather", user_id="u")
        message = types.Content(role="user", parts=[types.Part(text="Umbrella in Oslo?")])
        config = RunConfig(streaming_mode=StreamingMode.SSE if fake.stream else StreamingMode.NONE)
        text = ""
        async for event in runner.run_async(user_id="u", session_id=session.id, new_message=message,
                                            run_config=config):
            if event.is_final_response() and event.content and event.content.parts:
                text = "".join(part.text or "" for part in event.content.parts)
        return text

    return lambda: asyncio.run(ask())


@pytest.fixture
def _no_google_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in _GOOGLE_ENVIRONMENT:
        monkeypatch.delenv(name, raising=False)


def _record_gemini(stream: bool) -> tuple[Any, list[Any], Any]:
    RAN.clear()
    r8, _ = make_trace()
    tools = trace_adk_tools([get_weather], reincarn8=r8)
    rec = r8.record(ask_gemini(r8, FakeGemini(gemini_replies(), stream), tools))
    assert rec.outcome.ok and rec.outcome.value == "Yes, take an umbrella.", rec.outcome.error
    assert RAN == ["Oslo"]
    return r8, tools, rec


@pytest.mark.usefixtures("_no_google_environment")
@pytest.mark.parametrize("stream", [False, True], ids=["generate_content", "SSE"])
def test_an_adk_gemini_agent_records_and_replays_with_no_request(stream: bool) -> None:
    r8, tools, rec = _record_gemini(stream)
    spans = rec.cassette["spans"]
    llms = [span for span in spans if span["kind"] == "llm"]
    [tool] = [span for span in spans if span["kind"] == "tool"]
    assert len(llms) == 2 and (tool["name"], tool["input"]) == ("get_weather", {"city": "Oslo"})
    assert all(span["model"] == GEMINI_MODEL and span["provider"] == "gcp.gemini" for span in llms)
    assert [(span["usage"]["inputTokens"], span["usage"]["outputTokens"]) for span in llms] == [(30, 8), (45, 6)]
    assert "secret-test-key" not in json.dumps(rec.cassette)

    offline = FakeGemini([], stream)
    RAN.clear()
    result = r8.replay(ask_gemini(r8, offline, tools), cassette=rec.cassette)
    assert offline.requests == [] and RAN == []
    assert result.outcome.value == "Yes, take an umbrella."
    assert result.divergences == [] and result.calls["cached"] == 3


@pytest.mark.usefixtures("_no_google_environment")
@pytest.mark.parametrize("stream", [False, True], ids=["generate_content", "SSE"])
def test_an_adk_gemini_replay_from_the_second_model_call_serves_the_tool_before_it(stream: bool) -> None:
    r8, tools, rec = _record_gemini(stream)
    second = [span for span in rec.cassette["spans"] if span["kind"] == "llm"][1]
    live = FakeGemini([gemini_reply({"text": "No umbrella needed."}, 45, 5)], stream)
    RAN.clear()
    result = r8.replay(ask_gemini(r8, live, tools), cassette=rec.cassette, from_span_id=second["spanId"])
    assert result.outcome.ok and result.outcome.value == "No umbrella needed.", result.outcome.error
    assert len(live.requests) == 1 and RAN == []  # the first model call and the tool were served
    assert result.divergences == []
