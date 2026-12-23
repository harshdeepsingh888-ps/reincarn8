"""Stand-ins for claude-agent-sdk's message classes, and runs built from them.

MODELED ON THE TYPES, NOT CAPTURED FROM A LIVE RUN. The classes copy the names and fields of
src/claude_agent_sdk/types.py in anthropics/claude-agent-sdk-python at
8ef4c7ce82db1ae0b3dd26178c5fcdc32a01a57b (v0.2.203); the frames follow what
src/claude_agent_sdk/_internal/message_parser.py builds from the CLI's JSON (one AssistantMessage per
content block when streamed, all with the same message_id). A capture of a real run needs the SDK
installed and an API key; until then, these are the contract.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass
class TextBlock:
    text: str


@dataclass
class ThinkingBlock:
    thinking: str
    signature: str


@dataclass
class ToolUseBlock:
    id: str
    name: str
    input: dict[str, Any]


@dataclass
class ToolResultBlock:
    tool_use_id: str
    content: str | list[dict[str, Any]] | None = None
    is_error: bool | None = None


@dataclass
class ServerToolUseBlock:
    id: str
    name: str
    input: dict[str, Any]


@dataclass
class AssistantMessage:
    content: list[Any]
    model: str
    parent_tool_use_id: str | None = None
    error: str | None = None
    usage: dict[str, Any] | None = None
    message_id: str | None = None
    stop_reason: str | None = None
    session_id: str | None = None
    uuid: str | None = None


@dataclass
class UserMessage:
    content: str | list[Any]
    uuid: str | None = None
    parent_tool_use_id: str | None = None
    tool_use_result: Any = None


@dataclass
class SystemMessage:
    subtype: str
    data: dict[str, Any]


@dataclass
class ResultMessage:
    subtype: str
    duration_ms: int
    duration_api_ms: int
    is_error: bool
    num_turns: int
    session_id: str
    stop_reason: str | None = None
    total_cost_usd: float | None = None
    usage: dict[str, Any] | None = None
    result: str | None = None
    model_usage: dict[str, Any] | None = None
    errors: list[str] | None = None


MODEL = "claude-sonnet-4-5"
SESSION = "6f1c2d1e-0000-4000-8000-000000000001"


def usage(output_tokens: int, **extra: Any) -> dict[str, Any]:
    return {"input_tokens": 12, "output_tokens": output_tokens, "cache_read_input_tokens": 2000,
            "cache_creation_input_tokens": 300, **extra}


def result(**extra: Any) -> ResultMessage:
    fields: dict[str, Any] = {
        "subtype": "success", "duration_ms": 4200, "duration_api_ms": 3100, "is_error": False, "num_turns": 2,
        "session_id": SESSION, "stop_reason": "end_turn", "total_cost_usd": 0.0123,
        "result": "It is 14°C and raining in Oslo.",
        "model_usage": {MODEL: {"inputTokens": 24, "outputTokens": 40, "costUSD": 0.0123}},
    }
    fields.update(extra)
    return ResultMessage(**fields)


def weather_run() -> list[tuple[float, Any]]:
    """(arrival ms, message): a thought, a tool call, its result, an answer, the result."""
    first = "msg_01"
    return [
        (10.0, SystemMessage("init", {"session_id": SESSION, "model": MODEL})),
        (500.0, AssistantMessage([ThinkingBlock("Need the weather.", "sig-opaque")], MODEL, message_id=first,
                                 usage=usage(1), session_id=SESSION)),
        (520.0, AssistantMessage([TextBlock("Checking.")], MODEL, message_id=first, usage=usage(1))),
        (600.0, AssistantMessage([ToolUseBlock("toolu_1", "get_weather", {"city": "Oslo"})], MODEL,
                                 message_id=first, usage=usage(31))),
        (900.0, UserMessage([ToolResultBlock("toolu_1", "14°C, rain")],
                            tool_use_result={"temperature": 14, "sky": "rain"})),
        (1500.0, AssistantMessage([TextBlock("It is 14°C and raining in Oslo.")], MODEL, message_id="msg_02",
                                  usage=usage(9), stop_reason="end_turn")),
        (1510.0, result()),
    ]
