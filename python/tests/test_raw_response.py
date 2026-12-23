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
        assert raw.request_id is None and raw.status_code == 200 and raw.headers == {}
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


def anthropic_major() -> int:
    import anthropic

    return int(anthropic.__version__.split(".")[0])


# Each test reads the response the same way when recording (the live SDK object) and when replaying (the served
# stand-in), with only the API the live class has for that SDK and mode: so a served response must offer it too.


def test_a_served_openai_with_raw_response_has_the_body_as_properties() -> None:
    # openai's with_raw_response is the legacy response: text and content are properties, there is no json().
    # CrewAI (1.15.54) reads raw.text before raw.parse(), to catch a gateway error returned with status 200.
    import json

    def call(client):
        raw = client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        assert not hasattr(raw, "json")
        assert raw.content == raw.text.encode("utf-8")
        return json.loads(raw.text), raw.parse()

    r8, rec = record(call, [lambda m: m.json(chat_completion())])
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, completion = result.outcome.value
    assert body["object"] == "chat.completion"
    assert body["choices"][0]["message"] == {"role": "assistant", "content": "Sunny, 21°C"}
    # A served reply is rebuilt from what was recorded: its body has the same message, not the same bytes.
    assert body["choices"][0]["message"] == rec.outcome.value[0]["choices"][0]["message"]
    assert completion.choices[0].message.content == "Sunny, 21°C"


async def test_an_async_served_openai_with_raw_response_has_the_body_as_properties() -> None:
    import json

    async def call(client):
        raw = await client.chat.completions.with_raw_response.create(model="gpt-4o-mini", messages=MESSAGES)
        assert not hasattr(raw, "json")
        assert raw.content == raw.text.encode("utf-8")
        return json.loads(raw.text), raw.parse()

    r8, _ = make_trace()
    mock = MockLlm("openai").json(chat_completion())
    client = wrap_openai(mock.client(is_async=True), reincarn8=r8)
    rec = await r8.arecord(r8.trace("agent")(lambda: call(client)))
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), reincarn8=r8)
    result = await r8.areplay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, completion = result.outcome.value
    assert body["choices"][0]["message"] == rec.outcome.value[0]["choices"][0]["message"]
    assert completion.choices[0].message.content == "Sunny, 21°C"


@pytest.mark.parametrize("is_async", [False, True])
async def test_a_served_anthropic_with_raw_response_has_the_body_as_the_live_class_reads_it(is_async: bool) -> None:
    import json

    modern = anthropic_major() >= 2

    async def maybe(value):
        return await value if is_async else value

    async def call(client):
        raw = await maybe(client.messages.with_raw_response.create(
            model="claude-sonnet-4-5", max_tokens=100, messages=MESSAGES
        ))
        if modern:
            # anthropic 2.x: the newer response, with text(), json() and read() methods; awaitable when async.
            text = await maybe(raw.text())
            assert await maybe(raw.json()) == json.loads(text)
            assert await maybe(raw.read()) == text.encode("utf-8")
            message = await maybe(raw.parse())
        else:
            # anthropic before 2.x: the legacy response, as openai's.
            text = raw.text
            assert raw.content == text.encode("utf-8")
            message = raw.parse()
        return json.loads(text), message

    r8, _ = make_trace()
    mock = MockLlm("anthropic").json(anthropic_message())
    client = wrap_anthropic(mock.client(is_async), reincarn8=r8)
    rec = await r8.arecord(r8.trace("agent")(lambda: call(client)))
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("anthropic")
    client = wrap_anthropic(offline.client(is_async), reincarn8=r8)
    result = await r8.areplay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, message = result.outcome.value
    assert body["content"] == rec.outcome.value[0]["content"]
    assert body["type"] == "message" and body["content"][0]["text"] == "Sunny in Paris."
    assert message.content[0].text == "Sunny in Paris."


def test_a_served_with_streaming_response_reads_its_body() -> None:
    import json

    def call(client):
        with client.chat.completions.with_streaming_response.create(model="gpt-4o-mini", messages=MESSAGES) as raw:
            body = json.loads(raw.read())
            return body, raw.parse()

    r8, rec = record(call, [lambda m: m.json(chat_completion())])
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, completion = result.outcome.value
    assert body["choices"][0]["message"]["content"] == "Sunny, 21°C"
    assert body["choices"][0]["message"] == rec.outcome.value[0]["choices"][0]["message"]
    assert completion.choices[0].message.content == "Sunny, 21°C"


class _Model:
    """Stands in for a provider's model: to_dict() gives its API JSON, and counts how often it was asked."""

    def __init__(self, body: dict) -> None:
        self._body = body
        self.dumps: list[dict] = []

    def to_dict(self, **options) -> dict:
        self.dumps.append(options)
        return dict(self._body)


def test_a_served_legacy_raw_response_gives_its_body_as_properties_when_read() -> None:
    from reincarn8.llm._common import ServedLegacyRawResponse

    value = _Model({"id": "chatcmpl-1", "object": "chat.completion", "note": "21°C"})
    raw = ServedLegacyRawResponse(value)
    # Nothing is serialized until the body is read, and then with pydantic's warnings off.
    assert value.dumps == [] and raw.headers == {}
    assert raw.text == '{"id": "chatcmpl-1", "object": "chat.completion", "note": "21°C"}'
    assert raw.content == raw.text.encode("utf-8")
    assert value.dumps[0] == {"mode": "json", "warnings": False}
    assert not hasattr(raw, "json")
    assert raw.parse() is value


@pytest.mark.parametrize("is_async", [False, True])
def test_a_served_raw_response_reads_its_body_through_methods(is_async: bool) -> None:
    import asyncio

    from reincarn8.llm._common import ServedRawResponse

    value = _Model({"id": "msg_1", "type": "message"})
    raw = ServedRawResponse(value, async_parse=is_async)
    assert value.dumps == [] and raw.headers == {} and not hasattr(raw, "content")

    def run(result):
        return asyncio.run(result) if is_async else result

    assert run(raw.text()) == '{"id": "msg_1", "type": "message"}'
    assert run(raw.json()) == {"id": "msg_1", "type": "message"}
    assert run(raw.read()) == b'{"id": "msg_1", "type": "message"}'
    assert run(raw.parse()) is value


def test_a_served_stream_has_no_body_to_read() -> None:
    from reincarn8.llm._common import ServedLegacyRawResponse, ServedRawResponse

    with pytest.raises(TypeError, match="no body"):
        ServedLegacyRawResponse(iter([])).text  # noqa: B018
    with pytest.raises(TypeError, match="no body"):
        ServedRawResponse(iter([]), async_parse=False).read()


# -- with_streaming_response's iterators --------------------------------------------------------------------------


@pytest.mark.parametrize("is_async", [False, True])
def test_a_served_raw_response_iterates_its_body_as_the_live_one(is_async: bool) -> None:
    import asyncio
    import inspect

    from reincarn8.llm._common import ServedRawResponse

    body = '{"id": "msg_1", "type": "message"}'
    raw = ServedRawResponse(_Model({"id": "msg_1", "type": "message"}), async_parse=is_async)

    def collect(iterator):
        if is_async:
            assert inspect.isasyncgen(iterator)

            async def drain():
                return [piece async for piece in iterator]

            return asyncio.run(drain())
        assert inspect.isgenerator(iterator)
        return list(iterator)

    assert collect(raw.iter_bytes()) == [body.encode("utf-8")]
    assert collect(raw.iter_text()) == [body]
    assert collect(raw.iter_lines()) == [body]
    assert b"".join(collect(raw.iter_bytes(chunk_size=10))) == body.encode("utf-8")
    assert [len(piece) for piece in collect(raw.iter_bytes(chunk_size=10))] == [10, 10, 10, 4]
    assert "".join(collect(raw.iter_text(chunk_size=8))) == body
    assert not hasattr(raw, "iter_raw")


@pytest.mark.parametrize("is_async", [False, True])
def test_a_served_stream_s_iterators_raise_as_read_does(is_async: bool) -> None:
    import asyncio

    from reincarn8.llm._common import ServedRawResponse

    raw = ServedRawResponse(iter([]), async_parse=is_async)
    for name in ("iter_bytes", "iter_text", "iter_lines"):
        iterator = getattr(raw, name)()
        with pytest.raises(TypeError, match="no body to read; iterate parse"):
            if is_async:

                async def first(it=iterator):
                    return await it.__anext__()

                asyncio.run(first())
            else:
                next(iterator)


def test_the_iterators_match_the_live_response_classes() -> None:
    """The served response has every iterator the installed SDKs' APIResponse has, sync and async alike."""
    import inspect

    from reincarn8.llm._common import ServedRawResponse

    sync_served = ServedRawResponse("v", async_parse=False)
    async_served = ServedRawResponse("v", async_parse=True)
    for provider in ("openai", "anthropic"):
        module = pytest.importorskip(f"{provider}._response")
        for live, served, check in (
            (module.APIResponse, sync_served, inspect.isgeneratorfunction),
            (module.AsyncAPIResponse, async_served, inspect.isasyncgenfunction),
        ):
            for name in ("iter_bytes", "iter_text", "iter_lines"):
                assert check(getattr(live, name)) and check(getattr(served, name)), (provider, name)
                live_params = list(inspect.signature(getattr(live, name)).parameters)[1:]
                assert list(inspect.signature(getattr(served, name)).parameters) == live_params, (provider, name)
            assert hasattr(live, "iter_raw") == hasattr(served, "iter_raw")


def test_a_served_with_streaming_response_iterates_its_body() -> None:
    import json

    def call(client):
        with client.chat.completions.with_streaming_response.create(model="gpt-4o-mini", messages=MESSAGES) as raw:
            body = json.loads(b"".join(raw.iter_bytes()))
            lines = list(raw.iter_lines())
            return body, lines, raw.parse()

    r8, rec = record(call, [lambda m: m.json(chat_completion())])
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert result.divergences == [] and result.calls["cached"] == 1
    body, lines, completion = result.outcome.value
    assert body["choices"][0]["message"]["content"] == "Sunny, 21°C"
    assert [json.loads(line) for line in lines] == [body]
    assert completion.choices[0].message.content == "Sunny, 21°C"


async def test_an_async_served_with_streaming_response_iterates_its_body() -> None:
    import json

    async def call(client):
        async with client.chat.completions.with_streaming_response.create(
            model="gpt-4o-mini", messages=MESSAGES
        ) as raw:
            text = "".join([piece async for piece in raw.iter_text()])
            return json.loads(text), await raw.parse()

    r8, rec = record(call, [lambda m: m.json(chat_completion())], is_async=True)
    rec = await rec if hasattr(rec, "__await__") else rec
    assert rec.outcome.ok, rec.outcome.error
    offline = MockLlm("openai")
    client = wrap_openai(offline.client(is_async=True), reincarn8=r8)
    result = await r8.areplay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    body, completion = result.outcome.value
    assert body["choices"][0]["message"]["content"] == "Sunny, 21°C"
    assert completion.choices[0].message.content == "Sunny, 21°C"
