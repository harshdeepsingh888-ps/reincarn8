"""Microsoft Agent Framework agents with mocked OpenAI and Anthropic APIs: skipped unless agent-framework-core and
agent-framework-openai are installed.

An Agent on OpenAIChatClient (the Responses API) or OpenAIChatCompletionClient, given a wrapped AsyncOpenAI (or
AsyncAzureOpenAI) client on httpx.MockTransport, so nothing leaves the machine: recorded, then replayed with no
request and the tools not run. Written against agent-framework-core 1.29.0, agent-framework-openai 1.19.1,
agent-framework-orchestrations 1.4.2 and agent-framework-anthropic 1.0.0b261215 (beta).
"""

import asyncio
import json
from typing import Any

import pytest

pytest.importorskip("agent_framework")
pytest.importorskip("agent_framework_openai")

from agent_framework import Agent, FunctionInvocationContext, FunctionTool, tool
from agent_framework_openai import OpenAIChatClient, OpenAIChatCompletionClient
from pydantic import BaseModel

from helpers import make_trace
from llm_helpers import MockLlm, anthropic_message, chat_completion, response_object
from reincarn8 import trace_agent_framework_tools, wrap_anthropic, wrap_openai

RAN: list[str] = []
ANSWER = "Yes, take an umbrella."


@pytest.fixture(autouse=True)
def _clear() -> None:
    RAN.clear()


def get_weather(city: str) -> str:
    """The current weather in a city."""
    RAN.append(city)
    return f"{city}: 14°C, light rain"


def remember_city(city: str, ctx: FunctionInvocationContext) -> str:
    """Remembers the city the user asked about."""
    ctx.metadata["city"] = city
    RAN.append(f"remember {city}")
    return "saved"


def broken_weather(city: str) -> str:
    """The current weather in a city."""
    RAN.append(f"broken {city}")
    raise ValueError(f"no station near {city}")


class Forecast(BaseModel):
    city: str
    umbrella: bool


# -- the Responses API -------------------------------------------------------------------------------------------


def function_call_item(name: str, arguments: dict[str, Any], call_id: str = "call_1") -> dict[str, Any]:
    return {"type": "function_call", "id": f"fc_{call_id}", "call_id": call_id, "name": name,
            "arguments": json.dumps(arguments), "status": "completed"}


def responses_tool_call(name: str, arguments: dict[str, Any], call_id: str = "call_1") -> dict[str, Any]:
    reply = response_object()
    reply["id"] = f"resp_{call_id}"
    reply["output"] = [function_call_item(name, arguments, call_id)]
    return reply


def responses_answer(text: str = ANSWER) -> dict[str, Any]:
    reply = response_object(text)
    reply["id"] = "resp_answer"
    return reply


def responses_events(reply: dict[str, Any]) -> list[dict[str, Any]]:
    """reply as the API streams it, done events included: text in two deltas, then output_text.done."""
    events: list[dict[str, Any]] = []

    def emit(kind: str, **fields: Any) -> None:
        events.append({"type": kind, "sequence_number": len(events), **fields})

    emit("response.created", response={**reply, "status": "in_progress", "output": []})
    for index, item in enumerate(reply["output"]):
        if item["type"] == "function_call":
            emit("response.output_item.added", output_index=index, item={**item, "arguments": ""})
            emit("response.function_call_arguments.delta", item_id=item["id"], output_index=index,
                 delta=item["arguments"])
            emit("response.function_call_arguments.done", item_id=item["id"], output_index=index,
                 arguments=item["arguments"])
        else:
            text = item["content"][0]["text"]
            emit("response.output_item.added", output_index=index, item={**item, "content": []})
            emit("response.content_part.added", item_id=item["id"], output_index=index, content_index=0,
                 part={"type": "output_text", "text": "", "annotations": []})
            half = len(text) // 2
            for delta in (text[:half], text[half:]):
                emit("response.output_text.delta", item_id=item["id"], output_index=index, content_index=0,
                     delta=delta, logprobs=[])
            emit("response.output_text.done", item_id=item["id"], output_index=index, content_index=0, text=text,
                 logprobs=[])
            emit("response.content_part.done", item_id=item["id"], output_index=index, content_index=0,
                 part={"type": "output_text", "text": text, "annotations": []})
        emit("response.output_item.done", output_index=index, item=item)
    emit("response.completed", response=reply)
    return events


def responses_mock(streaming: bool, replies: list[dict[str, Any]]) -> MockLlm:
    mock = MockLlm("openai")
    for reply in replies:
        if streaming:
            mock.sse(responses_events(reply))
        else:
            mock.json(reply)
    return mock


def azure_client(mock: MockLlm) -> Any:
    openai = pytest.importorskip("openai")
    http_client = mock.http.AsyncClient(transport=mock.http.MockTransport(mock.handler))
    return openai.AsyncAzureOpenAI(api_key="az-test", azure_endpoint="http://azure.test",
                                   api_version="2025-04-01-preview", http_client=http_client, max_retries=0)


def responses_client(r8: Any, mock: MockLlm, azure: bool = False) -> OpenAIChatClient:
    client = azure_client(mock) if azure else mock.client(is_async=True)
    return OpenAIChatClient(model="gpt-4.1", async_client=wrap_openai(client, reincarn8=r8))


async def run_agent(agent: Agent, streaming: bool, **options: Any) -> tuple[str, list[str]]:
    """The final text, and the text of each update when streamed (for display, not for joining: Agent Framework's
    updates carry text to append and text that replaces, so the final response is the way to the whole answer)."""
    question = "Do I need an umbrella in Oslo?"
    if not streaming:
        response = await agent.run(question, **options)
        return response.text, []
    stream = agent.run(question, stream=True, **options)
    updates = [update.text async for update in stream]
    final = await stream.get_final_response()
    return final.text, updates


def ask(r8: Any, agent: Agent, streaming: bool, **options: Any) -> Any:
    @r8.trace("ask")
    async def run() -> tuple[str, list[str]]:
        return await run_agent(agent, streaming, **options)

    return lambda: asyncio.run(run())


def tool_spans(cassette: dict[str, Any]) -> list[dict[str, Any]]:
    return [span for span in cassette["spans"] if span["kind"] == "tool"]


def record_and_replay(r8: Any, build: Any, live: MockLlm, streaming: bool, **options: Any) -> tuple[Any, Any]:
    """Records build(live), then replays build(offline) and checks it made no request and ran no tool."""
    recorded = r8.record(ask(r8, build(live), streaming, **options))
    assert recorded.outcome.ok, recorded.outcome.error
    ran = list(RAN)
    RAN.clear()
    offline = MockLlm(live.provider)
    replay = r8.replay(ask(r8, build(offline), streaming, **options), cassette=recorded.cassette)
    assert offline.requests == [] and RAN == [], (offline.requests, RAN)
    assert replay.divergences == [], replay.divergences
    RAN[:] = ran
    return recorded, replay


@pytest.mark.parametrize("streaming", [False, True], ids=["run", "streamed"])
def test_an_agent_on_the_responses_api_records_and_replays_with_no_request(streaming: bool) -> None:
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([get_weather], reincarn8=r8)
    live = responses_mock(streaming, [responses_tool_call("get_weather", {"city": "Oslo"}), responses_answer()])

    def build(mock: MockLlm) -> Agent:
        return Agent(responses_client(r8, mock), "Use the tool.", tools=tools)

    recorded, replay = record_and_replay(r8, build, live, streaming)
    text, updates = recorded.outcome.value
    assert text == ANSWER and RAN == ["Oslo"] and len(live.requests) == 2
    assert [(span["name"], span["input"]) for span in tool_spans(recorded.cassette)] == [
        ("get_weather", {"city": "Oslo"})
    ]
    # The final response is the same. A served stream arrives in fewer, larger pieces (docs/REPLAY.md), so the
    # updates can differ in number; their text, appended and replaced as Agent Framework does, ends the same.
    assert replay.outcome.value[0] == text
    if streaming:
        assert updates and replay.outcome.value[1]
    assert replay.calls["cached"] == 3


@pytest.mark.parametrize("streaming", [False, True], ids=["run", "streamed"])
def test_an_agent_on_chat_completions_records_and_replays_with_no_request(streaming: bool) -> None:
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([get_weather], reincarn8=r8)

    def chat_tool_call() -> dict[str, Any]:
        reply = chat_completion(content=None)
        reply["choices"][0]["message"]["tool_calls"] = [
            {"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": '{"city": "Oslo"}'}}
        ]
        reply["choices"][0]["finish_reason"] = "tool_calls"
        return reply

    def chunks(reply: dict[str, Any]) -> list[dict[str, Any]]:
        message = reply["choices"][0]["message"]
        base = {"id": "chatcmpl-s", "object": "chat.completion.chunk", "created": 1767225600, "model": "gpt-4.1"}
        delta: dict[str, Any] = {"role": "assistant"}
        if message.get("tool_calls"):
            delta["tool_calls"] = [{"index": 0, **message["tool_calls"][0]}]
        else:
            delta["content"] = message["content"]
        finish = reply["choices"][0]["finish_reason"]
        return [
            {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": None, "logprobs": None}]},
            {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish, "logprobs": None}]},
        ]

    live = MockLlm("openai")
    for reply in (chat_tool_call(), chat_completion(ANSWER)):
        if streaming:
            live.sse(chunks(reply))
        else:
            live.json(reply)

    def build(mock: MockLlm) -> Agent:
        client = OpenAIChatCompletionClient(model="gpt-4.1",
                                            async_client=wrap_openai(mock.client(is_async=True), reincarn8=r8))
        return Agent(client, "Use the tool.", tools=tools)

    recorded, replay = record_and_replay(r8, build, live, streaming)
    assert recorded.outcome.value[0] == ANSWER and RAN == ["Oslo"]
    assert replay.outcome.value[0] == ANSWER and replay.calls["cached"] == 3


def test_an_agent_on_azure_openai_records_and_replays_with_no_request() -> None:
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([get_weather], reincarn8=r8)
    live = responses_mock(False, [responses_tool_call("get_weather", {"city": "Oslo"}), responses_answer()])

    def build(mock: MockLlm) -> Agent:
        return Agent(responses_client(r8, mock, azure=True), "Use the tool.", tools=tools)

    recorded, replay = record_and_replay(r8, build, live, False)
    assert "azure.test" in live.requests[0]["url"]
    assert recorded.outcome.value[0] == ANSWER and replay.outcome.value[0] == ANSWER


def test_a_context_tool_records_the_model_s_arguments_only() -> None:
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([remember_city], reincarn8=r8)
    live = responses_mock(False, [responses_tool_call("remember_city", {"city": "Oslo"}), responses_answer("Noted.")])

    def build(mock: MockLlm) -> Agent:
        return Agent(responses_client(r8, mock), "Use the tool.", tools=tools)

    recorded, replay = record_and_replay(r8, build, live, False)
    assert RAN == ["remember Oslo"]
    assert [(span["name"], span["input"]) for span in tool_spans(recorded.cassette)] == [
        ("remember_city", {"city": "Oslo"})
    ]
    assert replay.outcome.value[0] == "Noted."


def test_a_rerun_context_tool_runs_in_a_full_replay_with_no_request() -> None:
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([remember_city, get_weather], reincarn8=r8, rerun=["remember_city"])
    live = responses_mock(False, [responses_tool_call("remember_city", {"city": "Oslo"}, "call_r"),
                                  responses_tool_call("get_weather", {"city": "Oslo"}, "call_w"), responses_answer()])

    def build(mock: MockLlm) -> Agent:
        return Agent(responses_client(r8, mock), "Use the tools.", tools=tools)

    recorded = r8.record(ask(r8, build(live), False))
    assert recorded.outcome.ok, recorded.outcome.error
    assert RAN == ["remember Oslo", "Oslo"]
    assert [(span["name"], span["input"]) for span in tool_spans(recorded.cassette)] == [
        ("remember_city", {"city": "Oslo"}), ("get_weather", {"city": "Oslo"})
    ]

    RAN.clear()
    offline = MockLlm("openai")
    replay = r8.replay(ask(r8, build(offline), False), cassette=recorded.cassette)
    # remember_city ran again; the model calls and get_weather were served.
    assert offline.requests == [] and RAN == ["remember Oslo"]
    assert replay.divergences == [] and replay.outcome.value[0] == recorded.outcome.value[0]
    assert replay.calls["cached"] == 4


@pytest.mark.parametrize("detailed", [False, True], ids=["plain errors", "detailed errors"])
def test_a_tool_error_is_served_so_the_model_sees_the_same_result(detailed: bool) -> None:
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([broken_weather], reincarn8=r8)
    live = responses_mock(False, [responses_tool_call("broken_weather", {"city": "Oslo"}),
                                  responses_answer("I could not get the weather.")])

    def build(mock: MockLlm) -> Agent:
        client = responses_client(r8, mock)
        client.function_invocation_configuration["include_detailed_errors"] = detailed
        return Agent(client, "Use the tool.", tools=tools)

    recorded, replay = record_and_replay(r8, build, live, False)
    [span] = tool_spans(recorded.cassette)
    assert span["status"] == "error"
    shown = json.dumps(live.requests[1]["body"])
    assert "Error: Function failed." in shown
    assert ("no station near Oslo" in shown) is detailed
    # The second model call is served by its input, so the replay showed the model the same tool result.
    assert replay.outcome.value[0] == "I could not get the weather."


@pytest.mark.parametrize("streaming", [False, True], ids=["run", "streamed"])
def test_structured_output_records_and_replays(streaming: bool) -> None:
    """response_format: with_raw_response.parse when not streamed, responses.stream when streamed."""
    r8, _ = make_trace()
    answer = json.dumps({"city": "Oslo", "umbrella": True})
    live = responses_mock(streaming, [responses_answer(answer)])

    def build(mock: MockLlm) -> Agent:
        return Agent(responses_client(r8, mock), "Answer as JSON.")

    recorded, replay = record_and_replay(r8, build, live, streaming, options={"response_format": Forecast})
    assert json.loads(recorded.outcome.value[0]) == {"city": "Oslo", "umbrella": True}
    assert replay.outcome.value[0] == recorded.outcome.value[0]


def test_a_handoff_runs_in_a_replay_and_is_not_traced() -> None:
    orchestrations = pytest.importorskip("agent_framework_orchestrations")
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([get_weather], reincarn8=r8)
    # With require_per_service_call_history_persistence, Agent Framework settles the handoff's short-circuited tool
    # result with the service: a non-streamed request with tool_choice="none", whose reply must be plain text with an
    # ID (its conversation_id). Then the forecaster runs.
    settlement = response_object("Handing you to the forecaster.")
    settlement["id"] = "resp_settlement"
    live = responses_mock(False, [
        responses_tool_call("handoff_to_forecaster", {}, "call_h"),
        settlement,
        responses_tool_call("get_weather", {"city": "Oslo"}, "call_w"),
        responses_answer(),
    ])

    def build(mock: MockLlm) -> Any:
        client = responses_client(r8, mock)
        # Agent Framework requires this of every handoff participant (HandoffBuilder raises otherwise).
        triage = Agent(client, "Route weather questions.", name="triage",
                       require_per_service_call_history_persistence=True)
        forecaster = Agent(client, "Answer weather questions.", name="forecaster", tools=tools,
                           require_per_service_call_history_persistence=True)
        return (
            orchestrations.HandoffBuilder(participants=[triage, forecaster])
            .with_start_agent(triage)
            .add_handoff(triage, [forecaster])
            .with_termination_condition(lambda conversation: any(ANSWER in (m.text or "") for m in conversation))
            .build()
        )

    def ask_workflow(mock: MockLlm) -> Any:
        @r8.trace("ask")
        async def run() -> int:
            await build(mock).run("Do I need an umbrella in Oslo?")
            return len(mock.requests)

        return lambda: asyncio.run(run())

    recorded = r8.record(ask_workflow(live))
    assert recorded.outcome.ok, recorded.outcome.error
    assert RAN == ["Oslo"] and len(live.requests) == 4
    assert live.requests[1]["body"].get("tool_choice") == "none"
    assert [span["name"] for span in tool_spans(recorded.cassette)] == ["get_weather"]
    llm_spans = [span for span in recorded.cassette["spans"] if span["kind"] == "llm"]
    assert len(llm_spans) == 4
    # The settlement is an llm span like any other, its tool_choice in the recorded input.
    assert sum('"tool_choice": "none"' in json.dumps(span["input"]) for span in llm_spans) == 1

    offline = MockLlm("openai")
    RAN.clear()
    replay = r8.replay(ask_workflow(offline), cassette=recorded.cassette)
    assert offline.requests == [] and RAN == [] and replay.divergences == []
    assert replay.calls["cached"] == 5  # the four model calls, the settlement among them, and the tool


def test_agent_framework_s_own_telemetry_leaves_the_run_and_its_spans_as_they_are(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With agent_framework.observability on (its default) and an OpenTelemetry tracer provider: the run records the
    same spans, and Agent Framework's own spans (invoke_agent, chat, execute_tool) are made beside them. Agent
    Framework asks opentelemetry.trace.get_tracer for a tracer when it starts a span, so the test points that at a
    provider of its own, and sets nothing global."""
    sdk_trace = pytest.importorskip("opentelemetry.sdk.trace")
    export = pytest.importorskip("opentelemetry.sdk.trace.export.in_memory_span_exporter")
    from agent_framework.observability import OBSERVABILITY_SETTINGS
    from opentelemetry import trace
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor

    exporter = export.InMemorySpanExporter()
    provider = sdk_trace.TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))

    def get_tracer(instrumenting_module_name: str, instrumenting_library_version: str | None = None,
                   tracer_provider: Any = None, schema_url: str | None = None, attributes: Any = None) -> Any:
        return provider.get_tracer(instrumenting_module_name, instrumenting_library_version, schema_url, attributes)

    monkeypatch.setattr(trace, "get_tracer", get_tracer)
    monkeypatch.setattr(OBSERVABILITY_SETTINGS, "enable_instrumentation", True)

    r8, _ = make_trace()
    tools = trace_agent_framework_tools([get_weather], reincarn8=r8)
    live = responses_mock(False, [responses_tool_call("get_weather", {"city": "Oslo"}), responses_answer()])

    def build(mock: MockLlm) -> Agent:
        return Agent(responses_client(r8, mock), "Use the tool.", tools=tools)

    recorded, replay = record_and_replay(r8, build, live, False)
    assert [span["kind"] for span in recorded.cassette["spans"]] == ["agent", "llm", "tool", "llm"]
    assert replay.outcome.value[0] == ANSWER and replay.calls["cached"] == 3
    names = [span.name for span in exporter.get_finished_spans()]
    assert any(name.startswith("invoke_agent") for name in names), names
    assert any(name.startswith("execute_tool") for name in names), names


def test_the_private_attributes_the_helper_touches_are_still_there() -> None:
    """A version pin: FunctionTool's func, _context_parameter_name and _instance."""
    r8, _ = make_trace()
    context_tool = tool(remember_city)
    assert isinstance(context_tool, FunctionTool) and context_tool._context_parameter_name == "ctx"
    assert context_tool._instance is None and context_tool.func is remember_city
    assert trace_agent_framework_tools([context_tool], reincarn8=r8) == [context_tool]
    assert getattr(context_tool.func, "__reincarn8_tool__", False)
    # Agent Framework builds the same schema from a traced function, and finds the same context parameter.
    for fn in (get_weather, remember_city):
        [traced] = trace_agent_framework_tools([fn], reincarn8=r8)
        assert tool(traced).parameters() == tool(fn).parameters()
        assert tool(traced)._context_parameter_name == tool(fn)._context_parameter_name


# -- Claude through agent_framework_anthropic (beta) ---------------------------------------------------------------
# agent-framework-anthropic 1.0.0b261215 requires anthropic>=1.11,<3, so there is no older anthropic to gate on.


@pytest.mark.parametrize("streaming", [False, True], ids=["run", "streamed"])
def test_an_agent_on_claude_records_and_replays_with_no_request(streaming: bool) -> None:
    anthropic_module = pytest.importorskip("agent_framework_anthropic")
    r8, _ = make_trace()
    tools = trace_agent_framework_tools([get_weather], reincarn8=r8)
    tool_use = {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "Oslo"}}

    def events(blocks: list[dict[str, Any]], stop_reason: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = [{"type": "message_start", "message": {
            "id": "msg_s", "type": "message", "role": "assistant", "model": "claude-sonnet-4-5", "content": [],
            "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 15, "output_tokens": 1}}}]
        for index, block in enumerate(blocks):
            if block["type"] == "text":
                out.append({"type": "content_block_start", "index": index,
                            "content_block": {"type": "text", "text": ""}})
                out.append({"type": "content_block_delta", "index": index,
                            "delta": {"type": "text_delta", "text": block["text"]}})
            else:
                out.append({"type": "content_block_start", "index": index, "content_block": {**block, "input": {}}})
                out.append({"type": "content_block_delta", "index": index,
                            "delta": {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}})
            out.append({"type": "content_block_stop", "index": index})
        out.append({"type": "message_delta", "delta": {"stop_reason": stop_reason, "stop_sequence": None},
                    "usage": {"output_tokens": 20}})
        out.append({"type": "message_stop"})
        return out

    live = MockLlm("anthropic")
    if streaming:
        live.sse(events([tool_use], "tool_use")).sse(events([{"type": "text", "text": ANSWER}], "end_turn"))
    else:
        live.json(anthropic_message(content=[tool_use], stop_reason="tool_use"))
        live.json(anthropic_message(content=[{"type": "text", "text": ANSWER}]))

    def build(mock: MockLlm) -> Agent:
        client = anthropic_module.AnthropicClient(
            model="claude-sonnet-4-5", anthropic_client=wrap_anthropic(mock.client(is_async=True), reincarn8=r8)
        )
        return Agent(client, "Use the tool.", tools=tools)

    recorded, replay = record_and_replay(r8, build, live, streaming)
    assert recorded.outcome.value[0] == ANSWER and RAN == ["Oslo"] and len(live.requests) == 2
    assert replay.outcome.value[0] == ANSWER and replay.calls["cached"] == 3
