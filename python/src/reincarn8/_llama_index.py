"""LlamaIndex: trace_llama_index_tools and trace_llama_index_llm.

Read against llama-index-core 0.14.26, llama-index-llms-openai 0.9.1 and llama-index-llms-anthropic 0.13.2.
LlamaIndex is not imported.

Models. llama_index.llms.openai's OpenAI and OpenAIResponses take your own clients through openai_client= and
async_openai_client=, and use them as given (OpenAI only with reuse_client=True, its default: with False it builds a
new client for every call, llms/openai/base.py _get_client / _get_aclient). A client wrapped with wrap_openai needs no
helper. The workflow agents only use the async one. llama_index.llms.anthropic's Anthropic takes no client: it builds
anthropic.Anthropic and AsyncAnthropic in __init__ into the private _client and _aclient, which
trace_llama_index_llm wraps in place.

Tools. The agents (FunctionAgent, ReActAgent, AgentWorkflow) turn each plain function into a FunctionTool
(FunctionTool.from_defaults, which reads the signature and see through functools.wraps) and call
`await tool.acall(**model_arguments)`. FunctionTool.acall calls its _async_fn with the arguments (a sync function
runs in an executor, with the contextvars copied) and builds the ToolOutput from what it returns; a tool that raises
becomes ToolOutput(is_error=True) for the model (agent/workflow/base_agent.py _call_tool). A parameter annotated
with the workflow's Context gets the run's Context (FunctionTool.ctx_param_name): it is left out of the recorded
input. Tracing at the function, rather than at acall, leaves the ToolOutput, return_direct and callbacks to
LlamaIndex, exactly as in a live run.

AgentWorkflow's handoff tool is built anew on every turn (multi_agent_workflow.py get_tools), and is never wrapped: it
makes no outside call, and its effect, ctx.store's "next_agent", has to happen in a replay too.
"""

from __future__ import annotations

import inspect
from collections.abc import Callable, Iterable
from typing import Any

from ._tool_call import TRACED_MARK, RerunNames, traced_tool_call
from ._tracer import get_default_tracer


def _is_context_annotation(annotation: Any) -> bool:
    """llama_index's Context (workflows.context.Context), or Context[SomeState], by name: LlamaIndex is not imported.
    As in LlamaIndex (tools/function_tool.py _is_context_param), a string annotation, as from __future__ import
    annotations makes, does not count: LlamaIndex does not pass the Context to it either."""
    if annotation is inspect.Parameter.empty or isinstance(annotation, str):
        return False
    origin = getattr(annotation, "__origin__", None)
    target = origin if origin is not None else annotation
    return getattr(target, "__name__", None) == "Context"


def _input_of(fn: Callable[..., Any], context_name: str | None = None) -> Callable[..., dict[str, Any]]:
    """The input of a call of fn: its arguments by name, without the workflow's Context."""
    try:
        signature: inspect.Signature | None = inspect.signature(fn)
    except (TypeError, ValueError):
        signature = None
    context = {context_name} if context_name else set()
    if signature is not None:
        context |= {
            name for name, parameter in signature.parameters.items() if _is_context_annotation(parameter.annotation)
        }

    def input_of(args: tuple[Any, ...], kwargs: dict[str, Any]) -> dict[str, Any]:
        if signature is None:
            arguments: dict[str, Any] = dict(kwargs)
        else:
            try:
                bound = signature.bind_partial(*args, **kwargs).arguments
            except TypeError:
                bound = dict(kwargs)
            arguments = {}
            for name, value in bound.items():
                kind = signature.parameters[name].kind if name in signature.parameters else None
                if kind is inspect.Parameter.VAR_KEYWORD:
                    arguments.update(value)
                else:
                    arguments[name] = value
        return {name: value for name, value in arguments.items() if name not in context}

    return input_of


def _is_function_tool(tool: Any) -> bool:
    """A FunctionTool, by what tracing it touches: its two functions and its metadata."""
    return callable(getattr(tool, "_async_fn", None)) and callable(getattr(tool, "_fn", None)) and hasattr(
        tool, "metadata"
    )


def _tool_name(tool: Any) -> str:
    metadata = tool.metadata
    get_name = getattr(metadata, "get_name", None)
    return str(get_name() if callable(get_name) else metadata.name)


def _trace_function_tool(tool: Any, reincarn8: Any, names: RerunNames, apply: bool) -> None:
    """Traces a FunctionTool's functions in place: _async_fn (acall, what the agents call) and _fn (call). Each call
    goes through one of them, so it is recorded once. A tool built from a function traced already (its _real_fn, or
    one of the pair, is) is left as it is: its generated twin calls the traced function. With apply False, only
    notes the tool in names."""
    name = _tool_name(tool)
    functions = [getattr(tool, attribute, None) for attribute in ("_real_fn", "_fn", "_async_fn")]
    marked = next((fn for fn in functions if getattr(fn, TRACED_MARK, False)), None)
    if not apply:
        names.note(name, marked)
        return
    if marked is not None:
        return
    context_name = getattr(tool, "ctx_param_name", None)
    # The real function's signature names the arguments; the generated sync_to_async or async_to_sync twin has none.
    real = getattr(tool, "_real_fn", None) or tool._fn
    input_of = _input_of(real, context_name)
    for attribute in ("_async_fn", "_fn"):
        fn = getattr(tool, attribute)
        if not getattr(fn, TRACED_MARK, False):
            setattr(tool, attribute, traced_tool_call(name, fn, input_of, reincarn8, replay=names.replay(name)))


def _other_name(tool: Any) -> Any:
    """The name of a tool this helper leaves as it is, if it has one: a BaseTool's metadata.name."""
    try:
        return _tool_name(tool)
    except Exception:
        return None


def _trace_one(tool: Any, reincarn8: Any, names: RerunNames, apply: bool) -> Any:
    if inspect.isfunction(tool) or inspect.ismethod(tool):
        if not apply:
            names.note(tool.__name__, tool)
            return tool
        if getattr(tool, TRACED_MARK, False):
            return tool
        return traced_tool_call(tool.__name__, tool, _input_of(tool), reincarn8, replay=names.replay(tool.__name__))
    if _is_function_tool(tool):
        _trace_function_tool(tool, reincarn8, names, apply)
    elif not apply:
        names.note(_other_name(tool), untraced="only function tools (FunctionTool, or a plain function) are traced")
    return tool


def _walk(tools: Any, reincarn8: Any, names: RerunNames, apply: bool) -> Any:
    if isinstance(tools, list):
        return [_trace_one(tool, reincarn8, names, apply) for tool in tools]
    agents = getattr(tools, "agents", None)
    if isinstance(agents, dict):
        for agent in agents.values():
            _walk(agent, reincarn8, names, apply)
        return tools
    if hasattr(tools, "tools") and not isinstance(tools, (str, bytes, dict)):
        own = tools.tools
        if isinstance(own, (list, tuple)):  # None for an agent with no tools of its own
            for tool in own:
                if _is_function_tool(tool):
                    _trace_function_tool(tool, reincarn8, names, apply)
                elif not apply:
                    names.note(_other_name(tool), untraced="only function tools are traced")
        return tools
    return tools


def trace_llama_index_tools(tools: Any, reincarn8: Any = None, *, rerun: Iterable[str] = ()) -> Any:
    """Records each call of LlamaIndex function tools as a "tool" span named after the tool, with the model's
    arguments (by name, without the workflow Context a tool may take) as its input. In a replay, a call before the
    replay point is served from the recording, so the function does not run; after it, a call with new arguments runs
    only if the tool is in live_tools.

        agent = FunctionAgent(tools=trace_llama_index_tools([get_weather], reincarn8=r8), llm=llm)
        trace_llama_index_tools(agent, reincarn8=r8)     # or an agent, or an AgentWorkflow, once built

    Given a list: a plain function, sync or async, comes back wrapped (functools.wraps, so LlamaIndex reads the same
    schema), and a FunctionTool is traced in place (its functions are wrapped) and comes back as it is. Anything else
    is returned unchanged. Given an agent, its tools are traced in place; given an AgentWorkflow, every agent's. The
    workflow's handoff tool is never traced, and tools a tool_retriever finds are traced only if you traced them
    before indexing them. Tracing twice changes nothing.

    rerun names tools, as the model sees them (a FunctionTool's metadata.name, a function's __name__), that a replay
    runs again instead of serving: in every replay, before the replay point too, as @r8.span(replay="rerun"). For a
    tool whose work is a change to the workflow Context, which a served result would not make. A name that matches
    none of the tools, or one that this helper does not trace, raises ValueError before anything is traced."""
    names = RerunNames(rerun, "trace_llama_index_tools")
    if isinstance(tools, tuple) or (
        not isinstance(tools, (list, str, bytes, dict))
        and not isinstance(getattr(tools, "agents", None), dict)
        and not hasattr(tools, "tools")
        and isinstance(tools, Iterable)
    ):
        tools = list(tools)
    if names.names:
        _walk(tools, reincarn8, names, apply=False)
        names.check()
    return _walk(tools, reincarn8, names, apply=True)


def _report(reincarn8: Any, problem: str, message: str, error: BaseException | None = None) -> None:
    tracer = getattr(reincarn8, "tracer", None) if reincarn8 is not None else get_default_tracer()
    report = getattr(tracer, "report", None)
    if callable(report):
        report(problem, message, error)


def trace_llama_index_llm(llm: Any, reincarn8: Any = None) -> Any:
    """Wraps the OpenAI or Anthropic clients a LlamaIndex LLM holds, in place, with wrap_openai or wrap_anthropic,
    and returns the LLM.

        llm = trace_llama_index_llm(Anthropic(model="claude-sonnet-4-5"), reincarn8=r8)

    For llama_index.llms.anthropic.Anthropic, which takes no client of its own, this is the way in. For OpenAI and
    OpenAIResponses, passing wrapped clients does the same: OpenAI(async_openai_client=wrap_openai(AsyncOpenAI())).
    It creates an OpenAI LLM's clients if it has not yet (they are made on first use). An OpenAI LLM with
    reuse_client=False makes a new client for every call, which cannot be wrapped: it is returned unchanged, and
    the SDK logs why. Relies on LlamaIndex's private _client and _aclient attributes."""
    from .llm import wrap_anthropic, wrap_openai

    if getattr(llm, "reuse_client", True) is False:
        _report(
            reincarn8,
            "invalid_option",
            f"{type(llm).__name__} has reuse_client=False: it makes a new client for every call, so its calls are "
            "not traced. Leave reuse_client at True, or pass wrapped clients as openai_client= and "
            "async_openai_client=.",
        )
        return llm
    for attribute, getter in (("_client", "_get_client"), ("_aclient", "_get_aclient")):
        client = getattr(llm, attribute, None)
        if client is None and callable(getattr(llm, getter, None)):
            try:
                client = getattr(llm, getter)()
            except Exception as error:  # no key, say: the LLM would fail the same way on its first call
                message = f"{type(llm).__name__} could not create its client; it is not traced"
                _report(reincarn8, "internal", message, error)
                continue
        if client is None:
            continue
        module = type(client).__module__.split(".")[0]
        if module == "openai":
            wrap_openai(client, reincarn8=reincarn8)
        elif module == "anthropic":
            wrap_anthropic(client, reincarn8=reincarn8)
    return llm
