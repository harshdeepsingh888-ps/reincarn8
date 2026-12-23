"""with_raw_response and with_streaming_response: the providers' raw-response APIs, recorded and served.

Both call the wrapped create() with an X-Stainless-Raw-Response header and hand back the raw HTTP response; the
usual value comes from its parse(). The OpenAI Agents SDK streams through with_streaming_response.
"""

from __future__ import annotations

import pytest

from helpers import make_trace
from llm_helpers import MockLlm, anthropic_message, chat_completion, response_object
from reincarn8 import wrap_anthropic, wrap_openai

MESSAGES = [{"role": "user", "content": "Weather?"}]


def llm_spans(r8, transport) -> list[dict]:
    assert r8.flush(5)
    return [span for span in transport.spans if span["kind"] == "llm"]


def response_events(text: str = "Hello") -> list[dict]:
    return [
        {"type": "response.created", "sequence_number": 0,
         "response": {**response_object(), "status": "in_progress", "output": [], "usage": None}},
        {"type": "response.output_text.delta", "sequence_number": 1, "item_id": "msg_1", "output_index": 0,
         "content_index": 0, "delta": text, "logprobs": []},
        {"type": "response.completed", "sequence_number": 2, "response": response_object(text)},
    ]


def test_with_raw_response_records_the_parsed_response_and_the_plain_input() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").json(chat_completion())
    client = wrap_openai(mock.client(), reincarn8=r8)
    with r8.trace("agent"):
        raw = client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        assert raw.headers.get("content-type") == "application/json"
        completion = raw.parse()
    assert type(completion).__name__ == "ChatCompletion"
    (span,) = llm_spans(r8, transport)
    assert span["status"] == "ok"
    # The raw-response header is how the call was made, not what was asked: it is left out of the input.
    assert span["input"] == {"model": "gpt-4o-mini", "messages": MESSAGES}
    assert span["output"] == {"role": "assistant", "content": "Sunny, 21°C"}
    assert span["inputTokens"] == 12 and span["outputTokens"] == 5


def test_transport_options_are_not_recorded_and_extra_body_is() -> None:
    r8, transport = make_trace()
    mock = MockLlm("openai").json(chat_completion())
    client = wrap_openai(mock.client(), reincarn8=r8)
    with r8.trace("agent"):
        client.chat.completions.with_raw_response.create(
            model="gpt-4o-mini", messages=MESSAGES, extra_headers={"X-Team": "weather"},
            extra_query={"debug": "1"}, timeout=30, extra_body={"metadata": {"team": "weather"}},
        ).parse()
    (span,) = llm_spans(r8, transport)
    # How the call was sent is not recorded, as in the TypeScript SDK; what the model receives is.
    assert span["input"] == {
        "model": "gpt-4o-mini", "messages": MESSAGES, "extra_body": {"metadata": {"team": "weather"}}
    }
    assert "debug=1" in mock.requests[0]["url"]


def test_a_raw_response_never_parsed_sends_no_span() -> None:
    r8, transport = make_trace()
    client = wrap_openai(MockLlm("openai").json(chat_completion()).client(), reincarn8=r8)
    with r8.trace("agent"):
        client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
    assert llm_spans(r8, transport) == []


def test_with_streaming_response_records_a_stream() -> None:
    r8, transport = make_trace()
    client = wrap_openai(MockLlm("openai").sse(response_events("Hello")).client(), reincarn8=r8)
    with (
        r8.trace("agent"),
        client.responses.with_streaming_response.create(model="gpt-4.1", input="hi", stream=True) as raw,
    ):
        events = list(raw.parse())
    assert events[-1].type == "response.completed"
    (span,) = llm_spans(r8, transport)
    assert span["output"][0]["content"][0]["text"] == "Hello"
    assert span["inputTokens"] == 7 and span["attributes"]["gen_ai.response.id"] == "resp_1"
    assert "extra_headers" not in span["input"]


async def test_async_with_streaming_response_records_a_stream() -> None:
    r8, transport = make_trace()
    client = wrap_openai(MockLlm("openai").sse(response_events("Hello")).client(is_async=True), reincarn8=r8)
    with r8.trace("agent"):
        async with client.responses.with_streaming_response.create(
            model="gpt-4.1", input="hi", stream=True
        ) as raw:
            events = [event async for event in await raw.parse()]
    assert events[-1].type == "response.completed"
    (span,) = llm_spans(r8, transport)
    assert span["output"][0]["content"][0]["text"] == "Hello"


async def test_async_with_raw_response_parses_synchronously() -> None:
    r8, transport = make_trace()
    client = wrap_openai(MockLlm("openai").json(response_object("Hi")).client(is_async=True), reincarn8=r8)
    with r8.trace("agent"):
        raw = await client.responses.with_raw_response.create(model="gpt-4.1", input="hi")
        response = raw.parse()
    assert response.output_text == "Hi"
    (span,) = llm_spans(r8, transport)
    assert span["output"][0]["content"][0]["text"] == "Hi"


def test_anthropic_with_raw_response() -> None:
    r8, transport = make_trace()
    client = wrap_anthropic(MockLlm("anthropic").json(anthropic_message()).client(), reincarn8=r8)
    with r8.trace("agent"):
        message = client.messages.with_raw_response.create(
            model="claude-sonnet-4-5", max_tokens=100, messages=MESSAGES
        ).parse()
    assert message.content[0].text == "Sunny in Paris."
    (span,) = llm_spans(r8, transport)
    assert span["provider"] == "anthropic" and span["inputTokens"] == 113
    assert "extra_headers" not in span["input"]


def record(call, replies, is_async=False):
    r8, _ = make_trace()
    mock = MockLlm("openai")
    for reply in replies:
        reply(mock)
    client = wrap_openai(mock.client(is_async), reincarn8=r8)
    rec = (r8.arecord if is_async else r8.record)(r8.trace("agent")(lambda: call(client)))
    return r8, rec


def test_a_plain_call_is_served_to_with_raw_response() -> None:
    r8, rec = record(
        lambda c: c.chat.completions.create(model="gpt-4o-mini", messages=MESSAGES),
        [lambda m: m.json(chat_completion())],
    )
    assert rec.outcome.ok
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), reincarn8=r8)

    def agent():
        raw = client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        assert raw.request_id is None and raw.status_code == 200
        assert raw.headers == {"content-type": "application/json"}
        return raw.parse()

    result = r8.replay(r8.trace("agent")(agent), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    assert result.outcome.value.choices[0].message.content == "Sunny, 21°C"


async def test_with_streaming_response_is_served_as_a_stream() -> None:
    async def call(client):
        async with client.responses.with_streaming_response.create(
            model="gpt-4.1", input="hi", stream=True
        ) as raw:
            return [event async for event in await raw.parse()]

    r8, _ = make_trace()
    mock = MockLlm("openai").sse(response_events("Hello"))
    client = wrap_openai(mock.client(is_async=True), reincarn8=r8)
    rec = await r8.arecord(r8.trace("agent")(lambda: call(client)))
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), reincarn8=r8)
    result = await r8.areplay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    events = result.outcome.value
    assert type(events[-1]).__name__ == "ResponseCompletedEvent"
    assert events[-1].response.output_text == "Hello"


@pytest.mark.parametrize("is_async", [False, True])
def test_a_served_raw_response_closes(is_async: bool) -> None:
    from reincarn8.llm._common import ServedRawResponse

    served = ServedRawResponse("value", async_parse=is_async)
    if is_async:
        import asyncio

        assert asyncio.run(served.parse()) == "value"
        asyncio.run(served.close())
    else:
        assert served.parse() == "value"
        served.close()
    assert served.is_closed


def served_body_checks(raw) -> dict:
    """with_raw_response's body, served: text is the API's JSON, content its bytes, json() the same value."""
    import json

    body = json.loads(raw.text)
    assert raw.content == raw.text.encode("utf-8")
    assert raw.json() == body
    return body


def test_a_served_with_raw_response_has_the_served_body() -> None:
    # CrewAI (1.15.54) reads raw.text before raw.parse(), to catch a gateway error returned with status 200.
    r8, rec = record(
        lambda c: c.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES).parse(),
        [lambda m: m.json(chat_completion())],
    )
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), reincarn8=r8)

    def agent():
        raw = client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        return served_body_checks(raw), raw.parse()

    result = r8.replay(r8.trace("agent")(agent), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, completion = result.outcome.value
    assert body["object"] == "chat.completion"
    assert body["choices"][0]["message"] == {"role": "assistant", "content": "Sunny, 21°C"}
    assert body == completion.to_dict()


async def test_an_async_served_with_raw_response_has_the_served_body() -> None:
    async def call(client):
        raw = await client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        return served_body_checks(raw), raw.parse()

    r8, rec = await _arecord(call, lambda m: m.json(chat_completion()))
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), reincarn8=r8)
    result = await r8.areplay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, completion = result.outcome.value
    assert body["choices"][0]["message"]["content"] == "Sunny, 21°C"
    assert completion.choices[0].message.content == "Sunny, 21°C"


async def _arecord(call, reply):
    r8, _ = make_trace()
    mock = MockLlm("openai")
    reply(mock)
    client = wrap_openai(mock.client(is_async=True), reincarn8=r8)
    rec = await r8.arecord(r8.trace("agent")(lambda: call(client)))
    assert rec.outcome.ok, rec.outcome.error
    return r8, rec


def test_a_served_anthropic_with_raw_response_has_the_served_body() -> None:
    r8, _ = make_trace()
    mock = MockLlm("anthropic").json(anthropic_message())

    def call(client):
        raw = client.messages.with_raw_response.create(model="claude-sonnet-4-5", max_tokens=100, messages=MESSAGES)
        return served_body_checks(raw), raw.parse()

    rec = r8.record(r8.trace("agent")(lambda: call(wrap_anthropic(mock.client(), reincarn8=r8))))
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("anthropic")
    client = wrap_anthropic(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, message = result.outcome.value
    assert body["type"] == "message" and body["content"][0]["text"] == "Sunny in Paris."
    assert message.content[0].text == "Sunny in Paris."


class _Model:
    """Stands in for a provider's model: to_dict() gives its API JSON."""

    def __init__(self, body: dict) -> None:
        self._body = body

    def to_dict(self) -> dict:
        return dict(self._body)


@pytest.mark.parametrize("is_async", [False, True])
def test_a_served_legacy_raw_response_gives_its_body(is_async: bool) -> None:
    from reincarn8.llm._common import ServedLegacyRawResponse

    value = _Model({"id": "chatcmpl-1", "object": "chat.completion", "note": "21°C"})
    raw = ServedLegacyRawResponse(value, async_parse=is_async)
    assert raw.headers == {"content-type": "application/json"}
    assert served_body_checks(raw) == {"id": "chatcmpl-1", "object": "chat.completion", "note": "21°C"}
    assert "21°C" in raw.text
    assert ServedLegacyRawResponse({"a": [1]}, async_parse=False).json() == {"a": [1]}


def test_a_served_stream_has_no_body_and_other_raw_responses_no_body_attributes() -> None:
    from reincarn8.llm._common import ServedLegacyRawResponse, ServedRawResponse

    stream = ServedLegacyRawResponse(iter([]), async_parse=False)
    assert stream.headers == {}
    with pytest.raises(TypeError, match="no body"):
        stream.text  # noqa: B018
    # with_streaming_response reads its body through methods: a served one offers none rather than wrong ones.
    plain = ServedRawResponse(_Model({"id": "x"}), async_parse=False)
    assert not hasattr(plain, "text") and not hasattr(plain, "json") and plain.headers == {}
