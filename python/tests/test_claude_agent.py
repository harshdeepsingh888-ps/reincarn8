"""trace_claude_agent: a Claude Agent SDK run recorded from its messages (claude_agent_fixtures.py)."""

from __future__ import annotations

from contextlib import aclosing
from typing import Any

import pytest

from claude_agent_fixtures import (
    MODEL,
    SESSION,
    AssistantMessage,
    ServerToolUseBlock,
    SystemMessage,
    TextBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
    result,
    usage,
    weather_run,
)
from helpers import make_trace
from reincarn8 import ClaudeAgentReplayError, trace_claude_agent

WALL_START_MS = 1767225600000.0  # 2026-01-01T00:00:00.000Z


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


class Stream:
    """An async iterator over (arrival ms, message) that moves the clock as each message arrives."""

    def __init__(self, clock: Clock, timed: list[tuple[float, Any]]) -> None:
        self.clock = clock
        self.timed = list(timed)
        self.closed = False

    def __aiter__(self) -> Stream:
        return self

    async def __anext__(self) -> Any:
        if not self.timed:
            raise StopAsyncIteration
        at, message = self.timed.pop(0)
        self.clock.now = at
        return message

    async def aclose(self) -> None:
        self.closed = True


def recorder() -> tuple[Any, Any, Clock]:
    clock = Clock()
    r8, transport = make_trace(_deps={"monotonic": clock, "clock": lambda: WALL_START_MS})
    return r8, transport, clock


async def run(r8: Any, clock: Clock, timed: list[tuple[float, Any]], name: str = "weather-agent") -> list[Any]:
    out = []
    async with aclosing(trace_claude_agent(Stream(clock, timed), name=name, reincarn8=r8)) as messages:
        async for message in messages:
            out.append(message)
    clock.now = timed[-1][0] + 5 if timed else 0
    return out


def spans(r8: Any, transport: Any) -> list[dict[str, Any]]:
    assert r8.flush(5)
    return transport.spans


def of_kind(found: list[dict[str, Any]], kind: str) -> list[dict[str, Any]]:
    return sorted((s for s in found if s["kind"] == kind), key=lambda s: s["sequence"])


def iso(ms: float) -> str:
    return f"2026-01-01T00:00:{int(ms) // 1000:02d}.{int(ms) % 1000:03d}Z"


async def test_streamed_frames_are_one_llm_span_per_message() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, weather_run())
    found = spans(r8, transport)
    (root,) = of_kind(found, "agent")
    first, second = of_kind(found, "llm")
    assert first["parentSpanId"] == root["spanId"] == second["parentSpanId"]
    assert first["name"] == f"chat {MODEL}" and first["model"] == MODEL and first["provider"] == "anthropic"
    # Three frames, one message: their blocks in order (no thinking signature), usage merged, not summed.
    assert first["output"] == {"role": "assistant", "content": [
        {"type": "thinking", "thinking": "Need the weather."},
        {"type": "text", "text": "Checking."},
        {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "Oslo"}},
    ]}
    assert first["inputTokens"] == 12 + 2000 + 300 and first["outputTokens"] == 31
    assert first["attributes"]["gen_ai.usage.cache_read.input_tokens"] == 2000
    assert first["attributes"]["gen_ai.usage.cache_creation.input_tokens"] == 300
    assert first["attributes"]["gen_ai.response.id"] == "msg_01"
    assert "costUsd" not in first  # The server prices it, as a wrap_anthropic call.
    # Times: from the previous message's arrival (the run's start, then the tool result) to the last frame.
    assert (first["startTime"], first["endTime"]) == (iso(0), iso(600))
    assert (second["startTime"], second["endTime"]) == (iso(900), iso(1500))
    assert second["attributes"]["gen_ai.response.finish_reasons"] == ["end_turn"]
    (tool,) = of_kind(found, "tool")
    assert tool["parentSpanId"] == root["spanId"]
    assert tool["name"] == "get_weather" and tool["status"] == "ok"
    assert tool["input"] == {"city": "Oslo"}
    assert tool["output"] == "14°C, rain"  # What the model was shown.
    assert tool["attributes"]["claude_agent.tool_use_result"] == {"temperature": 14, "sky": "rain"}
    assert tool["attributes"]["claude_agent.tool_use_id"] == "toolu_1"
    assert (tool["startTime"], tool["endTime"]) == (iso(600), iso(900))
    assert first["sequence"] < tool["sequence"] < second["sequence"]


async def test_cache_writes_keep_their_ttl_split() -> None:
    r8, transport, clock = recorder()
    split = {"ephemeral_5m_input_tokens": 100, "ephemeral_1h_input_tokens": 200}
    await run(r8, clock, [
        (100.0, AssistantMessage([TextBlock("Hi.")], MODEL, message_id="m", usage=usage(4, cache_creation=split))),
        (110.0, result()),
    ])
    (llm,) = of_kind(spans(r8, transport), "llm")
    assert llm["attributes"]["anthropic.usage.cache_creation.ephemeral_5m_input_tokens"] == 100
    assert llm["attributes"]["anthropic.usage.cache_creation.ephemeral_1h_input_tokens"] == 200


async def test_a_failed_tool_call_is_an_error_span() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, [
        (100.0, AssistantMessage([ToolUseBlock("toolu_9", "Bash", {"command": "ls /nope"})], MODEL, message_id="m1")),
        (300.0, UserMessage([ToolResultBlock("toolu_9", [{"type": "text", "text": "ls: /nope: No such file"}],
                                             is_error=True)], tool_use_result="Error: ls: /nope: No such file")),
        (400.0, AssistantMessage([TextBlock("It does not exist.")], MODEL, message_id="m2")),
        (410.0, result()),
    ])
    found = spans(r8, transport)
    (tool,) = of_kind(found, "tool")
    assert tool["status"] == "error"
    assert tool["error"]["type"] == "ClaudeAgentToolError"
    assert tool["error"]["message"] == "ls: /nope: No such file"
    assert tool["output"] == [{"type": "text", "text": "ls: /nope: No such file"}]
    assert tool["attributes"]["claude_agent.tool_use_result"] == "Error: ls: /nope: No such file"
    assert of_kind(found, "agent")[0]["status"] == "ok"  # The agent recovered.


async def test_a_subagent_nests_under_its_agent_tool_span() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, [
        (100.0, AssistantMessage([ToolUseBlock("toolu_task", "Agent", {"description": "Find the config"})], MODEL,
                                 message_id="m1")),
        (300.0, AssistantMessage([ToolUseBlock("toolu_read", "Read", {"file_path": "/app/config.toml"})], MODEL,
                                 message_id="s1", parent_tool_use_id="toolu_task")),
        (350.0, UserMessage([ToolResultBlock("toolu_read", "port = 8080")], parent_tool_use_id="toolu_task")),
        # A subagent's text is streamed only with forward_subagent_text=True; its tool calls always are.
        (500.0, AssistantMessage([TextBlock("Port 8080.")], MODEL, message_id="s2", parent_tool_use_id="toolu_task")),
        (600.0, UserMessage([ToolResultBlock("toolu_task", [{"type": "text", "text": "Port 8080."}])])),
        (700.0, AssistantMessage([TextBlock("It listens on 8080.")], MODEL, message_id="m2")),
        (710.0, result()),
    ])
    found = spans(r8, transport)
    (root,) = of_kind(found, "agent")
    task, read = of_kind(found, "tool")
    assert (task["name"], task["parentSpanId"]) == ("Agent", root["spanId"])
    assert (read["name"], read["parentSpanId"]) == ("Read", task["spanId"])
    by_parent = {s["attributes"]["gen_ai.response.id"]: s["parentSpanId"] for s in of_kind(found, "llm")}
    assert by_parent == {"m1": root["spanId"], "s1": task["spanId"], "s2": task["spanId"], "m2": root["spanId"]}
    subagent_first = next(s for s in found if s.get("attributes", {}).get("gen_ai.response.id") == "s1")
    assert subagent_first["startTime"] == iso(100)  # From its Agent call's start.
    assert (task["startTime"], task["endTime"]) == (iso(100), iso(600))


async def test_the_result_message_goes_on_the_agent_span() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, weather_run())
    (root,) = of_kind(spans(r8, transport), "agent")
    assert root["name"] == "weather-agent" and root["status"] == "ok"
    assert root["output"] == "It is 14°C and raining in Oslo."
    attributes = root["attributes"]
    assert attributes["claude_agent.total_cost_usd"] == 0.0123
    assert attributes["claude_agent.num_turns"] == 2
    assert attributes["claude_agent.duration_ms"] == 4200
    assert attributes["claude_agent.session_id"] == SESSION
    assert attributes["claude_agent.model_usage"][MODEL]["costUSD"] == 0.0123
    # The SDK's total is an attribute, not costUsd: each llm span is priced, so the run is counted once.
    assert "costUsd" not in root and "inputTokens" not in root


async def test_a_failed_run_is_an_error_on_the_agent_span() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, [(100.0, result(subtype="error_max_turns", is_error=True, result=None,
                                         errors=["Reached the maximum number of turns (3)"]))])
    (root,) = of_kind(spans(r8, transport), "agent")
    assert root["status"] == "error"
    assert root["error"]["type"] == "ClaudeAgentRunError"
    assert root["error"]["message"] == "Reached the maximum number of turns (3)"
    assert root["attributes"]["claude_agent.result_subtype"] == "error_max_turns"


async def test_an_abandoned_stream_closes_every_span() -> None:
    r8, transport, clock = recorder()
    stream = Stream(clock, weather_run())
    messages = trace_claude_agent(stream, name="weather-agent", reincarn8=r8)
    async for message in messages:
        if isinstance(message, AssistantMessage) and isinstance(message.content[0], ToolUseBlock):
            break
    clock.now = 700.0
    await messages.aclose()
    assert stream.closed
    found = spans(r8, transport)
    (root,) = of_kind(found, "agent")
    (tool,) = of_kind(found, "tool")
    (llm,) = of_kind(found, "llm")
    for span in (root, tool):
        assert span["status"] == "error"
        assert span["error"]["type"] == "ClaudeAgentStreamError"
        assert span["error"]["message"] == "the message stream was closed before it finished"
    assert llm["status"] == "ok" and llm["endTime"] == iso(600)
    assert root["endTime"] == iso(700)


async def test_a_failing_stream_records_the_error_and_raises_it() -> None:
    r8, transport, clock = recorder()

    async def failing() -> Any:
        clock.now = 100.0
        yield AssistantMessage([ToolUseBlock("toolu_1", "get_weather", {"city": "Oslo"})], MODEL, message_id="m")
        raise ConnectionError("the CLI exited")

    with pytest.raises(ConnectionError):
        async for _ in trace_claude_agent(failing(), reincarn8=r8):
            pass
    found = spans(r8, transport)
    for span in of_kind(found, "agent") + of_kind(found, "tool"):
        assert span["status"] == "error" and span["error"]["type"] == "ConnectionError"


async def test_every_message_passes_through_untouched() -> None:
    r8, transport, clock = recorder()
    odd = object()
    timed = [
        *weather_run()[:2],
        (510.0, odd),
        (515.0, {"type": "stream_event", "event": {"type": "ping"}}),
        (530.0, AssistantMessage([ServerToolUseBlock("srvtoolu_1", "web_search", {"query": "Oslo"})], MODEL,
                                 message_id="msg_01")),
        (540.0, SystemMessage("compact_boundary", {})),
        (550.0, result()),
    ]
    out = await run(r8, clock, timed)
    assert len(out) == len(timed) and all(got is sent for got, (_, sent) in zip(out, timed, strict=True))
    found = spans(r8, transport)
    assert of_kind(found, "tool") == []  # A server tool runs inside the model call: no tool span.
    assert [s["status"] for s in found] == ["ok", "ok"]


async def test_dict_messages_are_read_as_the_clis_json() -> None:
    """What the TypeScript SDK hands over: the CLI's JSON, with the API message under "message"."""
    r8, transport, clock = recorder()
    await run(r8, clock, [
        (100.0, {"type": "assistant", "parent_tool_use_id": None, "message": {
            "id": "msg_d", "model": MODEL, "content": [{"type": "tool_use", "id": "t1", "name": "Glob",
                                                         "input": {"pattern": "*.py"}}], "usage": usage(7)}}),
        (200.0, {"type": "user", "parent_tool_use_id": None, "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "t1", "content": "a.py"}]}}),
        (300.0, {"type": "result", "subtype": "success", "is_error": False, "num_turns": 1, "result": "a.py",
                 "total_cost_usd": 0.001, "modelUsage": {MODEL: {"costUSD": 0.001}}}),
    ])
    found = spans(r8, transport)
    (llm,) = of_kind(found, "llm")
    (tool,) = of_kind(found, "tool")
    assert llm["outputTokens"] == 7 and llm["attributes"]["gen_ai.response.id"] == "msg_d"
    assert (tool["name"], tool["output"], tool["status"]) == ("Glob", "a.py", "ok")
    (root,) = of_kind(found, "agent")
    assert root["output"] == "a.py" and root["attributes"]["claude_agent.model_usage"][MODEL]["costUSD"] == 0.001


async def test_it_records_but_refuses_to_replay() -> None:
    r8, _, clock = recorder()

    @r8.trace("agent")
    async def agent() -> int:
        return len(await run(r8, clock, weather_run()))

    recorded = await r8.arecord(agent)
    assert recorded.outcome.ok
    assert [s["kind"] for s in recorded.cassette["spans"]].count("llm") == 2
    replayed = await r8.areplay(agent, cassette=recorded.cassette)
    assert not replayed.outcome.ok
    assert isinstance(replayed.outcome.error, ClaudeAgentReplayError)
    assert "cannot be replayed" in str(replayed.outcome.error)
    assert "python/README.md#claude-agent-sdk" in str(replayed.outcome.error)


async def test_a_tool_result_between_frames_of_one_message_keeps_one_llm_span() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, [
        (100.0, AssistantMessage([ToolUseBlock("t1", "Read", {"file_path": "a"})], MODEL, message_id="m",
                                 usage=usage(5))),
        (150.0, UserMessage([ToolResultBlock("t1", "A")])),
        (200.0, AssistantMessage([ToolUseBlock("t2", "Read", {"file_path": "b"})], MODEL, message_id="m",
                                 usage=usage(20))),
        (260.0, UserMessage([ToolResultBlock("t2", "B")])),
        (300.0, AssistantMessage([TextBlock("Both read.")], MODEL, message_id="m2", usage=usage(3))),
        (310.0, result()),
    ])
    found = spans(r8, transport)
    first, second = of_kind(found, "llm")
    assert [block["id"] for block in first["output"]["content"]] == ["t1", "t2"]
    assert first["outputTokens"] == 20 and first["inputTokens"] == 12 + 2000 + 300  # Counted once.
    assert (first["startTime"], first["endTime"]) == (iso(0), iso(200))
    assert second["startTime"] == iso(260)
    assert [t["status"] for t in of_kind(found, "tool")] == ["ok", "ok"]


async def test_an_api_error_message_is_an_error_llm_span() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, [
        (100.0, AssistantMessage([TextBlock("API Error: overloaded")], MODEL, message_id="m", error="server_error")),
        (110.0, result(is_error=True, subtype="success", result="API Error: overloaded")),
    ])
    found = spans(r8, transport)
    (llm,) = of_kind(found, "llm")
    assert llm["status"] == "error"
    assert (llm["error"]["type"], llm["error"]["message"]) == ("ClaudeAgentRunError", "server_error")
    assert of_kind(found, "agent")[0]["status"] == "error"


async def test_a_subagent_whose_tool_call_was_not_seen_goes_under_the_agent_span() -> None:
    r8, transport, clock = recorder()
    await run(r8, clock, [
        (100.0, AssistantMessage([TextBlock("Looking.")], MODEL, message_id="s1", parent_tool_use_id="toolu_gone")),
        (110.0, result()),
    ])
    found = spans(r8, transport)
    (root,) = of_kind(found, "agent")
    assert of_kind(found, "llm")[0]["parentSpanId"] == root["spanId"]


async def test_without_a_recorder_it_only_passes_messages_through_and_closes() -> None:
    clock = Clock()
    stream = Stream(clock, weather_run())
    messages = trace_claude_agent(stream, reincarn8=object())  # Not a Reincarn8: nothing is recorded.
    assert isinstance(await messages.__anext__(), SystemMessage)
    await messages.aclose()
    assert stream.closed
