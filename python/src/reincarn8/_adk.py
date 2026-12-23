"""Google ADK: trace_adk_tools.

Read against google-adk 2.17.1 (src/google/adk/). ADK is not imported.

Models. OpenAILlm (google.adk.integrations.openai) and AnthropicLlm (google.adk.models.anthropic_llm) take an async
SDK client through their client= field and use it as given: a client wrapped with wrap_openai or wrap_anthropic
(which patch it in place) needs no helper.

Tools. LlmAgent(tools=[fn]) makes each plain function a FunctionTool (agents/llm_agent.py), which builds the
function's declaration from inspect.signature and its type hints (both see through functools.wraps) and calls it
with the model's arguments as keyword arguments, awaiting it if it is a coroutine function (tools/function_tool.py).
ADK also passes its context to a parameter named tool_context, or one annotated with ToolContext, CallbackContext
or Context (one class in ADK), and in live mode its LiveRequestQueue to a parameter named input_stream
(FunctionTool._ignore_params): those arguments are left out of the recorded input, which is the model's arguments
only.
"""

from __future__ import annotations

import inspect
import re
from collections.abc import Callable, Iterable
from typing import Any

from ._tool_call import TRACED_MARK, RerunNames, traced_tool_call

# An annotation naming ADK's context: ToolContext, CallbackContext or Context (ADK's names for one class), as a class
# or as text (from __future__ annotations).
_CONTEXT = re.compile(r"\b(?:Tool|Callback)?Context\b")
# Parameters ADK fills in itself, by name: its context, and the live request queue of a streaming tool.
_INJECTED = ("tool_context", "input_stream")


def _is_context(parameter: inspect.Parameter) -> bool:
    if parameter.name in _INJECTED:
        return True
    annotation = parameter.annotation
    if annotation is inspect.Parameter.empty:
        return False
    text = annotation if isinstance(annotation, str) else getattr(annotation, "__name__", None) or repr(annotation)
    return bool(_CONTEXT.search(text))


def _input_of(fn: Callable[..., Any]) -> Callable[[tuple[Any, ...], dict[str, Any]], dict[str, Any]]:
    """The input of a call of fn: its arguments by name, without ADK's context."""
    try:
        signature: inspect.Signature | None = inspect.signature(fn)
    except (TypeError, ValueError):
        signature = None
    context = set() if signature is None else {
        name for name, parameter in signature.parameters.items() if _is_context(parameter)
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
        return {name: value for name, value in arguments.items() if name not in context and name not in _INJECTED}

    return input_of


def trace_adk_tools(tools: Iterable[Any], reincarn8: Any = None, *, rerun: Iterable[str] = ()) -> list[Any]:
    """Records each call of ADK function tools as a "tool" span named after the function, with the model's
    arguments (by name, without what ADK passes itself: its context and input_stream) as its input. In a replay,
    a call before the replay point is served from the recording, so the function does not run; after it, a call
    with new arguments runs only if the tool is in live_tools.

        agent = LlmAgent(..., tools=trace_adk_tools([get_weather], reincarn8=r8))

    Plain functions, sync or async, are wrapped (functools.wraps, so ADK reads the same declaration); anything else,
    such as a FunctionTool, a BaseTool or a toolset, is returned unchanged: wrap a function before building a
    FunctionTool from it. Returns a new list; wrapping twice changes nothing.

    rerun names tools, as the model sees them (the function's __name__, which ADK names its tool after), that a
    replay runs again instead of serving: in every replay, before the replay point too, as
    @r8.span(replay="rerun"). For a tool whose work is a change to tool_context.state, which a served result would
    not make. A name that matches none of the functions, or names a tool this helper leaves as it is, raises
    ValueError before anything is wrapped."""
    names = RerunNames(rerun, "trace_adk_tools")
    tools = list(tools)
    for tool in tools:
        if inspect.isfunction(tool) or inspect.ismethod(tool):
            names.note(tool.__name__, tool)
        else:
            names.note(
                getattr(tool, "name", None),
                untraced="only plain functions are wrapped: wrap the function before building a FunctionTool from it",
            )
    names.check()
    traced = []
    for tool in tools:
        if (inspect.isfunction(tool) or inspect.ismethod(tool)) and not getattr(tool, TRACED_MARK, False):
            name = tool.__name__
            traced.append(traced_tool_call(name, tool, _input_of(tool), reincarn8, replay=names.replay(name)))
        else:
            traced.append(tool)
    return traced
