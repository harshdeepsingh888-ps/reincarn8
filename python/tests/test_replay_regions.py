"""fixtures/contract/replay-regions.json: recorded traces, and which spans a replay serves, runs live, or never
reaches. The same cases as the TypeScript SDK's packages/sdk/test/replay-regions.test.ts (and the viewer's plan),
driven through Python's ReplaySession: the spans' fates, the refused cases by their code, and the replay-option cases,
which the viewer skips but the SDKs must not."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from reincarn8._cassette import validate_cassette
from reincarn8._replay_session import Outcome, ReplaySession, ReplaySetupError, SpanReplay

ROOT = Path(__file__).resolve().parents[2]
CASES = json.loads((ROOT / "fixtures" / "contract" / "replay-regions.json").read_text("utf-8"))["cases"]
TIMES = {"startTime": "2026-01-01T00:00:00.000Z", "endTime": "2026-01-01T00:00:01.000Z"}


def _cassette_of(case: dict[str, Any], attributes: dict[str, Any] | None = None) -> dict[str, Any]:
    """The case's trace as a cassette file holds it; the attributes are every span's."""
    spans = [
        {"spanId": span["spanId"], "parentSpanId": span["parentSpanId"], "name": span["name"], "kind": span["kind"],
         "sequence": span["sequence"], "status": "ok", **TIMES, "output": None, "attributes": dict(attributes or {})}
        for span in case["spans"]
    ]
    return validate_cassette({
        "format": "reincarn8.cassette", "version": 1, "exportedAt": "2026-01-01T00:00:02.000Z",
        "trace": {"traceId": "c" * 32, "name": "trace", "status": "ok", **TIMES}, "spans": spans,
    })


def _session_of(cassette: dict[str, Any], case: dict[str, Any]) -> ReplaySession:
    return ReplaySession(cassette, case["from"], "all", "error", True)


def _fates_of(case: dict[str, Any]) -> dict[str, str]:
    """Makes the recorded calls again, in the order they started, as a run that changed nothing would."""
    session = _session_of(_cassette_of(case), case)
    replays: dict[str, SpanReplay] = {}
    fates: dict[str, str] = {}
    for span in case["spans"]:
        span_id, parent_id = span["spanId"], span["parentSpanId"]
        above = None if parent_id is None else fates.get(parent_id)
        if above in ("served", "inside_served"):
            fates[span_id] = "inside_served"
            continue
        # No call leads to an orphan, and the replayed function starts one trace.
        if (len(replays) > 0) if parent_id is None else (above != "live"):
            fates[span_id] = "not_replayed"
            continue
        live = SimpleNamespace(span_id=span_id, input_payload=None, set_sdk_attribute=lambda _key, _value: None)
        parent = None if parent_id is None else SimpleNamespace(span_id=parent_id, replay=replays[parent_id])
        request = SimpleNamespace(name=span["name"], kind=span["kind"], replay=span.get("replay"), can_serve=True)
        made = session.attach(live, parent, request)
        assert made.source is not None and made.source.span["spanId"] == span_id
        assert made.action != "throw"
        replays[span_id] = made
        fates[span_id] = "served" if made.action == "serve" else "live"
    result = session.finish(Outcome(True, None), "0" * 32)
    # A recorded call the walk did not make would be a missing_call.
    assert result.divergences == []
    assert result.reached_replay_point is (None if case["from"] is None else True)
    return fates


def _needed_of(case: dict[str, Any]) -> list[str]:
    """The spans the session checks before the run: with no output usable, it names each it would have served."""
    try:
        _session_of(_cassette_of(case, {"reincarn8.output.source": "set_output"}), case)
    except ReplaySetupError as error:
        assert error.code == "not_replayable"
        return list(error.span_ids)
    return []


REFUSED = [case for case in CASES if case.get("refused") is not None]
REPLAYED = [case for case in CASES if case.get("refused") is None]


@pytest.mark.parametrize("case", REFUSED, ids=[case["name"] for case in REFUSED])
def test_a_refused_case_is_refused_with_its_code(case: dict[str, Any]) -> None:
    # Where the server gives no cassette, this is the file's own check.
    expected = "invalid_cassette" if case.get("cassette") == 409 else case["code"]
    with pytest.raises(ReplaySetupError) as raised:
        _session_of(_cassette_of(case), case)
    assert raised.value.code == expected


@pytest.mark.parametrize("case", REPLAYED, ids=[case["name"] for case in REPLAYED])
def test_each_span_s_fate_is_the_fixture_s(case: dict[str, Any]) -> None:
    assert _fates_of(case) == {span["spanId"]: span["fate"] for span in case["spans"]}
    # The check before the run does not know the options the calls will have.
    if all("replay" not in span for span in case["spans"]):
        assert _needed_of(case) == [span["spanId"] for span in case["spans"] if span["fate"] == "served"]


def test_each_case_has_a_name_of_its_own_its_spans_in_order_and_a_fate_unless_refused() -> None:
    assert len({case["name"] for case in CASES}) == len(CASES)
    assert len(CASES) >= 31
    for case in CASES:
        ids = [span["spanId"] for span in case["spans"]]
        assert ids == sorted(ids), case["name"]
        assert all(("fate" in span) == (case.get("refused") is None) for span in case["spans"]), case["name"]
