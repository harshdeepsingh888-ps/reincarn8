"""Large recordings: what a replay of thousands of steps costs, and that the fast paths give the same answers.

- missing_call messages: each missed call's position among its siblings is computed once per replay, not by sorting
  its siblings again for every missed call. The messages are the old algorithm's, on generated trees.
- js_quote and sanitize_text: the fast paths for ASCII and surrogate-free text give what the old regex-based
  versions gave (JSON.stringify's escapes; NUL and lone surrogates as U+FFFD).
"""

from __future__ import annotations

import json
import random
import re
from typing import Any

import pytest

from _scaling import STRICT_PERF, scaling
from reincarn8._cassette import validate_cassette
from reincarn8._json import js_quote
from reincarn8._replay_messages import missing_call_message
from reincarn8._replay_session import Outcome, ReplaySession, SourceNode, _missing_call, _sibling_positions
from reincarn8._serialize import sanitize_text

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"


def span_id(number: int) -> str:
    return f"{number:016x}"


def cassette(spans: list[dict[str, Any]]) -> dict[str, Any]:
    return validate_cassette({
        "format": "reincarn8.cassette", "version": 1, "exportedAt": "",
        "trace": {"traceId": TRACE_ID, "name": "agent"}, "spans": spans,
    })


def span(number: int, parent: int | None, kind: str, name: str, status: str = "ok") -> dict[str, Any]:
    recorded: dict[str, Any] = {
        "spanId": span_id(number), "parentSpanId": None if parent is None else span_id(parent), "name": name,
        "kind": kind, "sequence": number, "startTime": "2026-01-01T00:00:00Z", "endTime": "2026-01-01T00:00:01Z",
        "status": status, "input": {"step": number}, "output": number,
    }
    if status == "error":
        recorded["error"] = {"message": "failed"}
    return recorded


def session(spans: list[dict[str, Any]]) -> ReplaySession:
    return ReplaySession(cassette(spans), None, (), "error", True)


def old_missing_call(node: SourceNode, nodes: list[SourceNode]) -> str:
    """The algorithm before: sort the node's same-kind, same-name siblings, for every missed call."""
    recorded = node.span
    kind, name, recorded_id = recorded["kind"], recorded["name"], recorded["spanId"]
    candidates = node.parent.children if node.parent is not None else [other for other in nodes if other.parent is None]
    siblings = sorted(
        (other for other in candidates if other.span["kind"] == kind and other.span["name"] == name),
        key=lambda other: other.span["sequence"],
    )
    index = next((i for i, other in enumerate(siblings) if other is node), -1)
    retry = index >= 1 and siblings[index - 1].span.get("status") == "error"
    return missing_call_message(kind, name, recorded_id, max(index, 0) + 1, retry)


def random_tree(rng: random.Random, size: int) -> list[dict[str, Any]]:
    """A root agent and size-1 spans under random earlier agent or function spans, with a few names and kinds,
    some failed, so siblings of one kind and name repeat, nest and retry."""
    spans = [span(0, None, "agent", "agent")]
    parents = [0]
    for number in range(1, size):
        kind = rng.choice(["llm", "tool", "tool", "function", "agent"])
        name = rng.choice(["a", "b", "c"]) if kind != "llm" else "chat"
        status = "error" if rng.random() < 0.2 else "ok"
        spans.append(span(number, rng.choice(parents), kind, name, status))
        if kind in ("function", "agent"):
            parents.append(number)
    return spans


@pytest.mark.parametrize("seed", range(40))
def test_missing_call_messages_are_the_old_algorithms(seed: int) -> None:
    rng = random.Random(seed)
    replay = session(random_tree(rng, rng.randint(2, 120)))
    positions = _sibling_positions(replay.nodes)
    assert len(positions) == len(replay.nodes)
    for node in replay.nodes:
        assert _missing_call(node, positions) == old_missing_call(node, replay.nodes)


@pytest.mark.parametrize("seed", range(10))
def test_finish_reports_the_same_divergences_in_the_same_order(seed: int) -> None:
    rng = random.Random(1000 + seed)
    replay = session(random_tree(rng, 150))
    replay.root_claimed = True
    for node in replay.nodes:
        # The run made some calls; every call under one it made and ran is then expected.
        node.consumed = node.parent is None or rng.random() < 0.4
        node.ran = node.consumed
    expected = [
        (node.span["spanId"], old_missing_call(node, replay.nodes))
        for node in replay.nodes
        if not node.consumed and node.parent is not None and node.parent.consumed and node.parent.ran
    ]
    result = replay.finish(Outcome(ok=True), "0" * 32)
    got = [(d.source_span_id, d.message) for d in result.divergences if d.kind == "missing_call"]
    assert got == expected and expected


def _diverged_at_step_3(steps: int) -> ReplaySession:
    """A flat run of ``steps`` lookups under one agent, where the root and the first two lookups ran."""
    replay = session([span(0, None, "agent", "agent")] + [span(n, 0, "tool", "lookup") for n in range(1, steps + 1)])
    replay.root_claimed = True
    for node in replay.nodes[:3]:
        node.consumed = node.ran = True
    return replay


def _finish(replay: ReplaySession) -> Any:
    return replay.finish(Outcome(ok=False, error=RuntimeError("diverged")), "0" * 32)


def test_finish_scales_linearly_on_a_flat_run_that_diverged_at_step_3_and_under_1_s_at_10000_with_perf() -> None:
    steps = 10_000
    result = _finish(_diverged_at_step_3(steps))
    assert len(result.divergences) == steps - 2
    assert result.divergences[-1].source_span_id == span_id(steps)
    measured = scaling(2_500, _finish, setup=_diverged_at_step_3)
    assert measured.linear, measured.text
    if STRICT_PERF:  # REINCARN8_PERF=1, on a quiet machine
        assert measured.large < 1000, measured.text


def old_js_quote(text: str) -> str:
    """js_quote before the fast paths: json.dumps, then the lone surrogates escaped."""
    lone = re.compile("[\ud800-\udfff]")
    if lone.search(text) is not None:
        text = text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")
    quoted = json.dumps(text, ensure_ascii=False)
    return lone.sub(lambda found: f"\\u{ord(found.group(0)):04x}", quoted)


ALPHABET = [chr(c) for c in range(0x80)] + ["é", "漢", " ", " ", "﻿", "😀", "\ud83d", "\ude00", "\udfff"]


@pytest.mark.parametrize("seed", range(20))
def test_js_quote_writes_what_it_wrote_before(seed: int) -> None:
    rng = random.Random(seed)
    for _ in range(200):
        text = "".join(rng.choice(ALPHABET) for _ in range(rng.randint(0, 40)))
        assert js_quote(text) == old_js_quote(text), repr(text)
    for text in ("", "plain ascii", "\x7f", "a\x7fb", "\x00\x1f\"\\", "😀", "😀", "\ud83d", "x\ude00y"):
        assert js_quote(text) == old_js_quote(text), repr(text)


def old_sanitize_text(text: str) -> str:
    unstorable = re.compile("[\x00\ud800-\udfff]")
    if unstorable.search(text) is None:
        return text
    if re.search("[\ud800-\udfff]", text):
        text = text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")
    return unstorable.sub("\ufffd", text)


@pytest.mark.parametrize("seed", range(20))
def test_sanitize_text_gives_what_it_gave_before(seed: int) -> None:
    rng = random.Random(500 + seed)
    for _ in range(200):
        text = "".join(rng.choice(ALPHABET) for _ in range(rng.randint(0, 40)))
        assert sanitize_text(text) == old_sanitize_text(text), repr(text)
