"""A tool's function, recorded as a "tool" span whose input is chosen by the caller: the twin of the TypeScript
SDK's traceToolExecute, kept internal for now. A framework that passes its own values alongside the model's (LangChain's
injected state, store, runtime and tool_call_id) records only the model's, so a replay matches the call by them alone.
"""

from __future__ import annotations

import functools
import inspect
from collections.abc import Callable, Iterable
from typing import Any

from ._tracer import TRACED_MARK, StartSpanRequest, Tracer, get_default_tracer

__all__ = ["REPLAY_MARK", "TRACED_MARK", "InputOf", "RerunNames", "traced_tool_call"]

#: What a call's arguments are recorded as: (args, kwargs) -> the span's input.
InputOf = Callable[[tuple[Any, ...], dict[str, Any]], Any]

#: Set on a function traced_tool_call traced with a replay choice ("rerun"), so tracing it again with the same
#: choice is not mistaken for asking a function traced without it to rerun.
REPLAY_MARK = "__reincarn8_replay__"


class RerunNames:
    """The rerun= of a trace_*_tools helper: the names of tools a replay runs again instead of serving. The helper
    walks its tools twice: first with note() for each, which raises on a name it can't honour, then check(), which
    raises on a name that matched no tool; only then does it trace, with replay(name). So a mistake raises before
    any tool is changed in place."""

    def __init__(self, rerun: Iterable[str], helper: str) -> None:
        if isinstance(rerun, (str, bytes)):
            raise TypeError(f"{helper}: rerun takes a list of tool names, such as rerun=[{rerun!r}], not a string")
        names = list(rerun)
        for name in names:
            if not isinstance(name, str):
                raise TypeError(f"{helper}: rerun takes tool names (strings), not {name!r}")
        self.names = frozenset(names)
        self.helper = helper
        self.seen: list[str] = []

    def note(self, name: Any, fn: Any = None, untraced: str | None = None) -> None:
        """A tool the helper met, named as the model sees it: fn is the function it would trace, untraced why it
        leaves the tool as it is."""
        if not isinstance(name, str):
            return
        self.seen.append(name)
        if name not in self.names:
            return
        if untraced is not None:
            raise ValueError(f"{self.helper}: rerun names {name!r}, which it does not trace: {untraced}")
        if fn is not None and getattr(fn, TRACED_MARK, False) and getattr(fn, REPLAY_MARK, None) != "rerun":
            raise ValueError(
                f"{self.helper}: rerun names {name!r}, whose function is traced already (r8.wrap, @r8.span or an "
                "earlier call without rerun), so it is left as it is: set replay='rerun' where it was traced, as "
                "in r8.wrap(fn, kind='tool', replay='rerun'), and leave it out of rerun"
            )

    def check(self) -> None:
        unknown = sorted(self.names - set(self.seen))
        if unknown:
            known = ", ".join(repr(name) for name in dict.fromkeys(self.seen)) or "none"
            raise ValueError(
                f"{self.helper}: rerun names {', '.join(repr(name) for name in unknown)}, which matches none of its "
                f"tools. Their names, as the model sees them: {known}"
            )

    def replay(self, name: str) -> str | None:
        return "rerun" if name in self.names else None


def _tracer(reincarn8: Any) -> Tracer | None:
    if reincarn8 is None:
        return get_default_tracer()
    tracer = getattr(reincarn8, "tracer", None)
    return tracer if isinstance(tracer, Tracer) else None


def _request(name: str, value: Any, replay: str | None) -> StartSpanRequest:
    return StartSpanRequest(name=name, kind="tool", input=(value,), new_trace=False, replay=replay, can_serve=True)


def traced_tool_call(
    name: str, fn: Callable[..., Any], input_of: InputOf, reincarn8: Any = None, *, replay: str | None = None
) -> Any:
    """fn, each call a "tool" span named `name` with input_of(args, kwargs) as its input. In a replay, a call before
    the replay point is served from the recording; after it, a call with a new input runs only if the tool is in
    live_tools. With replay="rerun", as @r8.span(replay="rerun"), it runs in every replay instead, before the replay
    point too. fn gets every argument unchanged, and its signature, name and annotations show through
    (functools.wraps), so a framework that reads them still sees fn's."""
    if getattr(fn, TRACED_MARK, False):
        return fn

    def start(args: tuple[Any, ...], kwargs: dict[str, Any]) -> tuple[Tracer, StartSpanRequest] | None:
        tracer = _tracer(reincarn8)
        if tracer is None or not tracer.active:
            return None
        try:
            return tracer, _request(name, input_of(args, kwargs), replay)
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
    if replay is not None:
        setattr(traced, REPLAY_MARK, replay)
    return traced
