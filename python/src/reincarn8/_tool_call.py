"""A tool's function, recorded as a "tool" span whose input is chosen by the caller: the twin of the TypeScript
SDK's traceToolExecute, kept internal for now. A framework that passes its own values alongside the model's (LangChain's
injected state, store, runtime and tool_call_id) records only the model's, so a replay matches the call by them alone.
"""

from __future__ import annotations

import functools
import inspect
from collections.abc import Callable
from typing import Any

from ._tracer import StartSpanRequest, Tracer, get_default_tracer

#: Set on a traced function, so it is never traced twice.
TRACED_MARK = "__reincarn8_tool__"

#: What a call's arguments are recorded as: (args, kwargs) -> the span's input.
InputOf = Callable[[tuple[Any, ...], dict[str, Any]], Any]


def _tracer(reincarn8: Any) -> Tracer | None:
    if reincarn8 is None:
        return get_default_tracer()
    tracer = getattr(reincarn8, "tracer", None)
    return tracer if isinstance(tracer, Tracer) else None


def _request(name: str, value: Any) -> StartSpanRequest:
    return StartSpanRequest(name=name, kind="tool", input=(value,), new_trace=False, can_serve=True)


def traced_tool_call(name: str, fn: Callable[..., Any], input_of: InputOf, reincarn8: Any = None) -> Any:
    """fn, each call a "tool" span named `name` with input_of(args, kwargs) as its input. In a replay, a call before
    the replay point is served from the recording; after it, a call with a new input runs only if the tool is in
    live_tools. fn gets every argument unchanged, and its signature, name and annotations show through
    (functools.wraps), so a framework that reads them still sees fn's."""
    if getattr(fn, TRACED_MARK, False):
        return fn

    def start(args: tuple[Any, ...], kwargs: dict[str, Any]) -> tuple[Tracer, StartSpanRequest] | None:
        tracer = _tracer(reincarn8)
        if tracer is None or not tracer.active:
            return None
        try:
            return tracer, _request(name, input_of(args, kwargs))
        except Exception as error:
            tracer.report("internal", f"Could not read the input of tool {name}; the call runs untraced", error)
            return None

    if inspect.iscoroutinefunction(fn):

        @functools.wraps(fn)
        async def traced_async(*args: Any, **kwargs: Any) -> Any:
            started = start(args, kwargs)
            if started is None:
                return await fn(*args, **kwargs)
            tracer, request = started
            return await tracer.run_async(request, fn, *args, **kwargs)

        traced: Any = traced_async
    else:

        @functools.wraps(fn)
        def traced_sync(*args: Any, **kwargs: Any) -> Any:
            started = start(args, kwargs)
            if started is None:
                return fn(*args, **kwargs)
            tracer, request = started
            return tracer.run(request, fn, *args, **kwargs)

        traced = traced_sync
    setattr(traced, TRACED_MARK, True)
    return traced
