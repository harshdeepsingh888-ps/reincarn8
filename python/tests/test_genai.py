"""wrap_genai: the real google-genai client on a fake transport (httpx.MockTransport), against the contract fixtures
both SDKs pass (fixtures/contract/genai-calls.json and genai-cost.json), and the replay of what it records."""

from __future__ import annotations

import asyncio
import copy
import json
import sys
from pathlib import Path
from typing import Any

import pytest

if sys.version_info < (3, 11):
    pytest.skip("google-genai's dev extra installs on Python 3.11 and later only", allow_module_level=True)
genai = pytest.importorskip("google.genai", reason="google-genai is not installed: pip install -e 'python[dev]'")
httpx = pytest.importorskip("httpx", reason="httpx is not installed: pip install -e 'python[dev]'")

from google.genai import errors, types  # noqa: E402

from helpers import make_trace  # noqa: E402
from reincarn8 import ReplaySetupError, create_mask, wrap_genai  # noqa: E402
from reincarn8.llm._genai import to_json  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
CALLS = json.loads((ROOT / "fixtures" / "contract" / "genai-calls.json").read_text("utf-8"))["cases"]
COSTS = json.loads((ROOT / "fixtures" / "contract" / "genai-cost.json").read_text("utf-8"))["cases"]
CHUNKS = "reincarn8.genai.chunks"
RESPONSE = "reincarn8.genai.response"
_ENV = ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT",
        "GOOGLE_CLOUD_LOCATION", "GOOGLE_GENAI_HTTP_CLIENT")


@pytest.fixture(autouse=True)
def _no_google_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in _ENV:
        monkeypatch.delenv(name, raising=False)


class FakeGemini:
    """Answers each request with the next reply: a JSON body, a list of stream events, or (status, body)."""

    def __init__(self, replies: list[Any] | None = None) -> None:
        self.replies = list(replies or [])
        self.requests: list[dict[str, Any]] = []

    def handler(self, request: Any) -> Any:
        self.requests.append({"url": str(request.url), "body": json.loads(request.content or b"null"),
                              "headers": dict(request.headers)})
        if not self.replies:
            raise AssertionError(f"unexpected request to {request.url}")
        reply = self.replies.pop(0)
        if isinstance(reply, tuple):
            status, body = reply
            return httpx.Response(status, json=body)
        if isinstance(reply, list):
            text = "".join(f"data: {json.dumps(event)}\n\n" for event in reply)
            return httpx.Response(200, content=text.encode(), headers={"content-type": "text/event-stream"})
        return httpx.Response(200, json=reply)

    def client(self, vertexai: bool = False) -> Any:
        options = {"client_args": {"transport": httpx.MockTransport(self.handler)},
                   "async_client_args": {"transport": httpx.MockTransport(self.handler)}}
        if vertexai:
            return genai.Client(vertexai=True, api_key="secret-test-key", http_options=options)
        return genai.Client(api_key="secret-test-key", http_options=options)


def served_json(value: Any) -> Any:
    """What the caller got, as the fixtures' `served` writes it. The one Python difference: generate_content
    sets automatic_function_calling_history=[] on a call where no tool ran (asserted on its own below)."""
    if isinstance(value, list):
        return [served_json(item) for item in value]
    record = to_json(value, exclude={"parsed"})
    if record.get("sdkHttpResponse") is not None:
        record["sdkHttpResponse"] = {"headers": {}}
    if record.get("automaticFunctionCallingHistory") == []:
        del record["automaticFunctionCallingHistory"]
    return record


def _tool_for(case: dict[str, Any]) -> Any:
    response = case["automaticTool"]["response"]
    assert list(response) == ["result"]  # the client wraps a callable's return value as {"result": ...}

    def get_weather(city: str) -> str:
        """The weather in a city."""
        return response["result"]

    return get_weather


def _request(case: dict[str, Any]) -> dict[str, Any]:
    request = copy.deepcopy(case["request"])
    if "automaticTool" in case:
        request["config"] = {**request.get("config", {}), "tools": [_tool_for(case)]}
    return request


def _call(client: Any, case: dict[str, Any], is_async: bool) -> Any:
    request = _request(case)
    streamed = case["method"] == "generateContentStream"
    if not is_async:
        models = client.models
        return list(models.generate_content_stream(**request)) if streamed else models.generate_content(**request)

    async def run() -> Any:
        models = client.aio.models
        if streamed:
            return [chunk async for chunk in await models.generate_content_stream(**request)]
        return await models.generate_content(**request)

    return asyncio.run(run())


def _llm_spans(spans: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [span for span in spans if span["kind"] == "llm"]


def record_case(case: dict[str, Any], is_async: bool, **options: Any) -> tuple[Any, Any, Any, FakeGemini]:
    r8, transport = make_trace(**options)
    fake = FakeGemini(case["replies"])
    client = wrap_genai(fake.client(case.get("vertexai", False)), reincarn8=r8)
    rec = r8.record(r8.trace("agent")(lambda: _call(client, case, is_async)))
    assert rec.outcome.ok, rec.outcome.error
    return r8, transport, rec, fake


def replay_case(r8: Any, case: dict[str, Any], cassette: dict[str, Any], is_async: bool) -> Any:
    offline = FakeGemini()
    client = wrap_genai(offline.client(case.get("vertexai", False)), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: _call(client, case, is_async)), cassette=cassette)
    assert offline.requests == []
    assert result.outcome.ok, result.outcome.error
    assert result.divergences == []
    return result


def assert_span(span: dict[str, Any], case: dict[str, Any]) -> None:
    expected = case["expected"]
    for key in ("name", "status", "provider", "model", "inputTokens", "outputTokens"):
        assert span.get(key) == expected.get(key), key
    # The input exactly, as JSON: a cassette's input is compared across SDKs.
    assert json.dumps(span["input"], sort_keys=True) == json.dumps(expected["input"], sort_keys=True)
    if "output" in expected:
        assert span["output"] == expected["output"]
    else:
        assert "output" not in span
    if "error" in expected:
        assert {key: span["error"][key] for key in ("type", "message")} == expected["error"]
    attributes = dict(span["attributes"])
    chunks = attributes.pop(CHUNKS, None)
    assert attributes == expected["attributes"]
    if case["method"] == "generateContentStream":
        assert chunks == case["served"]
    else:
        assert chunks is None


CASE_IDS = [case["name"] for case in CALLS]


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
@pytest.mark.parametrize("case", CALLS, ids=CASE_IDS)
def test_the_span_and_its_replay_match_the_shared_fixture(case: dict[str, Any], is_async: bool) -> None:
    r8, transport, rec, fake = record_case(case, is_async)
    assert served_json(rec.outcome.value) == case["served"]
    assert len(fake.requests) == len(case["replies"])
    assert r8.flush(5)
    [span] = _llm_spans(transport.spans)
    assert_span(span, case)

    result = replay_case(r8, case, rec.cassette, is_async)
    assert served_json(result.outcome.value) == case["served"]
    assert r8.flush(5)
    [served] = [s for s in _llm_spans(transport.spans) if s["traceId"] == result.trace_id]
    assert served["status"] == case["expected"]["status"]
    assert served.get("output") == span.get("output") and ("output" in served) == ("output" in span)
    for key in (RESPONSE, CHUNKS):
        assert served["attributes"].get(key) == span["attributes"].get(key)
    assert "inputTokens" not in served and "outputTokens" not in served
    assert "reincarn8.genai.usage_scope" not in served["attributes"]


def typescript_cassette(case: dict[str, Any]) -> dict[str, Any]:
    """The cassette @google/genai's wrapGenAI records for the case: the fixture's `expected` is its span, and a
    streamed call's chunks are `served`."""
    expected = copy.deepcopy(case["expected"])
    attributes = expected.pop("attributes")
    if case["method"] == "generateContentStream":
        attributes[CHUNKS] = copy.deepcopy(case["served"])
    usage = {"inputTokens": expected.pop("inputTokens", None), "outputTokens": expected.pop("outputTokens", None),
             "costUsd": None}
    root = {"spanId": "a" * 16, "parentSpanId": None, "name": "agent", "kind": "agent", "sequence": 0,
            "startTime": "2026-12-24T09:00:00.000Z", "endTime": "2026-12-24T09:00:01.000Z", "status": "ok",
            "attributes": {}, "model": None, "provider": None,
            "usage": {"inputTokens": None, "outputTokens": None, "costUsd": None}}
    llm = {"spanId": "b" * 16, "parentSpanId": "a" * 16, "kind": "llm", "sequence": 1,
           "startTime": "2026-12-24T09:00:00.100Z", "endTime": "2026-12-24T09:00:00.900Z",
           **expected, "attributes": attributes, "usage": usage}
    trace = {"traceId": "1" * 32, "name": "agent", "status": "ok", "startedAt": root["startTime"],
             "endedAt": root["endTime"], "durationMs": 1000, "spanCount": 2}
    return {"format": "reincarn8.cassette", "version": 1, "exportedAt": root["endTime"], "trace": trace,
            "spans": [root, llm]}


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
@pytest.mark.parametrize("case", CALLS, ids=CASE_IDS)
def test_a_typescript_recording_replays_in_python(case: dict[str, Any], is_async: bool) -> None:
    r8, _ = make_trace()
    offline = FakeGemini()
    client = wrap_genai(offline.client(case.get("vertexai", False)), reincarn8=r8)

    def agent() -> Any:
        with r8.trace("agent"):  # a root with no input, as the TypeScript recording has
            return _call(client, case, is_async)

    result = r8.replay(agent, cassette=typescript_cassette(case))
    assert offline.requests == [] and result.divergences == [] and result.outcome.ok, result.outcome.error
    assert served_json(result.outcome.value) == case["served"]


@pytest.mark.parametrize("case", COSTS, ids=[case["name"] for case in COSTS])
def test_usage_becomes_tokens_as_the_cost_fixture_says(case: dict[str, Any]) -> None:
    reply = {"candidates": [{"content": {"role": "model", "parts": [{"text": "ok"}]}, "finishReason": "STOP"}],
             "usageMetadata": case["usageMetadata"], "modelVersion": case["model"], "responseId": "resp-cost"}
    r8, transport = make_trace()
    fake = FakeGemini([reply])
    client = wrap_genai(fake.client(case.get("vertexai", False)), reincarn8=r8)
    r8.trace("agent")(lambda: client.models.generate_content(model=case["model"], contents="hi"))()
    assert r8.flush(5)
    [span] = _llm_spans(transport.spans)
    expected = case["span"]
    assert span["provider"] == expected["provider"]
    assert span.get("inputTokens") == expected["inputTokens"]
    assert span.get("outputTokens") == expected["outputTokens"]
    usage_keys = ("gen_ai.usage.cache_read.input_tokens", "reincarn8.llm.service_tier")
    assert {k: span["attributes"][k] for k in usage_keys if k in span["attributes"]} == expected["attributes"]


# -- behaviour beyond the fixtures ---------------------------------------------------------------------------------

MODEL = "gemini-2.5-flash"


def function_call_reply(response_id: str | None = "resp-fc") -> dict[str, Any]:
    reply: dict[str, Any] = {
        "candidates": [{"content": {"role": "model", "parts": [{"functionCall": {"name": "get_weather",
                                                                                  "args": {"city": "Paris"}}}]},
                        "finishReason": "STOP", "index": 0}],
        "usageMetadata": {"promptTokenCount": 30, "candidatesTokenCount": 8, "totalTokenCount": 38},
        "modelVersion": MODEL,
    }
    if response_id is not None:
        reply["responseId"] = response_id
    return reply


def text_reply(text: str, response_id: str | None = "resp-text") -> dict[str, Any]:
    reply: dict[str, Any] = {
        "candidates": [{"content": {"role": "model", "parts": [{"text": text}]}, "finishReason": "STOP", "index": 0}],
        "usageMetadata": {"promptTokenCount": 45, "candidatesTokenCount": 4, "totalTokenCount": 49},
        "modelVersion": MODEL,
    }
    if response_id is not None:
        reply["responseId"] = response_id
    return reply


def chunk(text: str) -> dict[str, Any]:
    return {"candidates": [{"content": {"role": "model", "parts": [{"text": text}]}}], "modelVersion": MODEL}


def get_weather(city: str) -> str:
    """The weather in a city."""
    return "Sunny"


def record_and_replay(replies: list[Any], call: Any, **options: Any) -> tuple[Any, Any, Any, FakeGemini]:
    """Records call(client) with the replies, then replays it with a client that has none."""
    r8, transport = make_trace(**options)
    fake = FakeGemini(replies)
    client = wrap_genai(fake.client(), reincarn8=r8)
    rec = r8.record(r8.trace("agent")(lambda: call(client)))
    assert rec.outcome.ok, rec.outcome.error
    offline = FakeGemini()
    client = wrap_genai(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == [] and result.divergences == [], result.divergences
    assert result.outcome.ok, result.outcome.error
    assert r8.flush(5)
    return rec, result, transport, fake


#: config, replies, the history a live call returns (a length for a whole one), whether the span is marked afc.
HISTORY_CASES = {
    "no tools": (None, [text_reply("Hi")], [], False),
    "disable=True": ({"tools": [get_weather], "automatic_function_calling": {"disable": True}},
                     [function_call_reply()], None, False),
    "a function_declarations tool": ({"tools": [{"function_declarations": [{"name": "get_weather"}]}]},
                                     [function_call_reply()], None, False),
    "maximum_remote_calls=1": ({"tools": [get_weather], "automatic_function_calling": {"maximum_remote_calls": 1}},
                               [function_call_reply()], [], True),
    "callables": ({"tools": [get_weather]}, [function_call_reply(), text_reply("It is sunny.")], 3, True),
    "ignore_call_history": ({"tools": [get_weather], "automatic_function_calling": {"ignore_call_history": True}},
                            [function_call_reply(), text_reply("It is sunny.")], None, True),
}


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
@pytest.mark.parametrize("name", list(HISTORY_CASES))
def test_a_replay_gives_the_automatic_function_calling_history_a_live_call_gives(name: str, is_async: bool) -> None:
    config, replies, expected, afc = HISTORY_CASES[name]

    def call(client: Any) -> Any:
        if is_async:
            response = asyncio.run(client.aio.models.generate_content(model=MODEL, contents="Hi", config=config))
        else:
            response = client.models.generate_content(model=MODEL, contents="Hi", config=config)
        return to_json(response.automatic_function_calling_history)

    rec, result, _, _ = record_and_replay(replies, call)
    assert result.outcome.value == rec.outcome.value
    live = rec.outcome.value
    assert (len(live) if isinstance(expected, int) else live) == expected
    [llm] = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    assert ("reincarn8.genai.afc" in llm["attributes"]) is afc
    assert ("reincarn8.genai.usage_scope" in llm["attributes"]) is afc


def test_wrapping_twice_records_each_call_once_and_returns_the_same_client() -> None:
    r8, transport = make_trace()
    fake = FakeGemini([text_reply("Hi")])
    client = fake.client()
    assert wrap_genai(wrap_genai(client, reincarn8=r8), reincarn8=r8) is client
    r8.trace("agent")(lambda: client.models.generate_content(model=MODEL, contents="Hi"))()
    assert r8.flush(5)
    assert len(_llm_spans(transport.spans)) == 1


def test_a_chat_gives_a_span_per_round_trip_and_a_wrapped_tool_is_served_in_its_replay() -> None:
    r8, _ = make_trace()
    ran: list[str] = []

    @r8.span(kind="tool")
    def get_weather(city: str) -> str:
        """The weather in a city."""
        ran.append(city)
        return "Sunny"

    def agent(client: Any) -> str:
        chat = client.chats.create(model=MODEL, config={"tools": [get_weather]})
        return chat.send_message("Weather in Paris?").text

    fake = FakeGemini([function_call_reply(), text_reply("It is sunny.")])
    rec = r8.record(r8.trace("agent")(lambda: agent(wrap_genai(fake.client(), reincarn8=r8))))
    assert rec.outcome.value == "It is sunny." and ran == ["Paris"]
    llm = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    assert [span["usage"]["inputTokens"] for span in llm] == [30, 45]
    # The chat runs the tool itself, between the two calls, with automatic function calling off for each.
    assert all("reincarn8.genai.afc" not in span["attributes"] for span in llm)

    offline = FakeGemini()
    result = r8.replay(r8.trace("agent")(lambda: agent(wrap_genai(offline.client(), reincarn8=r8))),
                       cassette=rec.cassette)
    assert result.outcome.value == "It is sunny." and result.divergences == [] and offline.requests == []
    assert ran == ["Paris"]  # served: the tool did not run again


def test_an_automatic_function_calling_stream_without_response_ids_describes_its_last_round_trip() -> None:
    ran: list[str] = []
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def get_weather(city: str) -> str:
        """The weather in a city."""
        ran.append(city)
        return "Sunny"

    function_call = function_call_reply(None)
    del function_call["candidates"][0]["finishReason"], function_call["candidates"][0]["index"]

    def call(client: Any) -> list[str]:
        config = {"tools": [get_weather]}
        stream = client.models.generate_content_stream(model=MODEL, contents="Weather?", config=config)
        return [chunk.text or "" for chunk in stream if chunk.candidates[0].content.parts[0].text is not None]

    fake = FakeGemini([[function_call], [chunk("It is "), chunk("sunny.")]])
    client = wrap_genai(fake.client(), reincarn8=r8)
    rec = r8.record(r8.trace("agent")(lambda: call(client)))
    assert rec.outcome.value == ["It is ", "sunny."] and ran == ["Paris"] and len(fake.requests) == 2
    [llm] = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    [tool] = [span for span in rec.cassette["spans"] if span["kind"] == "tool"]
    assert tool["parentSpanId"] == llm["spanId"]  # the client runs the tool inside the stream's next()
    assert llm["output"] == {"role": "model", "parts": [{"text": "It is sunny."}]}
    assert llm["attributes"]["reincarn8.genai.afc"] is True
    assert len(llm["attributes"][CHUNKS]) == 3

    offline = FakeGemini()
    client = wrap_genai(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert result.outcome.value == ["It is ", "sunny."] and result.divergences == [] and offline.requests == []
    assert ran == ["Paris"]


THREE_CHUNKS = [chunk("One "), chunk("two "), chunk("three.")]


def _stopped_span(stop: str) -> dict[str, Any]:
    r8, transport = make_trace()
    client = wrap_genai(FakeGemini([THREE_CHUNKS]).client(), reincarn8=r8)

    def sync_agent() -> None:
        stream = client.models.generate_content_stream(model=MODEL, contents="Count")
        for index, _ in enumerate(stream):
            if index == 1:
                break
        if stop == "close":
            stream.close()
        else:
            del stream  # the generator is closed when it is let go

    async def async_agent() -> None:
        stream = await client.aio.models.generate_content_stream(model=MODEL, contents="Count")
        index = 0
        async for _ in stream:
            if index == 1:
                break
            index += 1
        await stream.aclose()

    if stop == "aclose":
        r8.trace("agent")(lambda: asyncio.run(async_agent()))()
    else:
        r8.trace("agent")(sync_agent)()
    assert r8.flush(5)
    [span] = _llm_spans(transport.spans)
    return span


@pytest.mark.parametrize("stop", ["break", "close", "aclose"])
def test_a_stream_stopped_early_ends_its_span_as_an_abandoned_stream(stop: str) -> None:
    span = _stopped_span(stop)
    assert span["status"] == "ok"
    assert span["attributes"]["reincarn8.stream.incomplete"] is True
    assert span["output"] == {"role": "model", "parts": [{"text": "One two "}]}
    assert len(span["attributes"][CHUNKS]) == 2


def test_a_pydantic_response_schema_is_recorded_as_the_request_carries_it_and_parsed_on_replay() -> None:
    import pydantic

    class City(pydantic.BaseModel):
        name: str

    config = {"response_mime_type": "application/json", "response_schema": City}

    def call(client: Any) -> Any:
        return client.models.generate_content(model=MODEL, contents="A city?", config=config).parsed

    rec, result, _, fake = record_and_replay([text_reply('{"name": "Paris"}')], call)
    assert rec.outcome.value == City(name="Paris")
    assert isinstance(result.outcome.value, City) and result.outcome.value == City(name="Paris")
    [llm] = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    recorded = llm["input"]["config"]["responseSchema"]
    from google.genai import _transformers

    assert recorded == to_json(_transformers.t_schema(None, City))
    assert recorded["properties"]["name"]["type"] == "STRING"
    sent = fake.requests[0]["body"]["generationConfig"]["responseSchema"]
    assert sent["type"] == recorded["type"] == "OBJECT" and sent["properties"] == recorded["properties"]


def test_a_cassette_recorded_with_a_config_dict_replays_a_call_with_a_config_object() -> None:
    r8, _ = make_trace()
    fake = FakeGemini([text_reply("Hi")])
    client = wrap_genai(fake.client(), reincarn8=r8)
    rec = r8.record(r8.trace("agent")(
        lambda: client.models.generate_content(model=MODEL, contents="Hi", config={"temperature": 0}).text))
    offline = wrap_genai(FakeGemini().client(), reincarn8=r8)
    config = types.GenerateContentConfig(temperature=0)
    result = r8.replay(r8.trace("agent")(
        lambda: offline.models.generate_content(model=MODEL, contents="Hi", config=config).text), cassette=rec.cassette)
    assert result.outcome.value == "Hi" and result.divergences == []


def _error_facts(error: BaseException) -> tuple[Any, ...]:
    return (type(error).__name__, isinstance(error, errors.ClientError), isinstance(error, errors.ServerError),
            getattr(error, "code", None), getattr(error, "status", None), str(error))


def test_an_api_error_is_raised_again_as_google_genai_s_own_class() -> None:
    body = {"error": {"code": 429, "message": "slow down", "status": "RESOURCE_EXHAUSTED"}}

    def call(client: Any) -> Any:
        try:
            client.models.generate_content(model=MODEL, contents="Hi")
        except errors.APIError as error:
            return _error_facts(error)
        return None

    rec, result, transport, _ = record_and_replay([(429, body)], call)
    assert rec.outcome.value[:5] == ("ClientError", True, False, 429, "RESOURCE_EXHAUSTED")
    assert result.outcome.value == rec.outcome.value
    [recorded, served] = _llm_spans(transport.spans)
    assert served["error"]["type"] == recorded["error"]["type"] == "ClientError"
    assert served["error"]["message"] == recorded["error"]["message"]


def test_a_typescript_api_error_is_raised_as_a_client_error() -> None:
    case = next(case for case in CALLS if case["name"] == "plain")
    cassette = typescript_cassette(case)
    llm = cassette["spans"][1]
    message = json.dumps({"error": {"code": 429, "message": "slow down", "status": "RESOURCE_EXHAUSTED"}})
    llm.update(status="error", error={"type": "ApiError", "message": message, "status": 429})
    for key in ("output", "model"):
        llm.pop(key, None)
    r8, _ = make_trace()
    client = wrap_genai(FakeGemini().client(), reincarn8=r8)

    def agent() -> Any:
        with r8.trace("agent"):
            try:
                _call(client, case, False)
            except errors.ClientError as error:
                return type(error).__name__, error.code, error.status, error.message, str(error)
        return None

    result = r8.replay(agent, cassette=cassette)
    assert result.outcome.value == ("ApiError", 429, "RESOURCE_EXHAUSTED", "slow down", message)


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_a_stream_that_breaks_off_is_served_with_its_chunks_then_its_error(is_async: bool) -> None:
    events = [chunk("a"), {"error": {"code": 500, "message": "boom", "status": "INTERNAL"}}]

    def call(client: Any) -> Any:
        texts: list[str] = []

        async def consume_async() -> None:
            async for item in await client.aio.models.generate_content_stream(model=MODEL, contents="Hi"):
                texts.append(item.text)

        try:
            if is_async:
                asyncio.run(consume_async())
            else:
                for item in client.models.generate_content_stream(model=MODEL, contents="Hi"):
                    texts.append(item.text)
        except errors.APIError as error:
            return texts, _error_facts(error)
        return texts, None

    rec, result, transport, _ = record_and_replay([events], call)
    assert rec.outcome.value[0] == ["a"] and rec.outcome.value[1][:5] == ("ServerError", False, True, 500, "INTERNAL")
    assert result.outcome.value == rec.outcome.value
    recorded = _llm_spans(transport.spans)[0]
    assert recorded["status"] == "error" and len(recorded["attributes"][CHUNKS]) == 1


def test_the_api_key_and_the_http_headers_are_not_recorded() -> None:
    case = next(case for case in CALLS if case["name"] == "plain")
    _, _, rec, fake = record_case(case, False)
    assert fake.requests[0]["headers"]["x-goog-api-key"] == "secret-test-key"
    text = json.dumps(rec.cassette)
    assert "secret-test-key" not in text and "x-goog-api-key" not in text.lower()


def test_capture_content_false_records_the_response_metadata_only() -> None:
    case = next(case for case in CALLS if case["name"] == "plain")
    r8, transport = make_trace(capture_content=False)
    client = wrap_genai(FakeGemini(case["replies"]).client(), reincarn8=r8)
    r8.trace("agent")(lambda: _call(client, case, False))()
    assert r8.flush(5)
    [span] = _llm_spans(transport.spans)
    assert "input" not in span and "output" not in span
    assert span["attributes"][RESPONSE] == {
        "responseId": "resp-plain", "modelVersion": MODEL,
        "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2, "thoughtsTokenCount": 6,
                          "totalTokenCount": 13},
        "candidates": [{"index": 0, "finishReason": "STOP",
                        "safetyRatings": [{"category": "HARM_CATEGORY_HARASSMENT", "probability": "NEGLIGIBLE"}]}],
    }


def test_importing_reincarn8_does_not_import_google_genai() -> None:
    import subprocess

    source = str(Path(__file__).resolve().parents[1] / "src")
    code = ("import sys; sys.path.insert(0, sys.argv[1]); import reincarn8; reincarn8.wrap_genai; "
            "assert 'google.genai' not in sys.modules and 'google' not in sys.modules, sorted(sys.modules)")
    subprocess.run([sys.executable, "-I", "-c", code, source], check=True, stdin=subprocess.DEVNULL, timeout=60)


def test_a_recording_whose_chunks_were_cut_is_refused() -> None:
    r8, _ = make_trace(max_payload_bytes=1024)
    replies = [[chunk("x" * 400) for _ in range(6)]]
    fake = FakeGemini(replies)
    client = wrap_genai(fake.client(), reincarn8=r8)

    def call(client: Any) -> list[str]:
        return [item.text for item in client.models.generate_content_stream(model=MODEL, contents="Hi")]

    rec = r8.record(r8.trace("agent")(lambda: call(client)))
    [llm] = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    assert CHUNKS in llm["attributes"]["reincarn8.truncated_fields"]
    offline = wrap_genai(FakeGemini().client(), reincarn8=r8)
    with pytest.raises(ReplaySetupError, match="its output was cut by max_payload_bytes"):
        r8.replay(r8.trace("agent")(lambda: call(offline)), cassette=rec.cassette)


def test_snake_case_dicts_are_recorded_with_the_api_s_names_and_replay_across_forms() -> None:
    snake_config = {"response_mime_type": "text/plain", "thinking_config": {"thinking_budget": 0},
                    "safety_settings": [{"category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_NONE"}],
                    "labels": {"team_name": "x"}}
    camel_config = {"responseMimeType": "text/plain", "thinkingConfig": {"thinkingBudget": 0},
                    "safetySettings": [{"category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_NONE"}],
                    "labels": {"team_name": "x"}}
    object_config = types.GenerateContentConfig(**snake_config)
    snake_contents = [{"role": "user", "parts": [{"text": "Hi"}, {"inline_data": {"mime_type": "text/plain",
                                                                                    "data": b"abc"}}]}]
    camel_contents = [{"role": "user", "parts": [{"text": "Hi"}, {"inlineData": {"mimeType": "text/plain",
                                                                                   "data": "YWJj"}}]}]
    object_contents = [types.Content(role="user", parts=[types.Part(text="Hi"),
                                                         types.Part.from_bytes(data=b"abc", mime_type="text/plain")])]
    forms = [(snake_config, snake_contents), (camel_config, camel_contents), (object_config, object_contents)]
    r8, _ = make_trace()
    cassettes = []
    for config, contents in forms:
        client = wrap_genai(FakeGemini([text_reply("Hi")]).client(), reincarn8=r8)
        rec = r8.record(r8.trace("agent")(
            lambda c=client, k=config, m=contents: c.models.generate_content(model=MODEL, contents=m, config=k).text))
        assert rec.outcome.ok, rec.outcome.error
        cassettes.append(rec.cassette)
    inputs = [next(s for s in c["spans"] if s["kind"] == "llm")["input"] for c in cassettes]
    assert inputs[0] == inputs[1] == inputs[2]
    assert inputs[0]["config"]["thinkingConfig"] == {"thinkingBudget": 0}
    assert inputs[0]["config"]["labels"] == {"team_name": "x"}  # a free-form field keeps its keys
    assert inputs[0]["contents"][0]["parts"][1] == {"inlineData": {"mimeType": "text/plain", "data": "YWJj"}}
    for cassette in cassettes:
        for config, contents in forms:
            client = wrap_genai(FakeGemini().client(), reincarn8=r8)
            result = r8.replay(r8.trace("agent")(
                lambda c=client, k=config, m=contents: c.models.generate_content(model=MODEL, contents=m,
                                                                                 config=k).text), cassette=cassette)
            assert result.outcome.value == "Hi" and result.divergences == [], result.divergences


def continuation_hop(text: str, reason: str, response_id: str, prompt: int, token: str | None = None) -> Any:
    candidate: dict[str, Any] = {"content": {"role": "model", "parts": [{"text": text}]}, "finishReason": reason}
    if token is not None:
        candidate["continuationToken"] = token
    return {"candidates": [candidate], "modelVersion": MODEL, "responseId": response_id,
            "usageMetadata": {"promptTokenCount": prompt, "candidatesTokenCount": 2, "totalTokenCount": prompt + 2}}


@pytest.mark.parametrize("streamed", [False, True], ids=["generate_content", "stream"])
def test_an_automatic_continuation_is_one_answer(streamed: bool) -> None:
    first = continuation_hop("Hel", "CONTINUATION", "resp-1", 10, "dG9rZW4=")
    second = continuation_hop("lo", "STOP", "resp-2", 12)

    def call(client: Any) -> Any:
        if streamed:
            return [item.text for item in client.models.generate_content_stream(model=MODEL, contents="Hi")]
        response = client.models.generate_content(model=MODEL, contents="Hi")
        return response.text, response.usage_metadata.prompt_token_count, response.initial_prompt_token_count

    rec, result, _, fake = record_and_replay([[first], [second]] if streamed else [first, second], call)
    assert len(fake.requests) == 2
    assert result.outcome.value == rec.outcome.value == (["Hel", "lo"] if streamed else ("Hello", 22, 10))
    [llm] = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    assert "".join(part["text"] for part in llm["output"]["parts"]) == "Hello"
    assert llm["usage"]["inputTokens"] == 22
    assert llm["attributes"][RESPONSE]["initialPromptTokenCount"] == 10


def test_an_automatic_function_calling_stream_ignoring_its_history_ends_round_trips_at_a_new_response_id() -> None:
    config = {"tools": [get_weather], "automatic_function_calling": {"ignore_call_history": True}}
    call_chunk = function_call_reply("resp-1")
    del call_chunk["candidates"][0]["finishReason"], call_chunk["candidates"][0]["index"]
    answer = [{**chunk("It is "), "responseId": "resp-2"}, {**chunk("sunny."), "responseId": "resp-2"}]

    def call(client: Any) -> int:
        return len(list(client.models.generate_content_stream(model=MODEL, contents="Weather?", config=config)))

    rec, result, _, _ = record_and_replay([[call_chunk], answer], call)
    assert rec.outcome.value == result.outcome.value == 3
    [llm] = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    assert llm["output"] == {"role": "model", "parts": [{"text": "It is sunny."}]}


def test_an_async_stream_left_after_a_break_ends_its_span_when_the_event_loop_closes_it() -> None:
    r8, transport = make_trace()
    client = wrap_genai(FakeGemini([THREE_CHUNKS]).client(), reincarn8=r8)

    async def agent() -> None:
        stream = await client.aio.models.generate_content_stream(model=MODEL, contents="Count")
        async for _ in stream:
            break

    r8.trace("agent")(lambda: asyncio.run(agent()))()  # asyncio.run finalizes the generator before it returns
    assert r8.flush(5)
    [span] = _llm_spans(transport.spans)
    assert span["status"] == "ok" and span["attributes"]["reincarn8.stream.incomplete"] is True
    assert span["output"] == {"role": "model", "parts": [{"text": "One "}]}


def test_an_mcp_session_is_recorded_as_a_tool_the_client_runs() -> None:
    from reincarn8.llm._genai import _recorded_config

    session = type("ClientSession", (), {"__module__": "mcp.client.session"})()
    assert _recorded_config({"tools": [session, get_weather]}, None) == {"tools": [{"callableTool": True}] * 2}


def test_a_streamed_chat_replays_with_a_mask_which_hides_an_email_split_over_two_chunks() -> None:
    r8, _ = make_trace(mask=create_mask(emails=True))

    def agent(client: Any) -> list[str]:
        chat = client.chats.create(model=MODEL)
        first = "".join(piece.text for piece in chat.send_message_stream("First"))
        return [first, "".join(piece.text for piece in chat.send_message_stream("Second"))]

    texts = ["Hi Zoë 😀, is b", "ob@example.co", "m", "yours, or al@example.com", "?"]
    # The client keeps a turn only once a chunk says why it finished.
    fake = FakeGemini([[*(chunk(text) for text in texts[:-1]), text_reply(texts[-1])], [text_reply("Done")]])
    rec = r8.record(r8.trace("agent")(lambda: agent(wrap_genai(fake.client(), reincarn8=r8))))
    assert rec.outcome.value == ["".join(texts), "Done"]
    recorded = json.dumps(rec.cassette, ensure_ascii=False)
    assert not any(half in recorded for half in ("is b", "ob@", "example.co", "al@"))
    said = "Hi Zoë 😀, is [masked email], or [masked email]?"
    llm = [span for span in rec.cassette["spans"] if span["kind"] == "llm"]
    assert llm[0]["output"]["parts"][0]["text"] == said
    history = [part["text"] for content in llm[1]["input"]["contents"][1:-1] for part in content["parts"]]
    assert "".join(history) == said
    assert "ob@example.co" in json.dumps(fake.requests[1]["body"])  # the model gets the history as it was

    offline = FakeGemini()
    result = r8.replay(r8.trace("agent")(lambda: agent(wrap_genai(offline.client(), reincarn8=r8))),
                       cassette=rec.cassette)
    assert result.divergences == [] and result.outcome.value == [said, "Done"] and offline.requests == []
