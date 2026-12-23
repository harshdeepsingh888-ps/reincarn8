"""Microsoft Agent Framework: trace_agent_framework_tools.

Read against agent-framework-core 1.29.0, agent-framework-openai 1.19.1, agent-framework-anthropic 1.0.0b261215 and
agent-framework-orchestrations 1.4.2. Agent Framework is not imported.

Models need no helper. OpenAIChatClient (the Responses API) and OpenAIChatCompletionClient take your client as
async_client=, and AnthropicClient as anthropic_client=: a client wrapped with wrap_openai or wrap_anthropic is used
as given. OpenAIChatClient calls responses.with_raw_response.create and .parse (served like any wrapped call, with
empty headers), and responses.stream for a streamed structured output.

Tools. An Agent turns each plain function into a FunctionTool (tool(), which reads the signature and type hints and
sees through functools.wraps) and keeps them in default_options["tools"]. FunctionTool.invoke validates the model's
arguments, adds the FunctionInvocationContext to the parameter annotated with it (_context_parameter_name), and
calls the function through __call__, which passes the bound instance first for a method (_instance); a sync function
runs in asyncio.to_thread, with the contextvars copied. invoke then parses what the function returned into Content.
A function that raises becomes the tool result "Error: Function failed." (with the exception's text when
include_detailed_errors is on). Tracing the function, rather than invoke, leaves the validation, approvals, parsing
and that error result to Agent Framework, exactly as in a live run.

A HandoffBuilder's handoff_to_<agent> tools are never traced: a middleware answers them before invoke, so their
function never runs, and the handoff has to happen in a replay too.
"""

from __future__ import annotations

import inspect
import typing
from collections.abc import Callable, Iterable
from typing import Any

from ._tool_call import TRACED_MARK, RerunNames, traced_tool_call

_CONTEXT_CLASS = "FunctionInvocationContext"
#: Where HandoffBuilder defines its handoff tools' function (orchestrations/_handoff.py _create_handoff_tool).
_HANDOFF_MODULE = "agent_framework_orchestrations"


def _mentions_context(annotation: Any) -> bool:
    """FunctionInvocationContext, alone or in a union (FunctionInvocationContext | None), by name, as Agent
    Framework's _annotation_includes_function_invocation_context checks it; a string annotation counts too."""
    if annotation is inspect.Parameter.empty:
        return False
    if isinstance(annotation, str):
        return _CONTEXT_CLASS in annotation
    if getattr(annotation, "__name__", None) == _CONTEXT_CLASS:
        return True
    return any(_mentions_context(argument) for argument in getattr(annotation, "__args__", ()) or ())


def _context_parameters(fn: Callable[..., Any], signature: inspect.Signature) -> set[str]:
    try:
        hints = typing.get_type_hints(fn)
    except Exception:
        hints = {}
    return {
        name for name, parameter in signature.parameters.items()
        if _mentions_context(hints.get(name, parameter.annotation))
    }


def _input_of(fn: Callable[..., Any], context_name: str | None = None) -> Callable[..., dict[str, Any]]:
    """The input of a call of fn: its arguments by name, without the FunctionInvocationContext and without the
    instance of a method (self, cls)."""
    try:
        signature: inspect.Signature | None = inspect.signature(fn)
    except (TypeError, ValueError):
        signature = None
    left_out = {"self", "cls"}
    if context_name:
        left_out.add(context_name)
    if signature is not None:
        left_out |= _context_parameters(fn, signature)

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
                parameter = signature.parameters.get(name)
                if parameter is not None and parameter.kind is inspect.Parameter.VAR_KEYWORD:
                    arguments.update(value)
                else:
                    arguments[name] = value
        return {name: value for name, value in arguments.items() if name not in left_out}

    return input_of


def _is_function_tool(tool: Any) -> bool:
    """A FunctionTool, by what tracing it touches: its function, its name and invoke."""
    return hasattr(tool, "func") and isinstance(getattr(tool, "name", None), str) and callable(
        getattr(tool, "invoke", None)
    )


def _is_handoff(fn: Any) -> bool:
    return str(getattr(fn, "__module__", "") or "").startswith(_HANDOFF_MODULE)


_HANDOFF = "handoff tools are never traced"


def _trace_function_tool(tool: Any, reincarn8: Any, names: RerunNames, apply: bool) -> None:
    """Traces a FunctionTool's function in place. A tool wrapping another FunctionTool has the inner one traced. With
    apply False, only notes the tool in names."""
    inner = tool.func
    if _is_function_tool(inner):
        _trace_function_tool(inner, reincarn8, names, apply)
        return
    if not apply:
        if not callable(inner):
            names.note(tool.name, untraced="it is a declaration only, with no function to run")
        elif _is_handoff(inner):
            names.note(tool.name, untraced=_HANDOFF)
        else:
            names.note(tool.name, inner)
        return
    if not callable(inner) or getattr(inner, TRACED_MARK, False) or _is_handoff(inner):
        return  # declaration only, traced already, or a handoff
    context_name = getattr(tool, "_context_parameter_name", None)
    tool.func = traced_tool_call(
        tool.name, inner, _input_of(inner, context_name), reincarn8, replay=names.replay(tool.name)
    )


def _trace_one(tool: Any, reincarn8: Any, names: RerunNames, apply: bool) -> Any:
    if _is_function_tool(tool):
        _trace_function_tool(tool, reincarn8, names, apply)
        return tool
    if inspect.isfunction(tool) or inspect.ismethod(tool):
        name = tool.__name__
        if not apply:
            if _is_handoff(tool):
                names.note(name, untraced=_HANDOFF)
            else:
                names.note(name, tool)
            return tool
        if _is_handoff(tool) or getattr(tool, TRACED_MARK, False):
            return tool
        return traced_tool_call(name, tool, _input_of(tool), reincarn8, replay=names.replay(name))
    if not apply:
        names.note(getattr(tool, "name", None), untraced="only function tools (@tool, or a plain function) are traced")
    return tool


def _walk(tools: Any, reincarn8: Any, names: RerunNames, apply: bool) -> Any:
    if isinstance(tools, list):
        return [_trace_one(tool, reincarn8, names, apply) for tool in tools]
    if _is_function_tool(tools):
        _trace_function_tool(tools, reincarn8, names, apply)
        return tools
    options = getattr(tools, "default_options", None)
    if isinstance(options, dict):
        for tool in options.get("tools") or ():
            if _is_function_tool(tool):
                _trace_function_tool(tool, reincarn8, names, apply)
            elif not apply:
                names.note(getattr(tool, "name", None), untraced="only function tools are traced")
    return tools


def trace_agent_framework_tools(tools: Any, reincarn8: Any = None, *, rerun: Iterable[str] = ()) -> Any:
    """Records each call of Agent Framework function tools as a "tool" span named after the tool, with the model's
    arguments (by name, without the FunctionInvocationContext a tool may take) as its input. In a replay, a call
    before the replay point is served from the recording, so the function does not run; after it, a call with new
    arguments runs only if the tool is in live_tools.

        agent = Agent(client, "Answer weather questions.",
                      tools=trace_agent_framework_tools([get_weather], reincarn8=r8))
        trace_agent_framework_tools(agent, reincarn8=r8)    # or an Agent, once built

    Given a list: a plain function, sync or async, comes back wrapped (functools.wraps, so Agent Framework reads the
    same schema), and a FunctionTool (from @tool) is traced in place and comes back as it is. Anything else (an MCP
    tool, a hosted tool, a dict) is returned unchanged. Given an Agent, the function tools in its
    default_options["tools"] are traced in place. Handoff tools are never traced. Tracing twice changes nothing.

    rerun names tools, as the model sees them (a FunctionTool's name, a function's __name__), that a replay runs
    again instead of serving: in every replay, before the replay point too, as @r8.span(replay="rerun"). For a tool
    whose work is a change to in-process state, which a served result would not make. A name that matches none of
    the tools, or one that this helper does not trace, raises ValueError before anything is traced."""
    names = RerunNames(rerun, "trace_agent_framework_tools")
    if isinstance(tools, tuple) or (
        not isinstance(tools, (list, str, bytes, dict))
        and not _is_function_tool(tools)
        and not isinstance(getattr(tools, "default_options", None), dict)
        and isinstance(tools, Iterable)
    ):
        tools = list(tools)
    if names.names:
        _walk(tools, reincarn8, names, apply=False)
        names.check()
    return _walk(tools, reincarn8, names, apply=True)
