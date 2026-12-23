"""CrewAI: wrap_crewai_llm and trace_crewai_tools.

Read against crewai 1.15.54 (lib/crewai/src/crewai/). CrewAI is not imported.

Models. LLM("openai/...") and LLM("anthropic/...") are native classes (llms/providers/openai/completion.py,
llms/providers/anthropic/completion.py) that call the provider's SDK client, built in _init_clients and kept in the
private attributes _client and _async_client; _get_sync_client() and _get_async_client() return them. There is no
public way to pass a client in, so wrap_crewai_llm wraps CrewAI's own clients in place (keeping their base_url,
API key and interceptor) with wrap_openai or wrap_anthropic. An LLM that goes through LiteLLM has no such client and
is refused.

Tools. BaseTool.run validates the model's arguments with args_schema and calls _run(**arguments) (tools/base_tool.py);
a Tool made by @tool calls its func(**arguments) instead. Both the native function-calling path
(utilities/agent_utils.py) and the ReAct path (tools/tool_usage.py, through to_structured_tool, whose func is the
tool's _run) end there, so wrapping _run (and an overridden _arun) or func records each call once, with the
validated arguments as its input.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any

from ._tool_call import traced_tool_call
from .llm import wrap_anthropic, wrap_openai


def _wrapper_for(client: Any) -> Any:
    """wrap_openai or wrap_anthropic, by the module of the client's class; None for any other client."""
    module = type(client).__module__ or ""
    if module == "openai" or module.startswith("openai."):
        return wrap_openai
    if module == "anthropic" or module.startswith("anthropic."):
        return wrap_anthropic
    return None


def _set(target: Any, name: str, value: Any) -> None:
    try:
        setattr(target, name, value)
    except Exception:
        # A pydantic model may refuse an attribute it does not declare.
        object.__setattr__(target, name, value)


def wrap_crewai_llm(llm: Any, reincarn8: Any = None) -> Any:
    """Records the model calls of a CrewAI LLM as llm spans, and replays them: wraps the OpenAI or Anthropic client
    CrewAI itself built for it (sync and async), so its base_url, API key and interceptor stay. Use it on a native
    CrewAI LLM, such as LLM("openai/gpt-4.1") or LLM("anthropic/claude-sonnet-4-5"); one that goes through LiteLLM
    is refused with a TypeError. Returns the same LLM.

        llm = wrap_crewai_llm(LLM("openai/gpt-4.1"), reincarn8=r8)
        tools = trace_crewai_tools([GetWeather()], reincarn8=r8)
        agent = Agent(role=..., goal=..., backstory=..., llm=llm, tools=tools)

    It reads CrewAI's private _get_sync_client() and _get_async_client() (checked against crewai 1.15.54): if a
    CrewAI release renames them, this raises a TypeError rather than recording nothing."""
    get_sync = getattr(llm, "_get_sync_client", None)
    if not callable(get_sync):
        raise TypeError(
            "wrap_crewai_llm: the LLM has no _get_sync_client(). It needs a native CrewAI LLM such as "
            "LLM('openai/gpt-4.1') or LLM('anthropic/claude-sonnet-4-5') (checked against crewai 1.15.54); "
            "one that goes through LiteLLM is not supported"
        )
    wrapped = 0
    for getter, attribute in (("_get_sync_client", "_client"), ("_get_async_client", "_async_client")):
        get = getattr(llm, getter, None)
        if not callable(get):
            continue
        client = get()
        if client is None:
            continue
        wrap = _wrapper_for(client)
        if wrap is None:
            raise TypeError(
                f"wrap_crewai_llm: the LLM's client is a {type(client).__module__}.{type(client).__name__}, "
                "not an OpenAI or Anthropic client; only CrewAI's native OpenAI and Anthropic LLMs are supported"
            )
        # The wrappers patch the client in place; set it back too, in case the getter builds a new one each time.
        _set(llm, attribute, wrap(client, reincarn8))
        wrapped += 1
    if wrapped == 0:
        raise TypeError("wrap_crewai_llm: the LLM returned no client to wrap")
    return llm


def _is_crewai_tool(tool: Any) -> bool:
    return any(
        cls.__name__ == "BaseTool" and (cls.__module__ or "").startswith("crewai") for cls in type(tool).__mro__
    )


def _overridden(tool: Any, method: str) -> bool:
    """Whether the tool's class defines `method` itself, rather than inheriting BaseTool's: BaseTool's own _arun
    (crewai 1.15.54) only raises NotImplementedError: a tool that runs asynchronously overrides it."""
    for cls in type(tool).__mro__:
        if method in vars(cls):
            return not (cls.__name__ == "BaseTool" and (cls.__module__ or "").startswith("crewai"))
    return False


def _input_of(args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
    return [*args, dict(kwargs)] if args else dict(kwargs)


def trace_crewai_tools(tools: Iterable[Any], reincarn8: Any = None) -> list[Any]:
    """Records each call of CrewAI tools as a "tool" span named after the tool, with the arguments the model gave
    (after CrewAI validated them with the tool's args_schema) as its input. In a replay, a call before the replay
    point is served from the recording; after it, a call with new arguments runs only if the tool is in live_tools.
    A BaseTool subclass has its _run (and its _arun, if it defines one) wrapped; a Tool made by @tool, its func.
    The tools are changed in place and returned; anything that is not a CrewAI tool is returned unchanged.

        tools = trace_crewai_tools([GetWeather(), search], reincarn8=r8)

    A refused tool (ReplayBlockedError) is handed back to the model as a tool error by CrewAI's native function
    calling, and the run goes on: see docs/CREWAI.md."""
    traced = []
    for tool in tools:
        name = getattr(tool, "name", None)
        if not _is_crewai_tool(tool) or not isinstance(name, str) or not name:
            traced.append(tool)
            continue
        func = getattr(tool, "func", None)
        if callable(func):
            _set(tool, "func", traced_tool_call(name, func, _input_of, reincarn8))
        else:
            for method in ("_run", "_arun"):
                bound = getattr(tool, method, None)
                if callable(bound) and _overridden(tool, method):
                    _set(tool, method, traced_tool_call(name, bound, _input_of, reincarn8))
        traced.append(tool)
    return traced
