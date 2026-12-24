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
from reincarn8 import ReplaySetupError, wrap_genai  # noqa: E402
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
