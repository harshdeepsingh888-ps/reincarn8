"""LlamaIndex agents with a mocked OpenAI API: skipped unless llama-index-core and llama-index-llms-openai are
installed.

No `from __future__ import annotations` here: LlamaIndex finds a tool's Context parameter by its annotation object, so a
string annotation would not be passed the Context.

A FunctionAgent (or an AgentWorkflow) on llama_index.llms.openai.OpenAI, given a wrapped AsyncOpenAI client (on
httpx.MockTransport, so nothing leaves the machine): recorded, then replayed with no request and the tools not run.
"""

import asyncio
import json
from typing import Any

import pytest

pytest.importorskip("llama_index.core")
pytest.importorskip("llama_index.llms.openai")

from llama_index.core.agent.workflow import AgentWorkflow, FunctionAgent
from llama_index.core.tools import FunctionTool
from llama_index.core.workflow import Context
from llama_index.llms.openai import OpenAI as LlamaOpenAI

from helpers import make_trace
from llm_helpers import MockLlm, anthropic_message, chat_completion
from reincarn8 import trace_llama_index_llm, trace_llama_index_tools, wrap_openai

# Building an agent, LlamaIndex lists its steps with inspect.getmembers over the pydantic agent
# (workflows/utils.py get_steps_from_instance), which reads attributes pydantic deprecates on an instance
# (__fields__, __fields_set__, model_computed_fields, model_fields): DeprecationWarnings reported from inspect.py,
# which -W error would turn into failures. Not ours to fix.
pytestmark = pytest.mark.filterwarnings("ignore::DeprecationWarning:inspect")

RAN: list[str] = []


@pytest.fixture(autouse=True)
def _clear() -> None:
    RAN.clear()


def get_weather(city: str) -> str:
    """The current weather in a city."""
    RAN.append(city)
    return f"{city}: 14°C, light rain"


async def remember_city(ctx: Context, city: str) -> str:
    """Remembers the city the user asked about."""
    await ctx.store.set("city", city)
    RAN.append(f"remember {city}")
    return "saved"


def broken_weather(city: str) -> str:
    """The current weather in a city."""
    RAN.append(f"broken {city}")
    raise ValueError(f"no station near {city}")


def tool_call(name: str, arguments: dict[str, Any], call_id: str = "call_1") -> dict[str, Any]:
    reply = chat_completion(content=None)
    reply["choices"][0]["message"]["tool_calls"] = [
        {"id": call_id, "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}
    ]
    reply["choices"][0]["finish_reason"] = "tool_calls"
    return reply


def chunk(delta: dict[str, Any], finish: str | None = None) -> dict[str, Any]:
    return {
        "id": "chatcmpl-s", "object": "chat.completion.chunk", "created": 1767225600, "model": "gpt-4.1",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish, "logprobs": None}],
    }


def streamed_tool_call(name: str, arguments: dict[str, Any]) -> list[dict[str, Any]]:
    function = {"name": name, "arguments": json.dumps(arguments)}
    call = {"index": 0, "id": "call_1", "type": "function", "function": function}
    return [chunk({"role": "assistant", "tool_calls": [call]}), chunk({}, "tool_calls")]


def streamed_answer(text: str) -> list[dict[str, Any]]:
    return [chunk({"role": "assistant", "content": text}), chunk({}, "stop")]


def llm_for(r8: Any, mock: MockLlm, **options: Any) -> LlamaOpenAI:
    return LlamaOpenAI(model="gpt-4.1", api_key="sk-test",
                       async_openai_client=wrap_openai(mock.client(is_async=True), reincarn8=r8), **options)


def ask(r8: Any, agent: Any) -> Any:
    @r8.trace("ask")
    async def run() -> str:
        return str(await agent.run(user_msg="Do I need an umbrella in Oslo?"))

    return lambda: asyncio.run(run())


def tool_spans(cassette: dict[str, Any]) -> list[dict[str, Any]]:
    return [span for span in cassette["spans"] if span["kind"] == "tool"]


@pytest.mark.parametrize("streaming", [False, True], ids=["chat", "streamed"])
def test_a_function_agent_records_and_replays_with_no_request(streaming: bool) -> None:
    r8, _ = make_trace()
    tools = trace_llama_index_tools([get_weather], reincarn8=r8)

    def mock() -> MockLlm:
        if streaming:
            return MockLlm("openai").sse(streamed_tool_call("get_weather", {"city": "Oslo"})).sse(
                streamed_answer("Yes, take an umbrella."))
        return MockLlm("openai").json(tool_call("get_weather", {"city": "Oslo"})).json(
            chat_completion("Yes, take an umbrella."))

    agent = FunctionAgent(tools=tools, llm=llm_for(r8, mock()), streaming=streaming)
    recorded = r8.record(ask(r8, agent))
    assert recorded.outcome.ok, recorded.outcome.error
    assert "umbrella" in recorded.outcome.value and RAN == ["Oslo"]
    assert [(span["name"], span["input"]) for span in tool_spans(recorded.cassette)] == [
        ("get_weather", {"city": "Oslo"})
    ]

    offline = MockLlm("openai")
    RAN.clear()
    agent = FunctionAgent(tools=tools, llm=llm_for(r8, offline), streaming=streaming)
    replay = r8.replay(ask(r8, agent), cassette=recorded.cassette)
    assert offline.requests == [] and RAN == []
    assert replay.outcome.value == recorded.outcome.value
    assert replay.divergences == [] and replay.calls["cached"] == 3


def test_a_context_tool_records_the_model_s_arguments_only() -> None:
    r8, _ = make_trace()
    tools = trace_llama_index_tools([remember_city], reincarn8=r8)
    mock = MockLlm("openai").json(tool_call("remember_city", {"city": "Oslo"})).json(chat_completion("Noted."))
    agent = FunctionAgent(tools=tools, llm=llm_for(r8, mock), streaming=False)
    recorded = r8.record(ask(r8, agent))
    assert recorded.outcome.ok, recorded.outcome.error
    assert RAN == ["remember Oslo"]
    assert [(span["name"], span["input"]) for span in tool_spans(recorded.cassette)] == [
        ("remember_city", {"city": "Oslo"})
    ]

    offline = MockLlm("openai")
    RAN.clear()
    agent = FunctionAgent(tools=tools, llm=llm_for(r8, offline), streaming=False)
    replay = r8.replay(ask(r8, agent), cassette=recorded.cassette)
    # Served: the function did not run, so ctx.store was not written.
    assert offline.requests == [] and RAN == [] and replay.outcome.value == "Noted."


@pytest.mark.parametrize("rerun", [True, False], ids=["rerun", "served"])
def test_a_rerun_context_tool_writes_the_real_context_in_a_full_replay(rerun: bool) -> None:
    r8, _ = make_trace()
    tools = trace_llama_index_tools([remember_city, get_weather], reincarn8=r8,
                                    rerun=["remember_city"] if rerun else ())

    def ask_with_context(agent: Any) -> Any:
        @r8.trace("ask")
        async def run() -> tuple[str, Any]:
            ctx = Context(agent)
            answer = str(await agent.run(user_msg="Do I need an umbrella in Oslo?", ctx=ctx))
            return answer, await ctx.store.get("city", default=None)

        return lambda: asyncio.run(run())

    mock = MockLlm("openai").json(tool_call("remember_city", {"city": "Oslo"})).json(
        tool_call("get_weather", {"city": "Oslo"}, "call_2")).json(chat_completion("Yes, take an umbrella."))
    agent = FunctionAgent(tools=tools, llm=llm_for(r8, mock), streaming=False)
    recorded = r8.record(ask_with_context(agent))
    assert recorded.outcome.ok, recorded.outcome.error
    assert recorded.outcome.value == ("Yes, take an umbrella.", "Oslo")
    assert [(span["name"], span["input"]) for span in tool_spans(recorded.cassette)] == [
        ("remember_city", {"city": "Oslo"}), ("get_weather", {"city": "Oslo"})
    ]

    offline = MockLlm("openai")
    RAN.clear()
    agent = FunctionAgent(tools=tools, llm=llm_for(r8, offline), streaming=False)
    replay = r8.replay(ask_with_context(agent), cassette=recorded.cassette)
    assert offline.requests == [] and replay.divergences == []
    if rerun:
        # remember_city ran and wrote ctx.store; the model calls and get_weather were served.
        assert replay.outcome.value == ("Yes, take an umbrella.", "Oslo") and RAN == ["remember Oslo"]
        assert replay.calls["cached"] == 4
    else:
        # Served: the same answer, but the function did not run, so ctx.store has no city.
        assert replay.outcome.value == ("Yes, take an umbrella.", None) and RAN == []
        assert replay.calls["cached"] == 5


def test_a_tool_error_is_served_so_the_model_sees_the_same_error() -> None:
    r8, _ = make_trace()
    tools = trace_llama_index_tools([broken_weather], reincarn8=r8)
    live = MockLlm("openai").json(tool_call("broken_weather", {"city": "Oslo"})).json(
        chat_completion("I could not get the weather."))
    agent = FunctionAgent(tools=tools, llm=llm_for(r8, live), streaming=False)
    recorded = r8.record(ask(r8, agent))
    assert recorded.outcome.ok, recorded.outcome.error
    [tool] = tool_spans(recorded.cassette)
    assert tool["status"] == "error"
    # What the model was shown: the tool message carries the error's text.
    shown = live.requests[1]["body"]["messages"][-1]
    assert shown["role"] == "tool" and "no station near Oslo" in str(shown["content"])

    offline = MockLlm("openai")
    RAN.clear()
    agent = FunctionAgent(tools=tools, llm=llm_for(r8, offline), streaming=False)
    replay = r8.replay(ask(r8, agent), cassette=recorded.cassette)
    # The served call raised, so _call_tool made the same is_error ToolOutput, and the next model call (served, so
    # matched by its input) got the same tool message.
    assert offline.requests == [] and RAN == []
    assert replay.divergences == [] and replay.outcome.value == "I could not get the weather."


def test_an_agent_workflow_hands_off_live_in_a_replay() -> None:
    r8, _ = make_trace()

    def workflow(mock: MockLlm) -> AgentWorkflow:
        llm = llm_for(r8, mock)
        triage = FunctionAgent(name="triage", description="Routes questions.", llm=llm, streaming=False,
                               can_handoff_to=["forecaster"], tools=[])
        forecaster = FunctionAgent(name="forecaster", description="Answers weather questions.", llm=llm,
                                   streaming=False, tools=[get_weather])
        built = AgentWorkflow(agents=[triage, forecaster], root_agent="triage")
        return trace_llama_index_tools(built, reincarn8=r8)

    live = (
        MockLlm("openai")
        .json(tool_call("handoff", {"to_agent": "forecaster", "reason": "a weather question"}))
        .json(tool_call("get_weather", {"city": "Oslo"}, "call_2"))
        .json(chat_completion("Yes, take an umbrella."))
    )
    recorded = r8.record(ask(r8, workflow(live)))
    assert recorded.outcome.ok, recorded.outcome.error
    assert "umbrella" in recorded.outcome.value and RAN == ["Oslo"]
    # The handoff is never traced: it makes no outside call, and has to switch agents in a replay too.
    assert [span["name"] for span in tool_spans(recorded.cassette)] == ["get_weather"]

    offline = MockLlm("openai")
    RAN.clear()
    replay = r8.replay(ask(r8, workflow(offline)), cassette=recorded.cassette)
    assert offline.requests == [] and RAN == []
    assert replay.outcome.value == recorded.outcome.value and replay.divergences == []


def test_llama_index_retries_a_served_rate_limit_as_it_did_live() -> None:
    """llama_index.llms.openai retries RateLimitError itself (tenacity, llm_retry_decorator; stop_after_attempt counts
    every attempt, so max_retries=2 is one retry). Not streamed: a streamed call fails while it is read, outside the
    retry. In the replay the served 429 is a RateLimitError again, so LlamaIndex retries, and the retry is served
    from the recording's second call."""
    r8, _ = make_trace()
    live = MockLlm("openai")
    live.replies.append(lambda: live.http.Response(
        429, json={"error": {"message": "Rate limit reached", "type": "rate_limit_error"}},
        headers={"retry-after": "0"}))
    live.json(chat_completion("Yes, take an umbrella."))
    agent = FunctionAgent(tools=[], llm=llm_for(r8, live, max_retries=2), streaming=False)
    recorded = r8.record(ask(r8, agent))
    assert recorded.outcome.ok, recorded.outcome.error
    assert len(live.requests) == 2
    llm_spans = [span for span in recorded.cassette["spans"] if span["kind"] == "llm"]
    assert [span["status"] for span in llm_spans] == ["error", "ok"]

    offline = MockLlm("openai")
    agent = FunctionAgent(tools=[], llm=llm_for(r8, offline, max_retries=2), streaming=False)
    replay = r8.replay(ask(r8, agent), cassette=recorded.cassette)
    assert offline.requests == []
    assert replay.outcome.value == recorded.outcome.value and replay.divergences == []
    assert replay.calls["cached"] == 2


def test_the_private_attributes_the_helpers_touch_are_still_there() -> None:
    """A version pin: FunctionTool's _real_fn, _fn, _async_fn and ctx_param_name, and the OpenAI LLM's reuse_client,
    _get_client / _get_aclient and _client / _aclient."""
    r8, _ = make_trace()
    tool = FunctionTool.from_defaults(remember_city)
    assert (tool._real_fn, tool.ctx_param_name) == (remember_city, "ctx")
    assert trace_llama_index_tools([tool], reincarn8=r8) == [tool]
    assert getattr(tool._async_fn, "__reincarn8_tool__", False) and getattr(tool._fn, "__reincarn8_tool__", False)

    llm = LlamaOpenAI(model="gpt-4.1", api_key="sk-test")
    assert llm.reuse_client is True
    trace_llama_index_llm(llm, reincarn8=r8)
    assert llm._get_aclient() is llm._aclient and llm._get_client() is llm._client
    assert getattr(llm._aclient.chat.completions.create, "__reincarn8_wrapped__", False)


def test_an_anthropic_llm_s_clients_are_wrapped_in_place() -> None:
    llms_anthropic = pytest.importorskip("llama_index.llms.anthropic")
    r8, _ = make_trace()
    llm = llms_anthropic.Anthropic(model="claude-sonnet-4-5", api_key="sk-test")
    assert trace_llama_index_llm(llm, reincarn8=r8) is llm
    assert getattr(llm._aclient.messages.create, "__reincarn8_wrapped__", False)
    assert getattr(llm._client.messages.create, "__reincarn8_wrapped__", False)


# -- Claude through llama_index.llms.anthropic -------------------------------------------------------------------


def claude_tool_use(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return anthropic_message(
        content=[{"type": "tool_use", "id": "toolu_1", "name": name, "input": arguments}], stop_reason="tool_use"
    )


def claude_events(blocks: list[dict[str, Any]], stop_reason: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = [{"type": "message_start", "message": {
        "id": "msg_s", "type": "message", "role": "assistant", "model": "claude-sonnet-4-5", "content": [],
        "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 15, "output_tokens": 1}}}]
    for index, block in enumerate(blocks):
        if block["type"] == "text":
            events += [
                {"type": "content_block_start", "index": index, "content_block": {"type": "text", "text": ""}},
                {"type": "content_block_delta", "index": index,
                 "delta": {"type": "text_delta", "text": block["text"]}},
            ]
        else:
            events += [
                {"type": "content_block_start", "index": index,
                 "content_block": {"type": "tool_use", "id": block["id"], "name": block["name"], "input": {}}},
                {"type": "content_block_delta", "index": index,
                 "delta": {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}},
            ]
        events.append({"type": "content_block_stop", "index": index})
    events += [
        {"type": "message_delta", "delta": {"stop_reason": stop_reason, "stop_sequence": None},
         "usage": {"output_tokens": 20}},
        {"type": "message_stop"},
    ]
    return events


def claude_llm(r8: Any, mock: MockLlm) -> Any:
    """LlamaIndex's Anthropic LLM, its own clients swapped for ones on the mock transport, then wrapped in place."""
    llms_anthropic = pytest.importorskip("llama_index.llms.anthropic")
    llm = llms_anthropic.Anthropic(model="claude-sonnet-4-5", api_key="sk-test")
    llm._client = mock.client()
    llm._aclient = mock.client(is_async=True)
    return trace_llama_index_llm(llm, reincarn8=r8)


@pytest.mark.parametrize("streaming", [False, True], ids=["chat", "streamed"])
def test_a_function_agent_on_claude_records_and_replays_with_no_request(streaming: bool) -> None:
    anthropic = pytest.importorskip("anthropic")
    pytest.importorskip("llama_index.llms.anthropic")
    if int(anthropic.__version__.split(".")[0]) >= 1:
        pytest.skip(f"llama-index-llms-anthropic 0.13.2 passes temperature to messages.create, which anthropic "
                    f"{anthropic.__version__} no longer takes: it fails in LlamaIndex itself (anthropic<1 works)")
    r8, _ = make_trace()
    tools = trace_llama_index_tools([get_weather], reincarn8=r8)
    tool_use = {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "Oslo"}}
    answer = "Yes, take an umbrella."

    def mock() -> MockLlm:
        if streaming:
            return MockLlm("anthropic").sse(claude_events([tool_use], "tool_use")).sse(
                claude_events([{"type": "text", "text": answer}], "end_turn"))
        return MockLlm("anthropic").json(claude_tool_use("get_weather", {"city": "Oslo"})).json(
            anthropic_message(content=[{"type": "text", "text": answer}]))

    live = mock()
    agent = FunctionAgent(tools=tools, llm=claude_llm(r8, live), streaming=streaming)
    try:
        recorded = r8.record(ask(r8, agent))
    except TypeError as error:  # in case a version check above is not enough
        if "temperature" in str(error):
            pytest.skip(f"LlamaIndex's Anthropic LLM fails with this anthropic: {error}")
        raise
    assert recorded.outcome.ok, recorded.outcome.error
    assert "umbrella" in recorded.outcome.value and RAN == ["Oslo"] and len(live.requests) == 2
    assert [span["kind"] for span in recorded.cassette["spans"]].count("llm") == 2

    offline = MockLlm("anthropic")
    RAN.clear()
    agent = FunctionAgent(tools=tools, llm=claude_llm(r8, offline), streaming=streaming)
    replay = r8.replay(ask(r8, agent), cassette=recorded.cassette)
    assert offline.requests == [] and RAN == []
    assert replay.outcome.value == recorded.outcome.value
    assert replay.divergences == [] and replay.calls["cached"] == 3
