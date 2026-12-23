"""Pydantic AI: trace_pydantic_ai_tools.

Read against pydantic-ai-slim 2.84.0 (pydantic_ai/). Pydantic AI is imported only when the capability is built.

Models. Pydantic AI calls the provider SDKs' clients, which an application can pass in:
OpenAIProvider(openai_client=...) and AnthropicProvider(anthropic_client=...). Wrapped with wrap_openai or
wrap_anthropic, their calls are recorded and served like any other (see docs/PYDANTIC_AI.md).

Tools. A capability's wrap_tool_execute(ctx, *, call, tool_def, args, handler) runs around each function tool call,
after Pydantic AI validated the model's arguments (args is a dict of them) and before the tool runs; handler(args)
runs the tool (tool_manager.py, _execute_with_hooks). Output tools are internal and do not reach it. Returning without
calling handler skips the tool, so a served call never runs it. ToolFailed and ModelRetry raised from the hook are
turned into a failed tool result the model sees, as when the tool raises them; any other exception fails the run.
"""

from __future__ import annotations

from typing import Any

from ._replay_session import RecordedCallError, ReplayBlockedError
from ._tool_call import traced_tool_call

ON_BLOCKED = ("raise", "tell_model")

_capability_class: Any = None


def _input_of(args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
    return args[0]


def _build_capability_class() -> Any:
    from pydantic_ai.capabilities import AbstractCapability
    from pydantic_ai.exceptions import ModelRetry, ToolFailed

    # Pydantic AI's exceptions that hand a tool failure to the model. Replayed, they are raised as themselves, so the
    # model sees the same failed tool result it saw live.
    model_visible = {"ToolFailed": ToolFailed, "ModelRetry": ModelRetry}

    class Reincarn8Tools(AbstractCapability[Any]):
        """Records each function tool call as a "tool" span: see trace_pydantic_ai_tools."""

        id = "reincarn8_tools"

        def __init__(self, reincarn8: Any, on_blocked: str) -> None:
            self._reincarn8 = reincarn8
            self._on_blocked = on_blocked

        async def wrap_tool_execute(self, ctx: Any, *, call: Any, tool_def: Any, args: Any, handler: Any) -> Any:
            async def execute(arguments: Any) -> Any:
                return await handler(arguments)

            traced = traced_tool_call(tool_def.name, execute, _input_of, self._reincarn8)
            try:
                return await traced(args)
            except ReplayBlockedError as error:
                if self._on_blocked == "tell_model":
                    raise ToolFailed(str(error)) from error
                raise
            except RecordedCallError as error:
                visible = model_visible.get(error.recorded_type or "")
                if visible is not None:
                    raise visible(str(error)) from error
                raise

    return Reincarn8Tools


def trace_pydantic_ai_tools(reincarn8: Any = None, on_blocked: str = "raise") -> Any:
    """A Pydantic AI capability that records each function tool call as a "tool" span named after the tool, with the
    arguments the model gave (after Pydantic AI validated them) as its input:

        agent = Agent(model, tools=[get_weather], capabilities=[trace_pydantic_ai_tools(reincarn8=r8)])

    In a replay, a call before the replay point is served from the recording and the tool does not run; after it, a
    call with new arguments runs only if the tool is in live_tools. A tool that raised ToolFailed or ModelRetry live
    raises it again when served, so the model sees the same failed tool result.

    on_blocked says what a refused call (ReplayBlockedError) does: "raise" (the default) fails the run, as any tool
    exception does in Pydantic AI; "tell_model" hands the refusal to the model as a failed tool result (ToolFailed),
    and the run goes on. Needs pydantic-ai, which is not a dependency of reincarn8."""
    if on_blocked not in ON_BLOCKED:
        raise ValueError(f"on_blocked must be one of {', '.join(ON_BLOCKED)}, not {on_blocked!r}")
    global _capability_class
    if _capability_class is None:
        try:
            _capability_class = _build_capability_class()
        except ImportError as error:
            raise ImportError("trace_pydantic_ai_tools needs pydantic-ai: pip install pydantic-ai-slim") from error
    return _capability_class(reincarn8, on_blocked)
