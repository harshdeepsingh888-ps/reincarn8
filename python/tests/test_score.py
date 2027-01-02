"""r8.score: packages/sdk/test/score.test.ts, in Python."""

from __future__ import annotations

import json

import pytest

from helpers import FakeTransport, make_trace
from reincarn8 import Reincarn8, Response

RUN = "4bf92f3577b34da6a3ce929d0e0e4736"


def test_sends_the_runs_spans_then_the_score_with_the_key() -> None:
    problems = []
    r8, transport = make_trace(problems=problems)
    with r8.trace("refund agent") as span:
        run = span.trace_id
    assert r8.score(run, "right-amount", False, value=0.2, note="Refunded 20 of 40") is True

    spans, score = transport.requests
    assert spans["url"] == "http://reincarn8.test/v1/spans"
    assert score["url"] == f"http://reincarn8.test/v1/traces/{run}/scores"
    assert score["headers"]["Authorization"] == "Bearer at_test"
    assert score["headers"]["Content-Type"] == "application/json"
    assert score["headers"]["User-Agent"].startswith("reincarn8-sdk-python/")
    assert score["text"] == '{"name":"right-amount","good":false,"value":0.2,"note":"Refunded 20 of 40"}'
    assert problems == []


def test_a_run_sent_earlier_is_scored_without_sending_anything_else_also_after_shutdown() -> None:
    r8, transport = make_trace()
    r8.shutdown()
    assert r8.score(RUN, "tone", good=True) is True
    assert [(r["url"], r["text"]) for r in transport.requests] == [
        (f"http://reincarn8.test/v1/traces/{RUN}/scores", '{"name":"tone","good":true}')
    ]


def test_the_mask_is_applied_to_the_note_and_only_to_it() -> None:
    paths = []

    def mask(text: str, path) -> str:
        paths.append(path)
        return text.replace("ana@example.com", "[masked]")

    r8, transport = make_trace(mask=mask)
    r8.score(RUN, "ana@example.com", False, note="Mailed ana@example.com twice")
    assert json.loads(transport.requests[0]["text"]) == {
        "name": "ana@example.com", "good": False, "note": "Mailed [masked] twice",
    }
    assert paths == [("note",)]


@pytest.mark.parametrize(
    ("answer", "message"),
    [
        (Response(400, {}, '{"error":{"message":"name must be at most 80 characters"}}'), "HTTP 400: {\"error\""),
        (Response(404, {}, "{}"), "no such run (404). Score it once it has ended"),
        (Response(401, {}, ""), "rejected the API key (401); check REINCARN8_API_KEY"),
        (Response(413, {}, ""), "too large (413)"),
    ],
)
def test_what_the_server_refuses_is_reported_and_answers_false(answer: Response, message: str) -> None:
    problems = []
    r8, transport = make_trace(FakeTransport(lambda _n: answer), problems)
    assert r8.score(RUN, "tone", True) is False
    assert len(transport.requests) == 1
    assert [p.type for p in problems] == ["score_failed"]
    assert problems[0].message.startswith(f"Could not score run {RUN}: ") and message in problems[0].message


def test_an_answer_that_got_lost_is_tried_again_three_times_and_no_longer() -> None:
    problems = []

    def lost(_n: int) -> Response:
        raise ConnectionResetError("socket hang up")

    r8, transport = make_trace(FakeTransport(lost), problems)
    assert r8.score(RUN, "tone", True) is False
    assert len(transport.requests) == 3
    assert problems[0].message.endswith("ConnectionResetError: socket hang up, after 3 attempts")


def test_a_server_that_is_starting_is_waited_for_and_a_report_says_so() -> None:
    problems = []
    transport = FakeTransport(lambda n: Response(502, {}, "") if n <= 6 else Response(200, {}, "{}"))
    r8, _ = make_trace(transport, problems)
    assert r8.score(RUN, "tone", True) is True
    assert len(transport.requests) == 7
    assert [p.type for p in problems] == ["server_unavailable"]
    assert "Scoring the run is tried again for up to 60 s" in problems[0].message


def test_never_raises_whatever_it_is_given() -> None:
    problems = []
    r8, transport = make_trace(problems=problems)
    assert r8.score(RUN, "tone", True, value=object()) is False  # type: ignore[arg-type]
    assert transport.requests == []
    assert problems[0].type == "score_failed" and problems[0].message.endswith("cannot be written as JSON")


def test_where_nothing_is_recorded_there_is_nothing_to_score() -> None:
    problems = []
    off = Reincarn8(enabled=False, logger=problems.append)
    with off.trace("agent") as span:
        run = span.trace_id
    assert off.score(run, "tone", True) is False
    assert off.score(run, "tone", True) is False
    assert [p.type for p in problems] == ["disabled"]

    r8, transport = make_trace()
    assert r8.score("0" * 32, "tone", True) is False
    assert transport.requests == []
