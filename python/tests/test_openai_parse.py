"""OpenAI's parse() helpers and stream() managers through wrap_openai: recorded as create is, then served as the
Parsed types they return live, with no HTTP request."""

from __future__ import annotations

import json
from typing import Any

import openai
import pydantic
import pytest

from helpers import make_trace
from llm_helpers import MockLlm, chat_completion, response_object
from reincarn8 import RecordedCallError, wrap_openai


class Weather(pydantic.BaseModel):
    city: str
    celsius: int


class GetWeather(pydantic.BaseModel):
    city: str


WEATHER_JSON = json.dumps({"city": "Oslo", "celsius": 14})
MESSAGES = [{"role": "user", "content": "Weather in Oslo?"}]


def weather_completion(**extra: Any) -> dict[str, Any]:
    return chat_completion(WEATHER_JSON, **extra)


def tool_call_completion() -> dict[str, Any]:
    completion = chat_completion(None)
    completion["choices"][0]["message"]["tool_calls"] = [
        {"id": "call_1", "type": "function", "function": {"name": "GetWeather", "arguments": '{"city":"Oslo"}'}}
    ]
    completion["choices"][0]["finish_reason"] = "tool_calls"
    return completion


def llm_spans(cassette: dict[str, Any]) -> list[dict[str, Any]]:
    return [span for span in cassette["spans"] if span["kind"] == "llm"]


def record_then_replay(reply: dict[str, Any], call: Any, sse: bool = False):
    """Records `call(client)` against a mock API answering `reply`, then replays it against one with no replies."""
    r8, _ = make_trace()
    recording = MockLlm("openai")
    recording.sse(reply) if sse else recording.json(reply)  # type: ignore[arg-type]
    client = wrap_openai(recording.client(), reincarn8=r8)
    rec = r8.record(r8.trace("agent")(lambda: call(client)))
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert result.outcome.ok, result.outcome.error
    assert offline.requests == []
    assert [step.mode for step in result.steps if step.kind == "llm"] == ["cached"]
    return rec, result, recording


def test_chat_parse_records_the_wire_body_and_serves_a_parsed_chat_completion() -> None:
    def call(client):
        return client.chat.completions.parse(model="gpt-4o-mini", messages=MESSAGES, response_format=Weather)

    rec, result, recording = record_then_replay(weather_completion(), call)
    [span] = llm_spans(rec.cassette)
    # The input is the body sent: the class as its JSON schema, and no "stream": false.
    assert span["input"] == {key: value for key, value in recording.requests[0]["body"].items() if key != "stream"}
    assert span["input"]["response_format"]["type"] == "json_schema"
    assert span["input"]["response_format"]["json_schema"]["name"] == "Weather"
    assert "parsed" not in span["output"]
    assert span["output"] == {"role": "assistant", "content": WEATHER_JSON}
    served = result.outcome.value
    assert isinstance(served, openai.types.chat.ParsedChatCompletion)
    assert isinstance(served.choices[0].message.parsed, Weather)
    assert served.choices[0].message.parsed == Weather(city="Oslo", celsius=14)
    assert served.usage.prompt_tokens == 12


def test_wrapping_leaves_the_request_unchanged() -> None:
    def call(client):
        return client.chat.completions.parse(model="gpt-4o-mini", messages=MESSAGES, response_format=Weather)

    plain = MockLlm("openai").json(weather_completion())
    call(plain.client())
    _, _, recording = record_then_replay(weather_completion(), call)
    assert recording.requests == plain.requests


def test_parse_records_the_same_output_as_create() -> None:
    def parse(client):
        return client.chat.completions.parse(model="gpt-4o-mini", messages=MESSAGES, response_format=Weather)

    def create(client):
        return client.chat.completions.create(model="gpt-4o-mini", messages=MESSAGES)

    parsed, _, _ = record_then_replay(weather_completion(), parse)
    created, _, _ = record_then_replay(weather_completion(), create)
    [parsed_span], [created_span] = llm_spans(parsed.cassette), llm_spans(created.cassette)
    assert parsed_span["output"] == created_span["output"]
    assert parsed_span["usage"] == created_span["usage"]


def test_responses_parse_records_the_same_output_as_create() -> None:
    def parse(client):
        return client.responses.parse(model="gpt-4.1", input="Weather in Oslo?", text_format=Weather)

    def create(client):
        return client.responses.create(model="gpt-4.1", input="Weather in Oslo?")

    parsed, _, _ = record_then_replay(response_object(WEATHER_JSON), parse)
    created, _, _ = record_then_replay(response_object(WEATHER_JSON), create)
    [parsed_span], [created_span] = llm_spans(parsed.cassette), llm_spans(created.cassette)
    assert parsed_span["output"] == created_span["output"]
    assert parsed_span["usage"] == created_span["usage"]


def test_chat_parse_with_raw_response_serves_the_parsed_type_from_parse() -> None:
    def call(client):
        raw = client.chat.completions.with_raw_response.parse(
            model="gpt-4o-mini", messages=MESSAGES, response_format=Weather
        )
        return raw.parse()

    rec, result, _ = record_then_replay(weather_completion(), call)
    assert llm_spans(rec.cassette)[0]["output"]["content"] == WEATHER_JSON
    assert result.outcome.value.choices[0].message.parsed == Weather(city="Oslo", celsius=14)


def test_pydantic_function_tools_get_their_parsed_arguments_back() -> None:
    def call(client):
        return client.chat.completions.parse(
            model="gpt-4o-mini", messages=MESSAGES, tools=[openai.pydantic_function_tool(GetWeather)]
        )

    rec, result, _ = record_then_replay(tool_call_completion(), call)
    [span] = llm_spans(rec.cassette)
    assert "parsed_arguments" not in span["output"]["tool_calls"][0]["function"]
    served_call = result.outcome.value.choices[0].message.tool_calls[0]
    assert served_call.function.parsed_arguments == GetWeather(city="Oslo")


def test_beta_chat_completions_parse_is_recorded_and_served() -> None:
    beta = getattr(getattr(openai.OpenAI(api_key="sk-test"), "beta", None), "chat", None)
    if beta is None:
        pytest.skip("this openai release has no beta.chat")

    def call(client):
        return client.beta.chat.completions.parse(model="gpt-4o-mini", messages=MESSAGES, response_format=Weather)

    _, result, _ = record_then_replay(weather_completion(), call)
    assert result.outcome.value.choices[0].message.parsed == Weather(city="Oslo", celsius=14)


def test_responses_parse_serves_output_parsed() -> None:
    def call(client):
        return client.responses.parse(model="gpt-4.1", input="Weather in Oslo?", text_format=Weather)

    rec, result, recording = record_then_replay(response_object(WEATHER_JSON), call)
    [span] = llm_spans(rec.cassette)
    assert span["input"]["text"]["format"]["type"] == "json_schema"
    assert span["input"] == {key: value for key, value in recording.requests[0]["body"].items() if key != "stream"}
    assert all("parsed" not in part for item in span["output"] for part in item.get("content", []))
    served = result.outcome.value
    assert isinstance(served, openai.types.responses.ParsedResponse)
    assert served.output_parsed == Weather(city="Oslo", celsius=14)


@pytest.mark.parametrize("raw", [False, True], ids=["plain", "with_raw_response"])
def test_a_refused_completion_keeps_its_usage_and_raises_again_when_replayed(raw: bool) -> None:
    r8, transport = make_trace()
    length = weather_completion()
    length["choices"][0]["finish_reason"] = "length"

    def call(client):
        try:
            if raw:
                client.chat.completions.with_raw_response.parse(
                    model="gpt-4o-mini", messages=MESSAGES, response_format=Weather
                ).parse()
            else:
                client.chat.completions.parse(model="gpt-4o-mini", messages=MESSAGES, response_format=Weather)
        except Exception as error:
            return error
        return None

    client = wrap_openai(MockLlm("openai").json(length).client(), reincarn8=r8)
    rec = r8.record(r8.trace("agent")(lambda: call(client)))
    assert isinstance(rec.outcome.value, openai.LengthFinishReasonError)
    r8.flush()
    [span] = [span for span in transport.spans if span["kind"] == "llm"]
    assert span["status"] == "error"
    assert span["inputTokens"] == 12 and span["outputTokens"] == 5
    assert span["output"]["content"] == WEATHER_JSON

    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    served = result.outcome.value
    assert isinstance(served, RecordedCallError) and type(served).__name__ == "LengthFinishReasonError"
    assert offline.requests == []


def test_one_shot_iterators_are_sent_whole() -> None:
    def call(client):
        return client.chat.completions.parse(
            model="gpt-4o-mini",
            messages=iter(MESSAGES),
            tools=(tool for tool in [openai.pydantic_function_tool(GetWeather)]),
        )

    # The oracle is the plain client given lists: given these iterators, openai 2.x
    # consumes the tools while validating them and sends an empty list.
    plain = MockLlm("openai").json(tool_call_completion())
    plain.client().chat.completions.parse(
        model="gpt-4o-mini", messages=MESSAGES, tools=[openai.pydantic_function_tool(GetWeather)]
    )
    _, result, recording = record_then_replay(tool_call_completion(), call)
    assert recording.requests == plain.requests
    assert recording.requests[0]["body"]["messages"] == MESSAGES
    assert len(recording.requests[0]["body"]["tools"]) == 1
    assert result.outcome.value.choices[0].message.tool_calls[0].function.parsed_arguments == GetWeather(city="Oslo")


def test_responses_parse_with_raw_response_and_a_function_tool() -> None:
    def call(client):
        raw = client.responses.with_raw_response.parse(
            model="gpt-4.1", input="Weather in Oslo?", tools=[openai.pydantic_function_tool(GetWeather)]
        )
        return raw.parse()

    reply = response_object("")
    reply["output"] = [{"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "GetWeather",
                        "arguments": '{"city":"Oslo"}', "status": "completed"}]
    rec, result, _ = record_then_replay(reply, call)
    [span] = llm_spans(rec.cassette)
    assert all("parsed_arguments" not in item for item in span["output"])
    assert result.outcome.value.output[0].parsed_arguments == GetWeather(city="Oslo")


async def test_async_chat_and_responses_parse_are_served() -> None:
    r8, _ = make_trace()
    recording = MockLlm("openai").json(weather_completion()).json(weather_completion()).json(
        response_object(WEATHER_JSON)
    )
    client = wrap_openai(recording.client(is_async=True), reincarn8=r8)

    async def run(client):
        chat = await client.chat.completions.parse(model="m", messages=MESSAGES, response_format=Weather)
        raw_chat = await client.chat.completions.with_raw_response.parse(
            model="m", messages=MESSAGES, response_format=Weather
        )
        raw = await client.responses.with_raw_response.parse(model="m", input="x", text_format=Weather)
        response = raw.parse()
        return chat.choices[0].message.parsed, raw_chat.parse().choices[0].message.parsed, response.output_parsed

    rec = await r8.arecord(r8.trace("agent")(lambda: run(client)))
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), reincarn8=r8)
    result = await r8.areplay(r8.trace("agent")(lambda: run(client)), cassette=rec.cassette)
    assert result.outcome.ok, result.outcome.error
    assert result.outcome.value == rec.outcome.value == (Weather(city="Oslo", celsius=14),) * 3
    assert offline.requests == []


def weather_chunks() -> list[dict[str, Any]]:
    base = {"id": "chatcmpl-3", "object": "chat.completion.chunk", "created": 1767225600, "model": "gpt-4o-mini"}

    def chunk(delta: dict[str, Any], finish: str | None = None) -> dict[str, Any]:
        return {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": finish, "logprobs": None}]}

    return [
        chunk({"role": "assistant", "content": ""}),
        chunk({"content": WEATHER_JSON[:10]}),
        chunk({"content": WEATHER_JSON[10:]}),
        chunk({}, "stop"),
        {**base, "choices": [], "usage": {"prompt_tokens": 12, "completion_tokens": 5, "total_tokens": 17}},
    ]


@pytest.mark.parametrize("path", ["chat", "beta"])
def test_the_chat_stream_manager_is_recorded_and_served(path: str) -> None:
    def call(client):
        completions = client.chat.completions if path == "chat" else client.beta.chat.completions
        with completions.stream(
            model="gpt-4o-mini", messages=MESSAGES, response_format=Weather, stream_options={"include_usage": True}
        ) as stream:
            for _event in stream:
                pass
            return stream.get_final_completion()

    rec, result, _ = record_then_replay(weather_chunks(), call, sse=True)
    [span] = llm_spans(rec.cassette)
    assert span["usage"]["inputTokens"] == 12
    assert span["output"]["content"] == WEATHER_JSON
    assert result.outcome.value.choices[0].message.parsed == Weather(city="Oslo", celsius=14)


def response_events(text: str) -> list[dict[str, Any]]:
    final = response_object(text)
    item = final["output"][0]
    part = {"item_id": item["id"], "output_index": 0, "content_index": 0}
    events = [
        ("response.created", {"response": {**final, "status": "in_progress", "output": []}}),
        ("response.output_item.added", {"output_index": 0, "item": {**item, "status": "in_progress", "content": []}}),
        ("response.content_part.added", {**part, "part": {"type": "output_text", "text": "", "annotations": []}}),
        ("response.output_text.delta", {**part, "delta": text, "logprobs": []}),
        ("response.output_text.done", {**part, "text": text, "logprobs": []}),
        ("response.content_part.done", {**part, "part": item["content"][0]}),
        ("response.output_item.done", {"output_index": 0, "item": item}),
        ("response.completed", {"response": final}),
    ]
    return [{"type": kind, "sequence_number": n, **fields} for n, (kind, fields) in enumerate(events)]


def test_the_responses_stream_manager_is_recorded_and_served() -> None:
    def call(client):
        with client.responses.stream(model="gpt-4.1", input="Weather in Oslo?", text_format=Weather) as stream:
            for _event in stream:
                pass
            return stream.get_final_response()

    rec, result, _ = record_then_replay(response_events(WEATHER_JSON), call, sse=True)
    [span] = llm_spans(rec.cassette)
    assert span["usage"]["inputTokens"] == 7
    assert result.outcome.value.output_parsed == Weather(city="Oslo", celsius=14)


async def test_the_async_stream_managers_are_recorded_and_served() -> None:
    r8, _ = make_trace()
    recording = MockLlm("openai").sse(weather_chunks()).sse(response_events(WEATHER_JSON))
    client = wrap_openai(recording.client(is_async=True), reincarn8=r8)

    async def run(client):
        async with client.chat.completions.stream(
            model="gpt-4o-mini", messages=MESSAGES, response_format=Weather, stream_options={"include_usage": True}
        ) as stream:
            async for _event in stream:
                pass
            chat = await stream.get_final_completion()
        async with client.responses.stream(model="gpt-4.1", input="x", text_format=Weather) as stream:
            async for _event in stream:
                pass
            response = await stream.get_final_response()
        return chat.choices[0].message.parsed, response.output_parsed

    rec = await r8.arecord(r8.trace("agent")(lambda: run(client)))
    assert rec.outcome.ok, rec.outcome.error
    assert len(llm_spans(rec.cassette)) == 2
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), reincarn8=r8)
    result = await r8.areplay(r8.trace("agent")(lambda: run(client)), cassette=rec.cassette)
    assert result.outcome.ok, result.outcome.error
    assert result.outcome.value == rec.outcome.value == (Weather(city="Oslo", celsius=14),) * 2
    assert offline.requests == []
