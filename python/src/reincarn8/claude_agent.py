"""Records a Claude Agent SDK run from the messages it streams.

    from contextlib import aclosing
    from claude_agent_sdk import query
    from reincarn8 import trace_claude_agent

    async with aclosing(trace_claude_agent(query(prompt=..., options=...), name="my-agent", reincarn8=r8)) as messages:
        async for message in messages:
            ...

Every message is passed through unchanged. The agent loop runs inside the Claude Code CLI, which the SDK
starts as a subprocess, so the run is recorded from what the SDK streams back rather than from the calls
themselves. Messages are read by duck typing, with no import of claude_agent_sdk: the Python SDK's message
dataclasses are told apart by class name, and dict messages (the CLI's JSON, which the TypeScript SDK
hands over as is) by their "type".

Written against claude-agent-sdk-python 8ef4c7ce82db1ae0b3dd26178c5fcdc32a01a57b (v0.2.203):
src/claude_agent_sdk/types.py (AssistantMessage, UserMessage, ResultMessage and the content blocks)
and src/claude_agent_sdk/_internal/message_parser.py.

The spans:
- one agent span for the run. It takes the result message's is_error as its status and `result` as
  its output. It carries the SDK's own figures as attributes (claude_agent.*): total_cost_usd, num_turns,
  duration_ms, session_id and the per-model model_usage. It sends no costUsd: the server prices each llm
  span as it does a wrap_anthropic call, and a reported total on the root as well would count the run twice.
- one llm span per model message. The CLI streams one frame per content block, all with the same
  message id, so frames are grouped by (parent_tool_use_id, message id). Their usage is merged, later
  values winning, never summed.
- one tool span per tool_use block, ended by the tool_result with the same id (is_error gives an
  error status). Its output is the content the model was shown; the SDK's own tool_use_result is in
  the claude_agent.tool_use_result attribute.
- a subagent's messages (parent_tool_use_id set to the id of the Agent tool call
  that started it) nest under that tool span.

Times are message arrival times. An llm span starts when the previous message in its chain arrived (the
request was sent at some point after it: an approximation) and ends when its last frame arrived.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass, field
from typing import Any

from ._serialize import safe_getattr
from ._tracer import RecordingSpan, StartSpanRequest, Tracer, get_default_tracer
from .llm._anthropic import _merge_usage, _record_input_usage, _record_message_fields, _record_stop_reason
from .llm._common import as_record, read_number

#: Where the docs explain what a Claude Agent SDK recording can and cannot do.
DOCS_URL = "https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/python/README.md#claude-agent-sdk"

TOOL_USE_ID_ATTRIBUTE = "claude_agent.tool_use_id"
#: The SDK's own result for a tool (UserMessage.tool_use_result), next to the content the model was shown.
TOOL_USE_RESULT_ATTRIBUTE = "claude_agent.tool_use_result"
#: The result message's figures, as the SDK reported them, on the agent span.
RESULT_ATTRIBUTES = (
    ("total_cost_usd", "claude_agent.total_cost_usd"),
    ("num_turns", "claude_agent.num_turns"),
    ("duration_ms", "claude_agent.duration_ms"),
    ("duration_api_ms", "claude_agent.duration_api_ms"),
    ("session_id", "claude_agent.session_id"),
    ("subtype", "claude_agent.result_subtype"),
    ("stop_reason", "claude_agent.stop_reason"),
)

#: The Python SDK's message and block classes, and the "type" each has in the CLI's JSON.
_MESSAGE_TYPES = {"AssistantMessage": "assistant", "UserMessage": "user", "ResultMessage": "result"}
_BLOCK_TYPES = {
    "TextBlock": "text",
    "ThinkingBlock": "thinking",
    "ToolUseBlock": "tool_use",
    "ToolResultBlock": "tool_result",
    "ServerToolUseBlock": "server_tool_use",
    "ServerToolResultBlock": "server_tool_result",
}


class ClaudeAgentReplayError(Exception):
    """Raised when trace_claude_agent runs inside r8.replay or a cassette test."""


class ClaudeAgentToolError(Exception):
    """The error recorded on a tool span whose tool_result has is_error set."""


class ClaudeAgentRunError(Exception):
    """The error recorded on the agent span when the result message has is_error set."""


class ClaudeAgentStreamError(Exception):
    """The error recorded on spans still open when the message stream ended early."""


def _field(value: Any, key: str) -> Any:
    if isinstance(value, Mapping):
        return value.get(key)
    return safe_getattr(value, key)


def _message_type(message: Any) -> str | None:
    if isinstance(message, Mapping):
        kind = message.get("type")
        return kind if isinstance(kind, str) else None
    return _MESSAGE_TYPES.get(type(message).__name__)


def _block(block: Any) -> dict[str, Any]:
    """A content block as the JSON it came from: the fields a span records."""
    if isinstance(block, Mapping):
        return dict(block)
    kind = _BLOCK_TYPES.get(type(block).__name__, type(block).__name__)
    out: dict[str, Any] = {"type": kind}
    for key in ("text", "thinking", "id", "name", "input", "tool_use_id", "content", "is_error"):
        value = safe_getattr(block, key)
        if value is not None:
            out[key] = value
    return out


def _payload(message: Any) -> Any:
    """Where an assistant or user message keeps its content: the message itself, or its "message"."""
    return message.get("message") if isinstance(message, Mapping) else message


def _blocks(message: Any) -> list[dict[str, Any]]:
    content = _field(_payload(message), "content")
    return [_block(block) for block in content] if isinstance(content, list) else []


def _result_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        texts = [item.get("text") for item in content if isinstance(item, Mapping)]
        return "\n".join(text for text in texts if isinstance(text, str))
    return "the tool reported an error"


def _llm_block(block: dict[str, Any]) -> dict[str, Any]:
    # A thinking block's signature is an opaque token for the API: not worth storing.
    return {key: value for key, value in block.items() if key != "signature"}


@dataclass
class _Call:
    """An llm span in progress: one model message, built from its frames."""

    span: RecordingSpan
    message_id: str | None
    last_frame_ms: float
    usage: dict[str, Any] | None = None
    blocks: list[dict[str, Any]] = field(default_factory=list)
    error: str | None = None


@dataclass
class _Chain:
    """The messages of the main agent (key None) or of one subagent (key: the id of the Agent tool call
    that started it)."""

    parent: RecordingSpan
    last_arrival_ms: float
    call: _Call | None = None


@dataclass
class _Tool:
    span: RecordingSpan
    chain: str | None


class _Recorder:
    def __init__(self, tracer: Tracer, root: RecordingSpan) -> None:
        self.tracer = tracer
        self.root = root
        self.chains: dict[str | None, _Chain] = {None: _Chain(root, root.start_monotonic_ms)}
        self.tools: dict[str, _Tool] = {}
        self.result: Any = None

    # -- span placement --------------------------------------------------------------------------

    def _child(self, parent: RecordingSpan, request: StartSpanRequest, start_ms: float) -> RecordingSpan | None:
        # start_span takes its parent from the active context: set it only for this call, with no
        # yield in between, so the consumer's context is never changed.
        token = self.tracer.activate(parent)
        try:
            span = self.tracer.start_span(request)
        finally:
            self.tracer.deactivate(token)
        if span is not None:
            trace = span.context.trace
            span.start_monotonic_ms = start_ms
            span.start_wall_ms = trace.wall_anchor_ms + (start_ms - trace.monotonic_anchor_ms)
        return span

    def _end(
        self, span: RecordingSpan, end_ms: float, ok: bool, value: Any = None, error: BaseException | None = None
    ) -> None:
        # RecordingSpan.end() measures the duration up to now. Moving the start reference forward by
        # the time since end_ms makes the recorded duration stop at end_ms; the exported start time
        # comes from start_wall_ms, which stays where it is.
        span.start_monotonic_ms += max(0.0, self.tracer.monotonic_ms() - end_ms)
        span.end(ok, value, error)

    # -- messages --------------------------------------------------------------------------------

    def _chain(self, key: str | None, now: float) -> _Chain:
        chain = self.chains.get(key)
        if chain is None:
            tool = self.tools.get(key) if key is not None else None
            parent = tool.span if tool is not None else self.root
            start = tool.span.start_monotonic_ms if tool is not None else now
            chain = self.chains[key] = _Chain(parent, start)
        return chain

    def add(self, message: Any) -> None:
        kind = _message_type(message)
        now = self.tracer.monotonic_ms()
        if kind == "assistant":
            self._assistant(message, now)
        elif kind == "user":
            self._user(message, now)
        elif kind == "result":
            self._result(message, now)

    def _assistant(self, message: Any, now: float) -> None:
        payload = _payload(message)
        parent_id = _field(message, "parent_tool_use_id")
        chain = self._chain(parent_id if isinstance(parent_id, str) else None, now)
        message_id = _field(message, "message_id") if not isinstance(message, Mapping) else _field(payload, "id")
        message_id = message_id if isinstance(message_id, str) else None
        call = chain.call
        if call is not None and (message_id is None or call.message_id != message_id):
            self._close_call(chain)
            call = None
        if call is None:
            model = _field(payload, "model")
            span = self._child(
                chain.parent,
                StartSpanRequest(name=f"chat {model}" if isinstance(model, str) else "chat", kind="llm"),
                chain.last_arrival_ms,
            )
            if span is None:
                return
            span.set_model(model, "anthropic")
            call = chain.call = _Call(span, message_id, now)
        call.last_frame_ms = now
        chain.last_arrival_ms = now
        usage = as_record(_field(payload, "usage"))
        if usage is not None:
            call.usage = _merge_usage(call.usage, usage)
        error = _field(message, "error")
        if error is not None:
            call.error = str(error)
        stop_reason = _field(payload, "stop_reason")
        if isinstance(stop_reason, str):
            _record_stop_reason(call.span, stop_reason)
        if message_id is not None:
            _record_message_fields(call.span, {"id": message_id})
        for block in _blocks(message):
            call.blocks.append(_llm_block(block))
            if block.get("type") == "tool_use" and isinstance(block.get("id"), str):
                name = block.get("name")
                tool = self._child(
                    chain.parent,
                    StartSpanRequest(
                        name=name if isinstance(name, str) else "tool", kind="tool", input=(block.get("input"),)
                    ),
                    now,
                )
                if tool is not None:
                    tool.set_sdk_attribute(TOOL_USE_ID_ATTRIBUTE, block["id"])
                    self.tools[block["id"]] = _Tool(tool, chain=parent_id if isinstance(parent_id, str) else None)

    def _close_call(self, chain: _Chain) -> None:
        call = chain.call
        if call is None:
            return
        chain.call = None
        usage = call.usage or {}
        _record_input_usage(call.span, usage)
        output_tokens = read_number(usage, "output_tokens")
        if output_tokens is not None:
            call.span.set_usage(output_tokens=output_tokens)
        value = {"role": "assistant", "content": call.blocks}
        if call.error is not None:
            call.span.set_output(value)
            self._end(call.span, call.last_frame_ms, False, error=ClaudeAgentRunError(call.error))
        else:
            self._end(call.span, call.last_frame_ms, True, value)

    def _user(self, message: Any, now: float) -> None:
        parent_id = _field(message, "parent_tool_use_id")
        chain = self._chain(parent_id if isinstance(parent_id, str) else None, now)
        # The model message stays open: a parallel tool's result can arrive before its later frames.
        # It closes on the next message id, the result, or the end of the run, at its last frame.
        chain.last_arrival_ms = now
        results = [block for block in _blocks(message) if block.get("type") == "tool_result"]
        own_result = _field(message, "tool_use_result")
        for block in results:
            tool_id = block.get("tool_use_id")
            tool = self.tools.pop(tool_id, None) if isinstance(tool_id, str) else None
            if tool is None:
                continue
            self._close_chain(tool_id, now, None)
            content = block.get("content")
            # The output is what the model was shown: the CLI streams no llm input, so this is the only
            # place it is recorded, and what the next call read. The SDK's own result, when it is this
            # tool's, goes in an attribute (serialized and truncated with the span's other attributes).
            if own_result is not None and len(results) == 1:
                tool.span.attributes[TOOL_USE_RESULT_ATTRIBUTE] = own_result
            if block.get("is_error") is True:
                tool.span.set_output(content)
                self._end(tool.span, now, False, error=ClaudeAgentToolError(_result_text(content)))
            else:
                self._end(tool.span, now, True, content)

    def _close_chain(self, key: str | None, now: float, cause: BaseException | None) -> None:
        """Ends what is still open in a chain: its model message, and its tools and their subagents."""
        chain = self.chains.pop(key, None) if key is not None else self.chains.get(None)
        if chain is not None:
            self._close_call(chain)
        for tool_id, tool in list(self.tools.items()):
            if tool.chain == key:
                del self.tools[tool_id]
                self._close_chain(tool_id, now, cause)
                failure = cause or ClaudeAgentStreamError("the run ended before this tool's result arrived")
                self._end(tool.span, now, False, error=failure)

    def _result(self, message: Any, now: float) -> None:
        self.result = message
        self._close_call(self._chain(None, now))
        for key, attribute in RESULT_ATTRIBUTES:
            value = _field(message, key)
            if value is not None:
                self.root.set_sdk_attribute(attribute, value)
        model_usage = _field(message, "model_usage")
        if model_usage is None and isinstance(message, Mapping):
            model_usage = message.get("modelUsage")
        if isinstance(model_usage, Mapping):
            self.root.set_sdk_attribute("claude_agent.model_usage", model_usage)

    def finish(self, cause: BaseException | None) -> None:
        """Ends every open span, then the agent span. cause: why the stream stopped early, if it did."""
        now = self.tracer.monotonic_ms()
        for key in [key for key in self.chains if key is not None]:
            if key in self.chains:
                self._close_chain(key, now, cause)
        self._close_chain(None, now, cause)
        result = self.result
        if result is None:
            failure = cause or ClaudeAgentStreamError("the message stream ended without a result message")
            self.root.end(False, error=failure)
            return
        value = _field(result, "result")
        if _field(result, "is_error") is True:
            errors = _field(result, "errors")
            detail = "; ".join(str(e) for e in errors) if isinstance(errors, list) and errors else None
            subtype = _field(result, "subtype")
            self.root.set_output(value)
            self.root.end(False, error=ClaudeAgentRunError(detail or f"the run failed ({subtype})"))
        elif cause is not None and not isinstance(cause, ClaudeAgentStreamError):
            self.root.set_output(value)
            self.root.end(False, error=cause)
        else:
            self.root.end(True, value)


def _resolve_tracer(reincarn8: Any) -> Tracer | None:
    if reincarn8 is None:
        return get_default_tracer()
    tracer = safe_getattr(reincarn8, "tracer")
    return tracer if isinstance(tracer, Tracer) else None


def _in_replay(tracer: Tracer) -> bool:
    if tracer.active_replays <= 0:
        return False
    context = tracer.storage.get()
    if context is not None:
        return context.trace.replay is not None
    return tracer.replay_scope.get() is not None


async def _close(messages: Any) -> None:
    close = getattr(messages, "aclose", None)
    if callable(close):
        await close()


async def trace_claude_agent(
    messages: Any, name: str = "claude-agent", *, input: Any = None, reincarn8: Any = None
) -> AsyncIterator[Any]:
    """Passes the messages of a Claude Agent SDK run through unchanged, recording the run as it goes.

    messages: what claude_agent_sdk.query() returns, or ClaudeSDKClient.receive_response().
    name: the agent span's name. input: recorded as the agent span's input (such as the prompt).
    reincarn8: the Reincarn8 to record with (default: the default instance).

    Close it when you stop early: `break` leaves an async generator suspended until it is garbage
    collected, so use contextlib.aclosing. Spans still open then end with a ClaudeAgentStreamError.
    Raises ClaudeAgentReplayError inside r8.replay or a cassette test: the run happens in the Claude Code
    CLI, where a replay cannot serve its calls.
    """
    tracer = _resolve_tracer(reincarn8)
    if tracer is not None and _in_replay(tracer):
        await _close(messages)
        raise ClaudeAgentReplayError(
            "A Claude Agent SDK run cannot be replayed: its model and tool calls happen inside the Claude "
            f"Code CLI, out of the replay's reach. See {DOCS_URL}"
        )
    root = None
    if tracer is not None:
        root = tracer.start_span(
            StartSpanRequest(name=name, kind="agent", input=(input,) if input is not None else None)
        )
    recorder = _Recorder(tracer, root) if tracer is not None and root is not None else None

    def record(step: str, argument: Any) -> None:
        if recorder is None or tracer is None:
            return
        try:
            getattr(recorder, step)(argument)
        except Exception as error:
            tracer.report("internal", "Could not record a Claude Agent SDK message", error)

    iterator = messages.__aiter__()
    try:
        while True:
            try:
                message = await iterator.__anext__()
            except StopAsyncIteration:
                break
            record("add", message)
            yield message
    except GeneratorExit:
        record("finish", ClaudeAgentStreamError("the message stream was closed before it finished"))
        await _close(iterator)
        raise
    except BaseException as error:
        record("finish", error)
        raise
    record("finish", None)
