"""Agno: agno_tool_hook and raise_agno_error.

Read against agno 3.3.5 (libs/agno/agno/). Agno is not imported.

Models. OpenAIChat, OpenAIResponses and Claude take an SDK client through their public client= and async_client=
fields, and get_client() / get_async_client() return it while it is open: a client wrapped with wrap_openai or
wrap_anthropic (which patch it in place and return it) needs no helper.

Tools. FunctionCall.execute() and aexecute() (tools/function.py) run a tool through the tool_hooks of the Agent (or
the Function) as nested middleware. Agno passes a hook only the parameters it declares, by name (function_name or
name; func, function or function_call; args or arguments; agent, team, run_context), and the hook calls
func(**args) itself. The sync chain skips an async hook; the async chain gives a sync hook an async func and awaits
what the hook returns. So agno_tool_hook's hook is sync: traced_tool_call takes the async path when func is async.

Errors. Agno's run loop catches an exception from the model and returns a run whose status is RunStatus.error and
whose content is the error's text (a stream yields a RunError event instead): raise_agno_error makes it an exception.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ._tool_call import traced_tool_call


def _input_of(_args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
    return dict(kwargs)


def agno_tool_hook(reincarn8: Any = None) -> Callable[..., Any]:
    """An Agno tool hook (Agent(tool_hooks=[agno_tool_hook()])) that records each tool call as a "tool" span named
    after the function, with the model's arguments as its input. In a replay, a call before the replay point is
    served from the recording; after it, a call with a new input runs only if the tool is in live_tools. The hook is
    sync: Agno runs it in sync and async runs alike."""

    def reincarn8_tool_hook(function_name: str, func: Callable[..., Any], args: dict[str, Any] | None) -> Any:
        return traced_tool_call(function_name, func, _input_of, reincarn8)(**(args or {}))

    return reincarn8_tool_hook


class AgnoRunError(RuntimeError):
    """An Agno run that ended with RunStatus.error, or a RunError event of a stream. `run` is what Agno returned."""

    def __init__(self, message: str, run: Any) -> None:
        super().__init__(message)
        self.run = run


def raise_agno_error(run: Any) -> Any:
    """Returns `run` (what Agent.run returned, or an event of a stream) unchanged, or raises AgnoRunError if Agno
    caught an error in it: a run whose status is RunStatus.error, or a RunError event. Agno returns such a run
    normally, with the error's text as its content, so without this a failed run is recorded as a success."""
    status = getattr(run, "status", None)
    failed = getattr(status, "name", None) == "error" or getattr(status, "value", status) == "ERROR"
    if failed or getattr(run, "event", None) == "RunError":
        content = getattr(run, "content", None)
        raise AgnoRunError(str(content) if content else "the Agno run failed", run)
    return run
