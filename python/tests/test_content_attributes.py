"""Span attributes that hold content (RecordingSpan.set_content_attribute), as packages/sdk/src/tracer.ts
setContentAttribute: cut by max_payload_bytes like the output, and their metadata under capture_content=False."""

from __future__ import annotations

from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import ReplaySetupError
from reincarn8._tracer import StartSpanRequest


def _llm_span(r8: Any, set_attributes: Any) -> None:
    span = r8.tracer.start_span(StartSpanRequest(name="llm", kind="llm", input=("q",), can_serve=True))
    set_attributes(span)
    span.set_output("answer")
    span.end(True)


def _record(r8: Any, set_attributes: Any) -> dict[str, Any]:
    rec = r8.record(r8.trace("agent")(lambda: _llm_span(r8, set_attributes)))
    assert rec.outcome.ok, rec.outcome.error
    return rec.cassette


def _llm(cassette: dict[str, Any]) -> dict[str, Any]:
    return next(span for span in cassette["spans"] if span["name"] == "llm")


def test_a_content_attribute_is_recorded_whole() -> None:
    r8, _ = make_trace()
    llm = _llm(_record(r8, lambda span: span.set_content_attribute("x.response", {"id": "r1"}, {"id": "meta"})))
    assert llm["attributes"]["x.response"] == {"id": "r1"}
    assert "reincarn8.truncated_fields" not in llm["attributes"]


def test_content_attributes_share_max_payload_bytes_and_a_cut_one_is_listed() -> None:
    r8, _ = make_trace(max_payload_bytes=2048)

    def set_attributes(span: Any) -> None:
        span.set_content_attribute("x.first", "a" * 1500)
        span.set_content_attribute("x.second", "b" * 1500)

    llm = _llm(_record(r8, set_attributes))
    assert llm["attributes"]["x.first"] == "a" * 1500
    assert llm["attributes"]["x.second"]["reincarn8.truncated"] is True
    assert llm["attributes"]["reincarn8.truncated_fields"] == ["x.second"]


def test_capture_content_false_records_the_metadata_in_its_place() -> None:
    r8, transport = make_trace(capture_content=False)

    def agent() -> None:
        _llm_span(r8, lambda span: (
            span.set_content_attribute("x.response", {"text": "secret"}, {"id": "r1"}),
            span.set_content_attribute("x.chunks", ["secret"]),
        ))

    r8.trace("agent")(agent)()
    assert r8.flush(5)
    llm = next(span for span in transport.spans if span["name"] == "llm")
    assert llm["attributes"]["x.response"] == {"id": "r1"}
    assert "x.chunks" not in llm["attributes"]


@pytest.mark.parametrize("key", ["reincarn8.genai.response", "reincarn8.genai.chunks"])
def test_a_recording_whose_genai_response_or_chunks_was_cut_is_refused(key: str) -> None:
    r8, _ = make_trace(max_payload_bytes=1024)
    cassette = _record(r8, lambda span: span.set_content_attribute(key, "c" * 5000))
    assert _llm(cassette)["attributes"]["reincarn8.truncated_fields"] == [key]
    with pytest.raises(ReplaySetupError) as raised:
        r8.replay(r8.trace("agent")(lambda: _llm_span(r8, lambda _span: None)), cassette=cassette)
    assert raised.value.code == "not_replayable"
    assert "its output was cut by max_payload_bytes" in str(raised.value)
