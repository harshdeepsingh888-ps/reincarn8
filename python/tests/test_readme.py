"""Every Python code block in python/README.md runs, as written, in a test.

Each block is taken from the README and run with:
- Reincarn8 sending to a capture transport;
- openai.OpenAI and anthropic.Anthropic answering over mock HTTP transports (no network, no keys);
- any names the block assumes (an `r8`, an `agent`, a trace ID) set up first.

A block added to the README without a test here fails test_every_python_block_has_a_test.
"""

from __future__ import annotations

import ast
import asyncio
import importlib
import inspect
import json
import re
import socket
import sys
import types
from collections.abc import Callable
from pathlib import Path
from typing import Any

import anthropic
import openai
import pytest

import reincarn8
from helpers import FakeTransport, spans_by_name
from reincarn8 import Reincarn8
from reincarn8.testing import CassetteRunner, cassette_path_for

pytest_plugins = ["pytester"]

README = Path(__file__).resolve().parents[1] / "README.md"
#: The real classes: the fixture replaces the module attributes with the fakes below.
OPENAI = openai.OpenAI
ANTHROPIC = anthropic.Anthropic
ASYNC_OPENAI = openai.AsyncOpenAI


def http_library(sdk: str) -> Any:
    """The HTTP library an SDK is built on: httpx2 in current releases, httpx before."""
    base = importlib.import_module(f"{sdk}._base_client")
    return getattr(base, "httpx2", None) or base.httpx
ANSWER = "Yes: light rain in Oslo, take an umbrella."


def python_blocks() -> dict[str, list[str]]:
    """The README's python code blocks, by the heading of the section they are in: "Section", or "Section /
    Subsection" for a block under a ### heading."""
    blocks: dict[str, list[str]] = {}
    section = heading = ""
    lines = iter(README.read_text(encoding="utf-8").splitlines())
    for line in lines:
        if line.startswith("## "):
            section = heading = line[3:].strip()
        elif line.startswith("### "):
            heading = f"{section} / {line[4:].strip()}"
        elif line.strip() == "```python":
            body = []
            for inner in lines:
                if inner.strip() == "```":
                    break
                body.append(inner)
            blocks.setdefault(heading, []).append("\n".join(body) + "\n")
    return blocks


def run_block(code: str, namespace: dict[str, Any]) -> dict[str, Any]:
    """Runs a block as a module would; a block with a top-level await runs in an event loop."""
    compiled = compile(code, str(README), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    result = eval(compiled, namespace)  # the README's own code
    if asyncio.iscoroutine(result):
        asyncio.run(result)
    return namespace


# -- fakes ---------------------------------------------------------------------


def mock_client(sdk: str, handler: Callable[[Any], Any]) -> Any:
    http = http_library(sdk)
    return http.Client(transport=http.MockTransport(handler))


class FakeProviders:
    """openai.OpenAI and anthropic.Anthropic over mock transports; counts the requests."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, dict[str, Any]]] = []

    def _openai(self, request: Any) -> Any:
        body = json.loads(request.content)
        self.requests.append(("openai", body))
        return http_library("openai").Response(200, json={
            "id": f"chatcmpl-{len(self.requests)}",
            "object": "chat.completion",
            "created": 1767225600,
            "model": "gpt-4o-mini-2024-07-18",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": ANSWER},
                         "finish_reason": "stop", "logprobs": None}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 9, "total_tokens": 29},
        })

    def _anthropic(self, request: Any) -> Any:
        body = json.loads(request.content)
        self.requests.append(("anthropic", body))
        return http_library("anthropic").Response(200, json={
            "id": f"msg_{len(self.requests)}",
            "type": "message",
            "role": "assistant",
            "model": "claude-sonnet-4-5",
            "content": [{"type": "text", "text": ANSWER}],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 12, "output_tokens": 9},
        })

    def openai(self, *_args: Any, **_kwargs: Any) -> Any:
        return OPENAI(
            api_key="sk-fake", base_url="http://fake-openai.invalid/v1", max_retries=0,
            http_client=mock_client("openai", self._openai),
        )

    def anthropic(self, *_args: Any, **_kwargs: Any) -> Any:
        return ANTHROPIC(
            api_key="sk-ant-fake", base_url="http://fake-anthropic.invalid", max_retries=0,
            http_client=mock_client("anthropic", self._anthropic),
        )


class Env:
    def __init__(self) -> None:
        self.transport = FakeTransport()
        self.providers = FakeProviders()
        #: Cassettes the fake server returns, by trace ID.
        self.cassettes: dict[str, dict[str, Any]] = {}

    def fetch(self, url: str, _headers: dict[str, str]) -> tuple[int, str]:
        found = re.search(r"/v1/traces/([0-9a-f]{32})/cassette$", url)
        cassette = self.cassettes.get(found.group(1)) if found else None
        return (200, json.dumps(cassette)) if cassette else (404, '{"error":"not found"}')

    def reincarn8(self, **options: Any) -> Reincarn8:
        """Reincarn8, sending to the capture transport whatever the block passes."""
        defaults: dict[str, Any] = {
            "api_key": "at_test",
            "base_url": "http://reincarn8.test",
            "transport": self.transport,
            "flush_interval": 3600,
            "logger": lambda _problem: None,
            "_deps": {"sleep": lambda _s: None, "cassette_fetch": self.fetch},
        }
        return Reincarn8(**{**defaults, **options})


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch) -> Env:
    env = Env()
    monkeypatch.setattr(reincarn8, "Reincarn8", env.reincarn8)
    monkeypatch.setattr(openai, "OpenAI", env.providers.openai)
    monkeypatch.setattr(anthropic, "Anthropic", env.providers.anthropic)
    return env


def weather_agent(r8: Reincarn8, providers: FakeProviders, fail: bool = False) -> Callable[[str], str]:
    """The agent the later blocks assume: a tool, then a model call. With fail, its own code raises after them."""
    from reincarn8 import wrap_openai

    client = wrap_openai(providers.openai(), reincarn8=r8)

    @r8.span(kind="tool")
    def get_weather(city: str) -> dict[str, Any]:
        return {"city": city, "temperature_c": 14}

    @r8.trace("weather-agent")
    def agent(question: str) -> str:
        weather = get_weather("Oslo")
        reply = client.chat.completions.create(
            model="gpt-4o-mini", messages=[{"role": "user", "content": f"{question} {weather}"}]
        )
        if fail:
            raise ValueError("could not read the reply")
        return reply.choices[0].message.content

    return agent


# -- the blocks ------------------------------------------------------------------


def check_quick_start(code: str, env: Env) -> None:
    namespace = run_block(code, {})
    names = spans_by_name(env.transport)
    assert set(names) == {"weather-agent", "get_weather", "chat gpt-4o-mini"}
    assert names["get_weather"]["kind"] == "tool"
    assert names["get_weather"]["output"] == {"city": "Oslo", "temperature_c": 14}
    assert names["chat gpt-4o-mini"]["parentSpanId"] == names["weather-agent"]["spanId"]
    assert names["weather-agent"]["output"] == ANSWER
    assert namespace["agent"]("again") == ANSWER


def check_spans(code: str, env: Env) -> None:
    r8 = env.reincarn8()
    fetched = []
    namespace = run_block(code, {
        "r8": r8, "q": "Is it raining?", "results": ["doc 1"],
        "requests_get": lambda url: fetched.append(url) or "page",
    })
    asyncio.run(namespace["run"]("Is it raining?"))
    namespace["send_email"]("a@example.com", "hi")
    assert namespace["fetch"]("https://example.com") == "page"
    assert r8.flush(5)
    names = spans_by_name(env.transport)
    assert names["answer"]["input"] == {"question": "Is it raining?"}
    assert names["answer"]["model"] == "gpt-4o-mini" and names["answer"]["provider"] == "openai"
    assert (names["answer"]["inputTokens"], names["answer"]["outputTokens"]) == (120, 40)
    assert names["answer"]["attributes"]["user.tier"] == "pro"
    assert names["search"]["kind"] == "retrieval" and names["search"]["output"] == ["doc 1"]
    assert names["search"]["parentSpanId"] == names["answer"]["spanId"]
    assert names["run"]["kind"] == "agent" and names["run"]["input"] == ["Is it raining?"]
    assert names["send_email"]["kind"] == "tool" and names["send_email"]["input"] == ["a@example.com", "hi"]
    assert names["fetch"]["kind"] == "tool" and fetched == ["https://example.com"]


def recorded_with_the_blocks_mask(code: str, env: Env, value: Any) -> Any:
    """What the block's r8 records of a call's argument."""
    r8 = run_block(code, {})["r8"]
    r8.span(name="send", kind="tool")(lambda _value: None)(value)
    assert r8.flush(5)
    return spans_by_name(env.transport)["send"]["input"][0]


def check_good_and_bad_runs(code: str, env: Env) -> None:
    r8 = env.reincarn8()
    namespace = {"r8": r8, "ticket": {"amount": 40}, "refund_agent": lambda _ticket: {"amount": 20}}
    run_block(code, namespace)
    spans, score = env.transport.requests
    (span,) = json.loads(spans["text"])["spans"]
    assert span["output"] == {"amount": 20}
    assert score["url"] == f"http://reincarn8.test/v1/traces/{span['traceId']}/scores"
    assert json.loads(score["text"]) == {"name": "right-amount", "good": False, "note": "Refunded 20 of 40"}
    # docs/SCORES.md shows the same one.
    assert f"```python\n{code.strip()}\n```" in (README.parents[1] / "docs" / "SCORES.md").read_text(encoding="utf-8")


def check_hiding_secrets(code: str, env: Env) -> None:
    sent = {"to": "ana@example.com", "api_key": "k-123"}
    recorded = {"to": "ana@example.com", "api_key": "[masked]"}
    assert f"# {json.dumps(sent)} is recorded as {json.dumps(recorded)}" in code
    assert recorded_with_the_blocks_mask(code, env, sent) == recorded


def check_your_own_mask(code: str, env: Env) -> None:
    sent = {"diagnosis": "flu", "password": "hunter2", "age": 41}
    recorded = {"diagnosis": "[masked]", "password": "[masked]", "age": 41}
    assert recorded_with_the_blocks_mask(code, env, sent) == recorded


def check_llm_wrappers(code: str, env: Env) -> None:
    namespace = run_block(code, {})  # the block makes its own r8, the fixture's Reincarn8
    r8 = namespace["r8"]
    with r8.trace("calls"):
        chat = namespace["openai_client"].chat.completions.create(
            model="gpt-4o-mini", messages=[{"role": "user", "content": "Umbrella?"}]
        )
        message = namespace["anthropic_client"].messages.create(
            model="claude-sonnet-4-5", max_tokens=64, messages=[{"role": "user", "content": "Umbrella?"}]
        )
    assert chat.choices[0].message.content == ANSWER
    assert message.content[0].text == ANSWER
    assert r8.flush(5)
    llm = [span for span in env.transport.spans if span["kind"] == "llm"]
    assert [span["provider"] for span in llm] == ["openai", "anthropic"]
    assert [span["model"] for span in llm] == ["gpt-4o-mini-2024-07-18", "claude-sonnet-4-5"]


def check_gemini(code: str, env: Env) -> None:
    """google.genai.Client is swapped, while the block runs, for one whose requests reach a fake transport."""
    if sys.version_info < (3, 11):
        pytest.skip("google-genai's dev extra installs on Python 3.11 and later only")
    genai = pytest.importorskip("google.genai", reason="google-genai is not installed: pip install -e 'python[dev]'")
    import httpx

    reply = {"candidates": [{"content": {"role": "model", "parts": [{"text": "Paris."}]}, "finishReason": "STOP"}],
             "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2, "totalTokenCount": 7},
             "modelVersion": "gemini-2.5-flash", "responseId": "resp-readme"}
    real = genai.Client

    def client(**options: Any) -> Any:
        transport = httpx.MockTransport(lambda _request: httpx.Response(200, json=reply))
        return real(api_key="test-key", http_options={"client_args": {"transport": transport}}, **options)

    r8 = env.reincarn8()
    genai.Client = client
    try:
        namespace = run_block(code, {"r8": r8})
    finally:
        genai.Client = real
    assert namespace["response"].text == "Paris."
    assert r8.flush(5)
    [llm] = [span for span in env.transport.spans if span["kind"] == "llm"]
    assert (llm["name"], llm["provider"], llm["model"]) == ("generate_content gemini-2.5-flash", "gcp.gemini",
                                                            "gemini-2.5-flash")


def check_replay(code: str, env: Env) -> None:
    r8 = env.reincarn8()
    agent = weather_agent(r8, env.providers)
    recorded = r8.record(lambda: agent("Umbrella?"))
    env.cassettes[recorded.trace_id] = recorded.cassette
    llm_span = next(span for span in recorded.cassette["spans"] if span["kind"] == "llm")
    before = len(env.providers.requests)

    async def async_agent() -> str:
        return agent("Umbrella?")

    namespace = run_block(code, {
        "r8": r8, "agent": lambda: agent("Umbrella?"), "async_agent": async_agent,
        "trace_id": recorded.trace_id, "span_id": llm_span["spanId"],
        "cassette_dict": json.loads(json.dumps(recorded.cassette)),
    })
    result = namespace["result"]
    assert result.outcome.unwrap() == ANSWER and result.divergences == []
    # The last line replayed the cassette in full: nothing reached the model.
    assert result.calls == {"cached": 2, "live": 1, "blocked": 0}
    # Of the three replays, only the one from the model call called the model.
    assert len(env.providers.requests) == before + 1


def check_find_break(code: str, env: Env) -> None:
    r8 = env.reincarn8()
    broken = weather_agent(r8, env.providers, fail=True)
    recorded = r8.record(lambda: broken("Umbrella?"))
    assert not recorded.outcome.ok
    env.cassettes[recorded.trace_id] = recorded.cassette
    fixed = weather_agent(r8, env.providers)
    printed: list[str] = []
    namespace = run_block(code, {
        "r8": r8, "fixed_agent": lambda: fixed("Umbrella?"), "trace_id": recorded.trace_id,
        "print": lambda *args: printed.append(" ".join(map(str, args))),
    })
    result = namespace["result"]
    assert result.stopped_by == "found" and result.found is not None
    assert type(result.found).__name__ == "FindBreakFound" and result.found.replay_trace_id
    assert printed[0].startswith(f"It broke at {result.found.name}; the fixed run is trace ")
    assert all(type(attempt).__name__ == "FindBreakAttempt" for attempt in result.attempts)


def check_record_and_cassette_tests(
    code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    r8 = env.reincarn8()
    agent = weather_agent(r8, env.providers)
    namespace = run_block(code, {"r8": r8, "agent": agent})
    monkeypatch.chdir(tmp_path)
    runner = CassetteRunner(cassette_path_for(tmp_path / "tests" / "test_x.py", "test_with_fixture"), "fixture")

    # The first run records the cassettes, the second replays them without the model.
    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    namespace["test_weather_agent"]()
    namespace["test_with_fixture"](runner)
    assert (tmp_path / "tests" / "cassettes" / "weather.json").is_file()
    assert (tmp_path / "tests" / "cassettes" / "test_x" / "test_with_fixture.json").is_file()
    requests = len(env.providers.requests)
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    namespace["test_weather_agent"]()
    namespace["test_with_fixture"](runner)
    assert len(env.providers.requests) == requests


def check_openai_agents_sdk(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    agents = pytest.importorskip("agents")
    from agents.models import _openai_shared

    from llm_helpers import response_object

    replies = [
        {**response_object(), "id": "resp_1", "output": [
            {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "get_weather",
             "arguments": '{"city":"Oslo"}', "status": "completed"}]},
        {**response_object(ANSWER), "id": "resp_2"},
    ]
    requests: list[dict[str, Any]] = []

    def handler(request: Any) -> Any:
        requests.append(json.loads(request.content))
        return http_library("openai").Response(200, json=replies[len(requests) - 1])

    def async_openai(*_args: Any, **_kwargs: Any) -> Any:
        http = http_library("openai")
        return ASYNC_OPENAI(
            api_key="sk-fake", base_url="http://fake-openai.invalid/v1", max_retries=0,
            http_client=http.AsyncClient(transport=http.MockTransport(handler)),
        )

    monkeypatch.setattr(openai, "AsyncOpenAI", async_openai)
    monkeypatch.setattr(_openai_shared, "_default_openai_client", None)
    agents.set_tracing_disabled(True)  # the Agents SDK's own tracing would send to OpenAI
    try:
        r8 = env.reincarn8()
        namespace = run_block(code, {"r8": r8})
    finally:
        agents.set_tracing_disabled(False)
    assert namespace["answer"] == ANSWER
    assert r8.flush(5)
    spans = sorted(env.transport.spans, key=lambda span: (span["startTime"], span.get("sequence") or 0))
    assert [(span["kind"], span["name"]) for span in spans] == [
        ("agent", "ask"), ("llm", "chat gpt-4.1"), ("tool", "get_weather"), ("llm", "chat gpt-4.1"),
    ]
    assert spans[2]["output"] == "14°C, light rain"
    assert len(requests) == 2


def check_claude_agent_sdk(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """claude_agent_sdk is not installed here: a stand-in module whose query() streams the fixture run."""
    from claude_agent_fixtures import weather_run

    sent = [message for _, message in weather_run()]
    calls: list[dict[str, Any]] = []

    class ClaudeAgentOptions:
        def __init__(self, **options: Any) -> None:
            self.options = options

    async def query(*, prompt: str, options: ClaudeAgentOptions) -> Any:
        calls.append({"prompt": prompt, **options.options})
        for message in sent:
            yield message

    fake = types.ModuleType("claude_agent_sdk")
    fake.ClaudeAgentOptions = ClaudeAgentOptions  # type: ignore[attr-defined]
    fake.query = query  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", fake)
    printed: list[Any] = []
    r8 = env.reincarn8()
    run_block(code, {"r8": r8, "print": printed.append})
    assert calls == [{"prompt": "Why is the build failing?", "allowed_tools": ["Read", "Grep", "Bash"]}]
    assert len(printed) == len(sent) and all(got is message for got, message in zip(printed, sent, strict=True))
    assert r8.flush(5)
    spans = sorted(env.transport.spans, key=lambda span: span["sequence"])
    assert [(span["kind"], span["name"]) for span in spans] == [
        ("agent", "ci-doctor"), ("llm", "chat claude-sonnet-4-5"), ("tool", "get_weather"),
        ("llm", "chat claude-sonnet-4-5"),
    ]
    root = spans[0]
    assert root["input"] == "Why is the build failing?"
    assert root["attributes"]["claude_agent.total_cost_usd"] == 0.0123
    assert all(span.get("parentSpanId") == root["spanId"] for span in spans[1:])


def check_langchain(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """LangChain and LangGraph are not installed here: stand-in modules as small as the block needs. The chat
    models call the wrapped clients they were given (a tool call first, then the answer), the tool is a
    StructuredTool-shaped object, and the graph runs model -> tools -> model."""
    built: dict[str, Any] = {}

    class AIMessage:
        def __init__(self, content: str, tool_calls: list[dict[str, Any]]) -> None:
            self.content = content
            self.tool_calls = tool_calls

    class ToolMessage:
        def __init__(self, content: str, tool_call_id: str) -> None:
            self.content = content
            self.tool_call_id = tool_call_id
            self.tool_calls: list[dict[str, Any]] = []

    class ChatModel:
        def __init__(self, **fields: Any) -> None:
            self.fields = fields
            built[type(self).__name__] = self

        def bind_tools(self, tools: list[Any]) -> ChatModel:
            self.tools = tools
            return self

    class ChatOpenAI(ChatModel):
        def invoke(self, messages: list[Any]) -> AIMessage:
            user = [{"role": "user", "content": "x"}]
            response = self.fields["client"].create(model=self.fields["model"], messages=user)
            if isinstance(messages[-1], ToolMessage):
                return AIMessage(response.choices[0].message.content, [])
            return AIMessage("", [{"name": "get_weather", "args": {"city": "Oslo"}, "id": "call_1"}])

    class ChatAnthropic(ChatModel):
        pass

    class StructuredTool:
        def __init__(self, func: Callable[..., Any]) -> None:
            self.func, self.coroutine, self.name = func, None, func.__name__
            self.tool_call_schema = {"properties": dict.fromkeys(inspect.signature(func).parameters)}

        def model_copy(self, update: dict[str, Any]) -> StructuredTool:
            copy = StructuredTool(self.func)
            copy.__dict__.update(update)
            return copy

    class ToolNode:
        def __init__(self, tools: list[Any], handle_tool_errors: bool = False) -> None:
            self.tools = {tool.name: tool for tool in tools}
            built["handle_tool_errors"] = handle_tool_errors

        def __call__(self, state: dict[str, Any]) -> dict[str, Any]:
            calls = state["messages"][-1].tool_calls
            return {"messages": [ToolMessage(self.tools[c["name"]].func(**c["args"]), c["id"]) for c in calls]}

    END = "__end__"

    def tools_condition(state: dict[str, Any]) -> str:
        return "tools" if state["messages"][-1].tool_calls else END

    class StateGraph:
        def __init__(self, _schema: Any) -> None:
            self.nodes: dict[str, Any] = {}
            self.edges: dict[str, Any] = {}

        def add_node(self, name: str, node: Any) -> None:
            self.nodes[name] = node

        def add_edge(self, start: str, end: str) -> None:
            self.edges[start] = lambda _state: end

        def add_conditional_edges(self, start: str, route: Callable[[dict[str, Any]], str]) -> None:
            self.edges[start] = route

        def compile(self, checkpointer: Any) -> Any:
            graph = self

            class Compiled:
                def invoke(self, given: dict[str, Any], config: dict[str, Any]) -> dict[str, Any]:
                    assert config == {"configurable": {"thread_id": "t1"}}
                    state = {"messages": list(given["messages"])}
                    node = graph.edges["__start__"](state)
                    while node != END:
                        state["messages"] += graph.nodes[node](state)["messages"]
                        node = graph.edges[node](state)
                    return state

            return Compiled()

    def module(name: str, **attributes: Any) -> None:
        fake = types.ModuleType(name)
        fake.__dict__.update(attributes)
        monkeypatch.setitem(sys.modules, name, fake)

    module("langchain_anthropic", ChatAnthropic=ChatAnthropic)
    module("langchain_openai", ChatOpenAI=ChatOpenAI)
    module("langchain_core.tools", tool=StructuredTool)
    module("langgraph.checkpoint.memory", InMemorySaver=lambda: object())
    module("langgraph.graph", START="__start__", MessagesState=dict, StateGraph=StateGraph)
    module("langgraph.prebuilt", ToolNode=ToolNode, tools_condition=tools_condition)

    def async_client(cls: Any, base_url: str) -> Callable[..., Any]:
        def make(*_args: Any, **_kwargs: Any) -> Any:
            return cls(api_key="sk-fake", base_url=base_url, max_retries=0)

        return make

    monkeypatch.setattr(openai, "AsyncOpenAI", async_client(ASYNC_OPENAI, "http://fake-openai.invalid/v1"))
    monkeypatch.setattr(anthropic, "AsyncAnthropic", async_client(anthropic.AsyncAnthropic, "http://fake.invalid"))
    r8 = env.reincarn8()
    namespace = run_block(code, {"r8": r8})
    assert namespace["answer"] == ANSWER
    assert built["handle_tool_errors"] is True
    # Both models were given wrapped clients.
    claude, gpt = built["ChatAnthropic"].fields, built["ChatOpenAI"].fields
    for client in (claude["client"], claude["async_client"]):
        assert getattr(client.messages.create, "__reincarn8_wrapped__", False)
    assert gpt["client"] is gpt["root_client"].chat.completions
    assert gpt["async_client"] is gpt["root_async_client"].chat.completions
    assert getattr(gpt["root_client"].responses.create, "__reincarn8_wrapped__", False)
    assert r8.flush(5)
    spans = sorted(env.transport.spans, key=lambda span: span["sequence"])
    assert [(span["kind"], span["name"]) for span in spans] == [
        ("agent", "ask"), ("llm", "chat gpt-4.1"), ("tool", "get_weather"), ("llm", "chat gpt-4.1"),
    ]
    assert spans[2]["input"] == {"city": "Oslo"} and spans[2]["output"] == "14°C, light rain"
    assert [kind for kind, _ in env.providers.requests] == ["openai", "openai"]


def check_llama_index(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """LlamaIndex is not installed here: stand-in modules as small as the block needs. FunctionAgent.run calls the
    LLM's async client (which the block wrapped), then the traced tool function with the model's arguments in a
    thread (as FunctionTool runs a sync function), then the LLM again."""
    async_openai = openai.AsyncOpenAI

    def fake_async_openai(*_args: Any, **_kwargs: Any) -> Any:
        http = http_library("openai")
        transport = http.MockTransport(env.providers._openai)
        return async_openai(api_key="sk-fake", base_url="http://fake-openai.invalid/v1", max_retries=0,
                            http_client=http.AsyncClient(transport=transport))

    class LlamaOpenAI:
        def __init__(self, *, model: str, async_openai_client: Any) -> None:
            self.model = model
            self._aclient = async_openai_client

    class FunctionAgent:
        def __init__(self, *, tools: list[Any], llm: LlamaOpenAI) -> None:
            self.tools = {tool.__name__: tool for tool in tools}
            self.llm = llm

        async def run(self, *, user_msg: str) -> str:
            messages = [{"role": "user", "content": user_msg}]
            await self.llm._aclient.chat.completions.create(model=self.llm.model, messages=messages)
            result = await asyncio.to_thread(self.tools["get_weather"], city="Oslo")
            messages.append({"role": "tool", "content": result})
            reply = await self.llm._aclient.chat.completions.create(model=self.llm.model, messages=messages)
            return reply.choices[0].message.content

    modules = {
        "llama_index": types.ModuleType("llama_index"),
        "llama_index.core": types.ModuleType("llama_index.core"),
        "llama_index.core.agent": types.ModuleType("llama_index.core.agent"),
        "llama_index.core.agent.workflow": types.ModuleType("llama_index.core.agent.workflow"),
        "llama_index.llms": types.ModuleType("llama_index.llms"),
        "llama_index.llms.openai": types.ModuleType("llama_index.llms.openai"),
    }
    modules["llama_index.core.agent.workflow"].FunctionAgent = FunctionAgent  # type: ignore[attr-defined]
    modules["llama_index.llms.openai"].OpenAI = LlamaOpenAI  # type: ignore[attr-defined]
    for name, module in modules.items():
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setattr(openai, "AsyncOpenAI", fake_async_openai)

    printed: list[Any] = []
    r8 = env.reincarn8()
    run_block(code, {"r8": r8, "print": printed.append})
    assert printed == [ANSWER]
    assert r8.flush(5)
    spans = sorted(env.transport.spans, key=lambda span: span["sequence"])
    assert [span["kind"] for span in spans] == ["agent", "llm", "tool", "llm"]
    assert (spans[2]["name"], spans[2]["input"], spans[2]["output"]) == ("get_weather", {"city": "Oslo"},
                                                                         "14°C, light rain")
    assert [kind for kind, _ in env.providers.requests] == ["openai", "openai"]


def check_agent_framework(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Agent Framework is not installed here: stand-in modules as small as the block needs. Agent.run calls the
    chat client's async client (which the block wrapped), then the traced tool function with the model's arguments in
    a thread (as FunctionTool runs a sync function), then the client again."""
    async_openai = openai.AsyncOpenAI

    def fake_async_openai(*_args: Any, **_kwargs: Any) -> Any:
        http = http_library("openai")
        transport = http.MockTransport(env.providers._openai)
        return async_openai(api_key="sk-fake", base_url="http://fake-openai.invalid/v1", max_retries=0,
                            http_client=http.AsyncClient(transport=transport))

    class OpenAIChatClient:
        def __init__(self, *, model: str, async_client: Any) -> None:
            self.model = model
            self.client = async_client

    class Response:
        def __init__(self, text: str) -> None:
            self.text = text

    class Agent:
        def __init__(self, client: OpenAIChatClient, instructions: str, *, tools: list[Any]) -> None:
            self.client = client
            self.tools = {tool.__name__: tool for tool in tools}

        async def run(self, question: str) -> Response:
            messages = [{"role": "user", "content": question}]
            await self.client.client.chat.completions.create(model=self.client.model, messages=messages)
            result = await asyncio.to_thread(self.tools["get_weather"], city="Oslo")
            messages.append({"role": "tool", "content": result})
            reply = await self.client.client.chat.completions.create(model=self.client.model, messages=messages)
            return Response(reply.choices[0].message.content)

    framework, framework_openai = types.ModuleType("agent_framework"), types.ModuleType("agent_framework_openai")
    framework.Agent = Agent  # type: ignore[attr-defined]
    framework_openai.OpenAIChatClient = OpenAIChatClient  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "agent_framework", framework)
    monkeypatch.setitem(sys.modules, "agent_framework_openai", framework_openai)
    monkeypatch.setattr(openai, "AsyncOpenAI", fake_async_openai)

    printed: list[Any] = []
    r8 = env.reincarn8()
    run_block(code, {"r8": r8, "print": printed.append})
    assert printed == [ANSWER]
    assert r8.flush(5)
    spans = sorted(env.transport.spans, key=lambda span: span["sequence"])
    assert [span["kind"] for span in spans] == ["agent", "llm", "tool", "llm"]
    assert (spans[2]["name"], spans[2]["input"], spans[2]["output"]) == ("get_weather", {"city": "Oslo"},
                                                                         "14°C, light rain")
    assert [kind for kind, _ in env.providers.requests] == ["openai", "openai"]


# -- Try it offline ---------------------------------------------------------------

OFFLINE = "Try it offline"


def offline_section() -> str:
    """The README's "Try it offline" section, up to the next ## heading."""
    text = README.read_text(encoding="utf-8")
    start = text.index(f"## {OFFLINE}\n")
    return text[start:text.index("\n## ", start + 3)]


def check_offline_agent(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """agent.py runs live: the tool's weather reaches the model's prompt, and its answer is the agent's."""
    namespace = run_block(code, {"__name__": "agent"})
    assert namespace["umbrella_agent"]("Oslo") == "Yes, take an umbrella."
    assert namespace["r8"].flush(5)


def check_offline_test(code: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """test_agent.py records with REINCARN8_RECORD=missing, then replays; the walk below runs it as pytest does."""
    (agent_code,) = python_blocks()[f"{OFFLINE} / The agent"]
    agent = types.ModuleType("agent")
    exec(compile(agent_code, str(README), "exec"), agent.__dict__)  # the README's own code
    monkeypatch.setitem(sys.modules, "agent", agent)
    namespace = run_block(code, {"__name__": "test_agent"})
    monkeypatch.chdir(tmp_path)
    runner = CassetteRunner(cassette_path_for(tmp_path / "test_agent.py", "test_umbrella_agent"), "offline")
    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    namespace["test_umbrella_agent"](runner)
    assert runner.path == tmp_path / "cassettes" / "test_agent" / "test_umbrella_agent.json"
    assert runner.path.exists()
    monkeypatch.delenv("REINCARN8_RECORD")
    namespace["test_umbrella_agent"](runner)


def test_try_it_offline_walks_as_written(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    """The section's steps, in a fresh folder: record, a plain run passes, the edited prompt fails with the message
    the README quotes (its span id aside) and the re-record hint. No socket connects at any point."""
    section = offline_section()
    blocks = python_blocks()
    (agent_code,) = blocks[f"{OFFLINE} / The agent"]
    (test_code,) = blocks[f"{OFFLINE} / The test"]
    # The commands, as the section gives them.
    assert "```bash\n   pytest --reincarn8-record=missing\n   ```" in section
    assert "`reincarn8: recording cassettes (missing, from --reincarn8-record)`" in section
    assert "`cassettes/test_agent/test_umbrella_agent.json`" in section
    before, after = re.search(r"change `([^`]+)` to `([^`]+)`", section).groups()
    quoted = re.search(r"```text\n(.*?)\n *```", section, re.S).group(1)
    expected = [line.strip() for line in quoted.splitlines()]

    connects: list[Any] = []

    def no_network(*args: Any, **kwargs: Any) -> Any:
        connects.append(args)
        raise OSError("the offline section must not use the network")

    monkeypatch.setattr(socket.socket, "connect", no_network)
    monkeypatch.setattr(socket.socket, "connect_ex", no_network)
    monkeypatch.setattr(socket, "create_connection", no_network)
    monkeypatch.delenv("REINCARN8_RECORD", raising=False)
    monkeypatch.delenv("REINCARN8_API_KEY", raising=False)
    monkeypatch.setattr(sys, "dont_write_bytecode", True)  # the edited agent.py is imported afresh
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    pytester.makepyfile(agent=agent_code, test_agent=test_code)

    recorded = pytester.runpytest_inprocess("-p", "no:cacheprovider", "--reincarn8-record=missing")
    recorded.assert_outcomes(passed=1)
    assert "reincarn8: recording cassettes (missing, from --reincarn8-record)" in recorded.stdout.lines
    assert (pytester.path / "cassettes" / "test_agent" / "test_umbrella_agent.json").exists()

    pytester.runpytest_inprocess("-p", "no:cacheprovider").assert_outcomes(passed=1)

    agent_file = pytester.path / "agent.py"
    source = agent_file.read_text(encoding="utf-8")
    assert source.count(before) == 1
    agent_file.write_text(source.replace(before, after), encoding="utf-8")
    failed = pytester.runpytest_inprocess("-p", "no:cacheprovider")
    failed.assert_outcomes(failed=1)
    printed = [line[1:].strip() for line in failed.stdout.lines if line.startswith("E ")]
    span_id = re.compile(r"recorded span [0-9a-f]{16}")
    assert [span_id.sub("recorded span <id>", line) for line in printed] == [
        span_id.sub("recorded span <id>", line) for line in expected
    ]
    assert printed[-1] == (
        "If the change is intended, record the cassette again with REINCARN8_RECORD=all"
        " (or pytest --reincarn8-record=all)."
    )
    assert connects == []


#: Which test covers which section's python blocks; listed in the PR.
COVERAGE: dict[str, Callable[..., None]] = {
    f"{OFFLINE} / The agent": check_offline_agent,
    f"{OFFLINE} / The test": check_offline_test,
    "Quick start": check_quick_start,
    "Spans": check_spans,
    "Good and bad runs": check_good_and_bad_runs,
    "Hiding secrets": check_hiding_secrets,
    "Hiding secrets / Your own mask": check_your_own_mask,
    "LLM wrappers": check_llm_wrappers,
    "Gemini (google-genai)": check_gemini,
    "Replay": check_replay,
    "Replay / Find where it broke": check_find_break,
    "Record and cassette tests": check_record_and_cassette_tests,
    "OpenAI Agents SDK": check_openai_agents_sdk,
    "LangChain and LangGraph": check_langchain,
    "LlamaIndex": check_llama_index,
    "Microsoft Agent Framework": check_agent_framework,
    "Claude Agent SDK": check_claude_agent_sdk,
}


#: Names in reincarn8.__all__ deliberately left out of python/README.md.
UNDOCUMENTED: frozenset[str] = frozenset()


#: Exports that share a name with a provider's type the README also names in code (OpenAI's `Response`): for these,
#: `Response` alone could be the other one, so only a call `Response(` or `reincarn8.Response` counts.
SHARED_NAMES: frozenset[str] = frozenset({"Response"})


def documented(name: str, text: str) -> bool:
    """Whether the README names an export as code: `Name` or `Name(...)` in backticks, a call Name( anywhere (a code
    block included), or reincarn8.Name. A plain word doesn't count, as the phrase "Outcome checks" didn't."""
    escaped = re.escape(name)
    qualified = rf"(?<![\w.]){escaped}\(|reincarn8\.{escaped}(?!\w)"
    if name in SHARED_NAMES:
        return re.search(qualified, text) is not None
    return re.search(rf"`{escaped}[`(]|{qualified}", text) is not None


def test_every_exported_name_is_in_the_readme() -> None:
    text = README.read_text(encoding="utf-8")
    missing = [name for name in reincarn8.__all__ if name not in UNDOCUMENTED and not documented(name, text)]
    assert missing == [], f"exported, but not in python/README.md (document it, or list it in UNDOCUMENTED): {missing}"


#: Names in reincarn8.testing.__all__ deliberately left out of docs/TESTING.md.
UNDOCUMENTED_TESTING: frozenset[str] = frozenset()


def test_every_testing_name_is_in_testing_md() -> None:
    """docs/TESTING.md is the reference for both SDKs' testing APIs. The check is per name, not per section: a name
    both SDKs export (OutcomeMatcher, RunOutcome) is satisfied by either language's mention, so each language names
    it at its own spot."""
    import reincarn8.testing

    text = (README.parents[1] / "docs" / "TESTING.md").read_text(encoding="utf-8")
    missing = [name for name in reincarn8.testing.__all__
               if name not in UNDOCUMENTED_TESTING and not re.search(rf"(?<!\w){re.escape(name)}(?!\w)", text)]
    assert missing == [], f"in reincarn8.testing, but not in docs/TESTING.md (document it, or list it): {missing}"


def test_every_python_block_has_a_test() -> None:
    blocks = python_blocks()
    assert set(blocks) == set(COVERAGE), "a python block in python/README.md has no test in test_readme.py"
    assert all(len(found) == 1 for found in blocks.values()), {k: len(v) for k, v in blocks.items()}


@pytest.mark.parametrize("section", list(COVERAGE))
def test_readme_block(section: str, env: Env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (code,) = python_blocks()[section]
    check = COVERAGE[section]
    if check in (check_record_and_cassette_tests, check_openai_agents_sdk, check_claude_agent_sdk, check_langchain,
                 check_llama_index, check_agent_framework, check_offline_agent, check_offline_test):
        check(code, env, tmp_path, monkeypatch)
    else:
        check(code, env)
