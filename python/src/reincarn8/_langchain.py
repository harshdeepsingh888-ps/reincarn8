"""LangChain and LangGraph tools: trace_langchain_tools.

In langchain-core 1.9.6 (tools/base.py, BaseTool.run; tools/structured.py, StructuredTool._run), a StructuredTool's
function gets the model's arguments and, as keyword arguments too, every value LangChain or LangGraph injects:
InjectedState, InjectedStore, ToolRuntime, InjectedToolCallId, a RunnableConfig parameter, callbacks. Those change on
every run, so a tool span that recorded them would never match in a replay. tool.tool_call_schema is the schema the
model sees, without them: only its fields are recorded.

LangChain is not imported: a StructuredTool is known by its class name, and read through func, coroutine, name,
tool_call_schema and model_copy.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from ._tool_call import traced_tool_call


def _is_structured_tool(tool: Any) -> bool:
    return any(cls.__name__ == "StructuredTool" for cls in type(tool).__mro__)


def _model_fields(tool: Any) -> frozenset[str] | None:
    """The argument names the model sees: tool_call_schema's fields, from a pydantic model (v2 or v1) or a JSON
    schema. None when they cannot be read."""
    schema = getattr(tool, "tool_call_schema", None)
    if isinstance(schema, Mapping):
        properties = schema.get("properties")
        return frozenset(properties) if isinstance(properties, Mapping) else frozenset()
    for attribute in ("model_fields", "__fields__"):
        fields = getattr(schema, attribute, None)
        if isinstance(fields, Mapping):
            return frozenset(fields)
    return None


def _traced_copy(tool: Any, reincarn8: Any) -> Any:
    fields = _model_fields(tool)
    name = getattr(tool, "name", None)
    if fields is None or not isinstance(name, str):
        return tool

    def input_of(args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
        recorded = {key: value for key, value in kwargs.items() if key in fields}
        return [*args, recorded] if args else recorded

    update = {
        attribute: traced_tool_call(name, fn, input_of, reincarn8)
        for attribute in ("func", "coroutine")
        if callable(fn := getattr(tool, attribute, None))
    }
    return tool.model_copy(update=update) if update else tool


def trace_langchain_tools(tools: Iterable[Any], reincarn8: Any = None) -> list[Any]:
    """Copies of LangChain StructuredTools (what @tool and StructuredTool.from_function make) whose calls are
    recorded as "tool" spans named after the tool, with only the arguments the model gave as the span's input:
    values LangChain or LangGraph injects (InjectedState, InjectedStore, ToolRuntime, InjectedToolCallId, config,
    callbacks) reach the function but are not recorded, so a replay matches each call by the model's arguments. In a
    replay, a call before the replay point is served from the recording; after it, a call with new arguments runs
    only if the tool is in live_tools. Sync and async functions both work.

    Other tools (BaseTool subclasses with their own _run, and anything else) are returned unchanged: wrap their work
    with r8.wrap(kind="tool") inside _run. The tools passed in are not changed.

        tools = trace_langchain_tools([get_weather, search], reincarn8=r8)
        graph = create_react_agent(model, tools)
    """
    return [_traced_copy(tool, reincarn8) if _is_structured_tool(tool) else tool for tool in tools]
