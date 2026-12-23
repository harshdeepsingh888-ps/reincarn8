"""trace_llama_index_tools and trace_llama_index_llm over stand-ins shaped as llama-index-core 0.14.26's: LlamaIndex is
not installed.

The stand-ins keep what a tool call reads:
- FunctionTool (tools/function_tool.py) keeps the function as _real_fn, and an _fn / _async_fn pair (a sync function
  gets an executor twin, with the contextvars copied); finds a parameter annotated Context (ctx_param_name); acall
  awaits _async_fn with the arguments and builds a ToolOutput from what it returns.
- BaseWorkflowAgent._call_tool (agent/workflow/base_agent.py) adds the Context by name, and turns an exception into
  ToolOutput(content=str(e), is_error=True) for the model.
"""

import asyncio
import contextvars
import inspect
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import trace_llama_index_llm, trace_llama_index_tools
from reincarn8._report import Problem

RAN: list[str] = []


@pytest.fixture(autouse=True)
def _clear() -> None:
    RAN.clear()


class Context:
    """workflows.context.Context, as far as a tool reads it: a store."""

    def __init__(self) -> None:
        self.store: dict[str, Any] = {}


class ToolMetadata:
    def __init__(self, name: str, return_direct: bool = False) -> None:
        self.name = name
        self.return_direct = return_direct

    def get_name(self) -> str:
        return self.name


class ToolOutput:
    def __init__(self, content: str, tool_name: str, raw_output: Any, is_error: bool = False) -> None:
        self.content = content
        self.tool_name = tool_name
        self.raw_output = raw_output
        self.is_error = is_error


def sync_to_async(fn: Any) -> Any:
    async def _async_wrapped_fn(*args: Any, **kwargs: Any) -> Any:
        loop = asyncio.get_running_loop()
        ctx = contextvars.copy_context()
        return await loop.run_in_executor(None, lambda: ctx.run(fn, *args, **kwargs))

    return _async_wrapped_fn


def async_to_sync(fn: Any) -> Any:
    def _sync_wrapped_fn(*args: Any, **kwargs: Any) -> Any:
        return asyncio.run(fn(*args, **kwargs))

    return _sync_wrapped_fn


class FunctionTool:
    """llama_index.core.tools.FunctionTool, as far as a call goes."""

    def __init__(self, fn: Any, name: str | None = None, return_direct: bool = False) -> None:
        self._real_fn = fn
        if inspect.iscoroutinefunction(fn):
            self._async_fn, self._fn = fn, async_to_sync(fn)
        else:
            self._fn, self._async_fn = fn, sync_to_async(fn)
        names = [n for n, p in inspect.signature(fn).parameters.items() if p.annotation is Context]
        self.requires_context = bool(names)
        self.ctx_param_name = names[0] if names else None
        self._metadata = ToolMetadata(name or fn.__name__, return_direct)

    @classmethod
    def from_defaults(cls, fn: Any) -> "FunctionTool":
        return cls(fn)

    @property
    def metadata(self) -> ToolMetadata:
        return self._metadata

    def _output(self, raw: Any, kwargs: dict[str, Any]) -> ToolOutput:
        return ToolOutput(content=str(raw), tool_name=self.metadata.get_name(), raw_output=raw)

    def call(self, **kwargs: Any) -> ToolOutput:
        return self._output(self._fn(**kwargs), kwargs)

    async def acall(self, **kwargs: Any) -> ToolOutput:
        if self.requires_context and self.ctx_param_name not in kwargs:
            raise ValueError("Context is required for this tool")
        return self._output(await self._async_fn(**kwargs), kwargs)


async def call_tool(ctx: Context, tool: FunctionTool, tool_input: dict[str, Any]) -> ToolOutput:
    """BaseWorkflowAgent._call_tool."""
    try:
        if tool.requires_context and tool.ctx_param_name is not None:
            return await tool.acall(**{**tool_input, tool.ctx_param_name: ctx})
        return await tool.acall(**tool_input)
    except Exception as e:
        return ToolOutput(content=str(e), tool_name=tool.metadata.get_name(), raw_output=str(e), is_error=True)


class Agent:
    """A FunctionAgent: its tools, validated into FunctionTools when it is built."""

    def __init__(self, tools: list[Any] | None) -> None:
        if tools is None:
            self.tools = None
        else:
            self.tools = [t if isinstance(t, FunctionTool) else FunctionTool.from_defaults(t) for t in tools]


class AgentWorkflow:
    def __init__(self, agents: list[Agent]) -> None:
        self.agents = {f"agent{i}": agent for i, agent in enumerate(agents)}

    def handoff_tool(self) -> FunctionTool:
        """Built anew on every turn, as multi_agent_workflow.py's _get_handoff_tool does."""

        async def handoff(ctx: Context, to_agent: str, reason: str) -> str:
            ctx.store["next_agent"] = to_agent
            return f"Handed off to {to_agent}"

        return FunctionTool(handoff, name="handoff", return_direct=True)


def get_weather(city: str, units: str = "C") -> str:
    """The current weather in a city."""
    RAN.append(city)
    return f"{city}: 14°{units}"


async def get_weather_async(city: str) -> str:
    """The current weather in a city."""
    RAN.append(f"async {city}")
    return f"{city}: 14°C"


def remember(ctx: Context, city: str) -> str:
    """Remembers the city in the run's state."""
    ctx.store["city"] = city
    RAN.append(f"remember {city}")
    return "saved"


def broken(city: str) -> str:
    RAN.append(f"broken {city}")
    raise ValueError(f"no station near {city}")


def tool_spans(transport: Any) -> list[dict[str, Any]]:
    return [span for span in transport.spans if span["kind"] == "tool"]


def run_tools(r8: Any, calls: list[tuple[FunctionTool, dict[str, Any]]], ctx: Context | None = None) -> Any:
    """An agent turn: each tool call through _call_tool, inside a trace."""
    ctx = ctx or Context()

    @r8.trace("agent")
    async def agent() -> list[tuple[str, bool]]:
        outputs = [await call_tool(ctx, tool, args) for tool, args in calls]
        return [(output.content, output.is_error) for output in outputs]

    return lambda: asyncio.run(agent())


def test_plain_functions_come_back_wrapped_and_llama_index_reads_the_same_schema() -> None:
    r8, transport = make_trace()
    sync_tool, async_tool, context_tool = trace_llama_index_tools([get_weather, get_weather_async, remember],
                                                                  reincarn8=r8)
    assert inspect.signature(sync_tool) == inspect.signature(get_weather)
    assert (sync_tool.__name__, sync_tool.__doc__) == ("get_weather", get_weather.__doc__)
    assert inspect.iscoroutinefunction(async_tool) and not inspect.iscoroutinefunction(sync_tool)
    # The Context parameter stays in the signature: LlamaIndex finds it there to pass the run's Context.
    assert FunctionTool.from_defaults(context_tool).ctx_param_name == "ctx"

    agent = Agent([sync_tool, async_tool])
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"}), (agent.tools[1], {"city": "Bergen"})])
    assert run() == [("Oslo: 14°C", False), ("Bergen: 14°C", False)]
    r8.flush()
    assert [(span["name"], span["input"], span["output"]) for span in tool_spans(transport)] == [
        ("get_weather", {"city": "Oslo"}, "Oslo: 14°C"),
        ("get_weather_async", {"city": "Bergen"}, "Bergen: 14°C"),
    ]


def test_a_function_tool_is_traced_in_place_once_through_acall_and_call() -> None:
    r8, transport = make_trace()
    tool = FunctionTool(get_weather, name="weather")
    [same] = trace_llama_index_tools([tool], reincarn8=r8)
    assert same is tool
    trace_llama_index_tools([tool], reincarn8=r8)  # twice changes nothing
    assert run_tools(r8, [(tool, {"city": "Oslo"})])() == [("Oslo: 14°C", False)]
    assert r8.trace("agent")(lambda: tool.call(city="Bergen").content)() == "Bergen: 14°C"
    r8.flush()
    # Named after the tool, as the model sees it; one span per call, whichever way it went.
    assert [(span["name"], span["input"]) for span in tool_spans(transport)] == [
        ("weather", {"city": "Oslo"}),
        ("weather", {"city": "Bergen"}),
    ]


def test_record_then_replay_serves_the_tool_and_llama_index_builds_the_same_output() -> None:
    r8, _ = make_trace()
    agent = Agent(trace_llama_index_tools([get_weather], reincarn8=r8))
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo", "units": "F"})])
    recorded = r8.record(run)
    assert recorded.outcome.value == [("Oslo: 14°F", False)] and RAN == ["Oslo"]

    RAN.clear()
    replay = r8.replay(run, cassette=recorded.cassette)
    assert replay.outcome.value == [("Oslo: 14°F", False)]
    assert RAN == [] and replay.divergences == []
    assert replay.calls["cached"] == 1


def test_the_context_is_passed_through_left_out_of_the_input_and_a_served_call_writes_no_state() -> None:
    r8, transport = make_trace()
    agent = Agent(trace_llama_index_tools([remember], reincarn8=r8))
    ctx = Context()
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"})], ctx)
    recorded = r8.record(run)
    assert recorded.outcome.value == [("saved", False)] and ctx.store == {"city": "Oslo"}
    [span] = [span for span in recorded.cassette["spans"] if span["kind"] == "tool"]
    assert (span["name"], span["input"]) == ("remember", {"city": "Oslo"})

    # Served: the same answer for the model, but the function never ran, so the state was not written.
    served_ctx = Context()
    replay = r8.replay(run_tools(r8, [(agent.tools[0], {"city": "Oslo"})], served_ctx), cassette=recorded.cassette)
    assert replay.outcome.value == [("saved", False)] and served_ctx.store == {}

    # Replayed from its own span, it runs live, so it writes the state.
    live_ctx = Context()
    replay = r8.replay(run_tools(r8, [(agent.tools[0], {"city": "Oslo"})], live_ctx), cassette=recorded.cassette,
                       from_span_id=span["spanId"])
    assert replay.outcome.value == [("saved", False)] and live_ctx.store == {"city": "Oslo"}
    del transport


def test_a_tool_error_is_served_as_the_same_error_so_llama_index_shows_the_model_the_same_output() -> None:
    r8, _ = make_trace()
    agent = Agent(trace_llama_index_tools([broken], reincarn8=r8))
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"})])
    recorded = r8.record(run)
    assert recorded.outcome.value == [("no station near Oslo", True)]
    [span] = [span for span in recorded.cassette["spans"] if span["kind"] == "tool"]
    assert span["status"] == "error"

    RAN.clear()
    replay = r8.replay(run, cassette=recorded.cassette)
    # The served call raises, so _call_tool makes the same is_error ToolOutput as the live run did.
    assert replay.outcome.value == [("no station near Oslo", True)]
    assert RAN == [] and replay.divergences == []


def test_an_agent_and_a_workflow_are_traced_in_place_and_handoff_never_is() -> None:
    r8, transport = make_trace()
    first, second = Agent([get_weather]), Agent([get_weather_async])
    workflow = AgentWorkflow([first, second])
    assert trace_llama_index_tools(workflow, reincarn8=r8) is workflow
    single = Agent([remember])
    assert trace_llama_index_tools(single, reincarn8=r8) is single

    ctx = Context()
    handoff = workflow.handoff_tool()
    calls = [
        (first.tools[0], {"city": "Oslo"}),
        (second.tools[0], {"city": "Bergen"}),
        (single.tools[0], {"city": "Tromsø"}),
        (handoff, {"to_agent": "agent1", "reason": "weather"}),
    ]
    assert [content for content, _ in run_tools(r8, calls, ctx)()][-1] == "Handed off to agent1"
    assert ctx.store["next_agent"] == "agent1"
    r8.flush()
    assert [span["name"] for span in tool_spans(transport)] == ["get_weather", "get_weather_async", "remember"]


def test_tracing_the_agent_after_its_functions_records_each_call_once() -> None:
    r8, transport = make_trace()
    agent = Agent(trace_llama_index_tools([get_weather, get_weather_async], reincarn8=r8))
    assert trace_llama_index_tools(agent, reincarn8=r8) is agent
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"}), (agent.tools[1], {"city": "Bergen"})])
    assert run() == [("Oslo: 14°C", False), ("Bergen: 14°C", False)]
    r8.flush()
    assert [span["name"] for span in tool_spans(transport)] == ["get_weather", "get_weather_async"]


@pytest.mark.parametrize("form", ["function", "FunctionTool"])
def test_a_function_wrapped_with_r8_wrap_as_a_tool_is_traced_once(form: str) -> None:
    r8, transport = make_trace()
    wrapped = r8.wrap(kind="tool")(get_weather)
    tool = (trace_llama_index_tools([wrapped], reincarn8=r8)[0] if form == "function"
            else FunctionTool.from_defaults(wrapped))
    if form == "function":
        assert tool is wrapped
        tool = FunctionTool.from_defaults(tool)
    else:
        trace_llama_index_tools([tool], reincarn8=r8)
    assert run_tools(r8, [(tool, {"city": "Oslo"})])() == [("Oslo: 14°C", False)]
    r8.flush()
    assert [span["name"] for span in tool_spans(transport)] == ["get_weather"]


def test_replay_rerun_survives_trace_llama_index_tools() -> None:
    r8, _ = make_trace()
    rerun = r8.wrap(kind="tool", replay="rerun")(get_weather)
    agent = Agent(trace_llama_index_tools([rerun], reincarn8=r8))
    trace_llama_index_tools(agent, reincarn8=r8)
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"})])
    recorded = r8.record(run)
    assert recorded.outcome.value == [("Oslo: 14°C", False)] and RAN == ["Oslo"]

    RAN.clear()
    replay = r8.replay(run, cassette=recorded.cassette)
    # A full replay: the call is before the replay point and runs anyway, as replay="rerun" asks.
    assert replay.outcome.value == [("Oslo: 14°C", False)] and RAN == ["Oslo"]
    assert replay.divergences == []


def test_an_untraced_context_tool_runs_in_every_replay_and_its_traced_lookup_is_served() -> None:
    """What docs/LLAMA_INDEX.md gives for a tool that writes to the Context: leave the tool itself untraced, so it
    runs (and writes) in every replay, and trace the outside call it makes, so that is served."""
    r8, transport = make_trace()
    look_up = r8.wrap(kind="tool", name="look_up_station")(lambda city: RAN.append(f"look up {city}") or "OSL-1")

    def remember_station(ctx: Context, city: str) -> str:
        ctx.store["station"] = look_up(city)
        return "saved"

    agent = Agent([remember_station])
    ctx = Context()
    run = run_tools(r8, [(agent.tools[0], {"city": "Oslo"})], ctx)
    recorded = r8.record(run)
    assert recorded.outcome.value == [("saved", False)] and ctx.store == {"station": "OSL-1"}
    assert RAN == ["look up Oslo"]

    RAN.clear()
    replay_ctx = Context()
    replay = r8.replay(run_tools(r8, [(agent.tools[0], {"city": "Oslo"})], replay_ctx), cassette=recorded.cassette)
    assert replay.outcome.value == [("saved", False)] and replay.divergences == []
    assert replay_ctx.store == {"station": "OSL-1"} and RAN == []  # written, and the lookup served
    del transport


def test_rerun_runs_a_context_tool_in_every_replay_so_its_state_is_written() -> None:
    r8, _ = make_trace()
    agent = Agent([remember, get_weather])
    trace_llama_index_tools(agent, reincarn8=r8, rerun=["remember"])
    calls = [(agent.tools[0], {"city": "Oslo"}), (agent.tools[1], {"city": "Oslo"})]
    recorded = r8.record(run_tools(r8, calls))
    assert RAN == ["remember Oslo", "Oslo"]
    remember_span = next(span for span in recorded.cassette["spans"] if span["name"] == "remember")
    assert remember_span["input"] == {"city": "Oslo"}  # the Context is left out

    RAN.clear()
    replay_ctx = Context()
    replay = r8.replay(run_tools(r8, calls, replay_ctx), cassette=recorded.cassette)
    # A full replay: remember runs and writes the state; get_weather is served.
    assert replay.outcome.value == [("saved", False), ("Oslo: 14°C", False)]
    assert replay_ctx.store == {"city": "Oslo"} and RAN == ["remember Oslo"]
    assert replay.divergences == [] and replay.calls["cached"] == 1


def test_rerun_matches_the_name_the_model_sees_across_a_workflow() -> None:
    r8, _ = make_trace()
    named = FunctionTool(remember, name="save_city")
    workflow = AgentWorkflow([Agent([get_weather]), Agent([named])])
    trace_llama_index_tools(workflow, reincarn8=r8, rerun=["save_city"])
    recorded = r8.record(run_tools(r8, [(named, {"city": "Oslo"})]))
    RAN.clear()
    replay_ctx = Context()
    replay = r8.replay(run_tools(r8, [(named, {"city": "Oslo"})], replay_ctx), cassette=recorded.cassette)
    assert replay_ctx.store == {"city": "Oslo"} and RAN == ["remember Oslo"] and replay.divergences == []


def test_a_rerun_name_matching_no_tool_raises_before_anything_is_traced() -> None:
    r8, _ = make_trace()
    agent = Agent([remember, get_weather])
    before = (agent.tools[0]._fn, agent.tools[0]._async_fn)
    with pytest.raises(ValueError, match=r"'remembr', which matches none of its tools.*'remember', 'get_weather'"):
        trace_llama_index_tools(agent, reincarn8=r8, rerun=["remembr"])
    assert (agent.tools[0]._fn, agent.tools[0]._async_fn) == before
    with pytest.raises(TypeError, match=r"rerun=\['remember'\], not a string"):
        trace_llama_index_tools(agent, reincarn8=r8, rerun="remember")


def test_rerun_naming_a_function_traced_already_raises_and_tracing_twice_with_it_does_not() -> None:
    r8, _ = make_trace()
    wrapped = r8.wrap(kind="tool")(get_weather)
    with pytest.raises(ValueError, match=r"traced already.*replay='rerun'"):
        trace_llama_index_tools([FunctionTool.from_defaults(wrapped)], reincarn8=r8, rerun=["get_weather"])
    tool = FunctionTool.from_defaults(remember)
    trace_llama_index_tools([tool], reincarn8=r8, rerun=["remember"])
    traced = tool._async_fn
    trace_llama_index_tools([tool], reincarn8=r8, rerun=["remember"])
    assert tool._async_fn is traced


def test_an_agent_with_no_tools_comes_back_as_it_is() -> None:
    agent = Agent(None)
    assert trace_llama_index_tools(agent) is agent and agent.tools is None


def test_anything_else_is_returned_unchanged() -> None:
    marker = object()
    assert trace_llama_index_tools([marker])[0] is marker
    assert trace_llama_index_tools(marker) is marker


# -- trace_llama_index_llm ---------------------------------------------------------------------------------------


def openai_client(is_async: bool) -> Any:
    openai = pytest.importorskip("openai")
    cls = openai.AsyncOpenAI if is_async else openai.OpenAI
    return cls(api_key="sk-test", base_url="http://llm.test/v1", max_retries=0)


def is_wrapped(method: Any) -> bool:
    return getattr(method, "__reincarn8_wrapped__", False) is True


class LazyOpenAILlm:
    """llama_index.llms.openai.OpenAI: clients made on first use, kept with reuse_client=True."""

    def __init__(self, reuse_client: bool = True) -> None:
        self.reuse_client = reuse_client
        self._client: Any = None
        self._aclient: Any = None

    def _get_client(self) -> Any:
        if not self.reuse_client:
            return openai_client(False)
        if self._client is None:
            self._client = openai_client(False)
        return self._client

    def _get_aclient(self) -> Any:
        if not self.reuse_client:
            return openai_client(True)
        if self._aclient is None:
            self._aclient = openai_client(True)
        return self._aclient


def test_an_openai_llm_s_clients_are_made_and_wrapped_in_place() -> None:
    r8, _ = make_trace()
    llm = LazyOpenAILlm()
    assert trace_llama_index_llm(llm, reincarn8=r8) is llm
    assert is_wrapped(llm._client.chat.completions.create) and is_wrapped(llm._aclient.chat.completions.create)
    assert llm._get_aclient() is llm._aclient
    trace_llama_index_llm(llm, reincarn8=r8)  # twice changes nothing
    assert is_wrapped(llm._aclient.responses.create)


def test_reuse_client_false_is_left_alone_and_logged() -> None:
    problems: list[Problem] = []
    r8, _ = make_trace(problems=problems)
    llm = LazyOpenAILlm(reuse_client=False)
    assert trace_llama_index_llm(llm, reincarn8=r8) is llm
    assert llm._client is None and llm._aclient is None
    assert [problem.type for problem in problems] == ["invalid_option"]
    assert "reuse_client=False" in problems[0].message


def test_an_anthropic_llm_s_eager_clients_are_wrapped_in_place() -> None:
    anthropic = pytest.importorskip("anthropic")
    r8, _ = make_trace()

    class AnthropicLlm:
        """llama_index.llms.anthropic.Anthropic: both clients made in __init__, no client argument."""

        def __init__(self) -> None:
            self._client = anthropic.Anthropic(api_key="sk-test", base_url="http://llm.test", max_retries=0)
            self._aclient = anthropic.AsyncAnthropic(api_key="sk-test", base_url="http://llm.test", max_retries=0)

    llm = AnthropicLlm()
    assert trace_llama_index_llm(llm, reincarn8=r8) is llm
    assert is_wrapped(llm._client.messages.create) and is_wrapped(llm._aclient.messages.create)
    assert is_wrapped(llm._aclient.beta.messages.create)
