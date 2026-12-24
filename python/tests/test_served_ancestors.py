"""Which spans sit inside a served call, in one pass (reincarn8._served_ancestors, a port of the TypeScript SDK's
served-ancestors.ts). find_break's default candidates and the top-level tool calls an expect check counts walked
every span's ancestors, which was quadratic in a deep recording. The old functions are kept below, as they were,
and must agree with the new ones on generated recordings; then a bound on a 3,000-deep one."""

from __future__ import annotations

import random
from collections.abc import Generator
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from _scaling import STRICT_PERF, scaling
from reincarn8._failure_point import failure_point
from reincarn8._find_break import _default_candidates, _replayable_spans
from reincarn8._served_ancestors import outermost_served_ancestors
from reincarn8.testing import _top_level_tools

_SERVED_KINDS = frozenset({"llm", "tool", "retrieval"})
_DEFAULT_KINDS = frozenset({"llm", "tool"})
KINDS = ("llm", "tool", "retrieval", "agent", "function")
T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)


# -- the old functions, verbatim -----------------------------------------------------------------------------------


def old_ancestors(span: dict[str, Any], by_id: dict[str, dict[str, Any]]) -> Generator[dict[str, Any], None, None]:
    seen: set[str] = set()
    parent = span.get("parentSpanId")
    while parent is not None and parent not in seen and parent in by_id:
        seen.add(parent)
        ancestor = by_id[parent]
        yield ancestor
        parent = ancestor.get("parentSpanId")


def old_inside_served(span: dict[str, Any], by_id: dict[str, dict[str, Any]]) -> bool:
    return any(ancestor["kind"] in _SERVED_KINDS for ancestor in old_ancestors(span, by_id))


def old_reachable(span: dict[str, Any], by_id: dict[str, dict[str, Any]]) -> dict[str, Any]:
    outermost = span
    for ancestor in old_ancestors(span, by_id):
        if ancestor["kind"] in _SERVED_KINDS:
            outermost = ancestor
    return outermost


def old_is_inside(span: dict[str, Any], ancestor: dict[str, Any], by_id: dict[str, dict[str, Any]]) -> bool:
    return any(parent["spanId"] == ancestor["spanId"] for parent in old_ancestors(span, by_id))


def old_default_candidates(
    spans: list[dict[str, Any]], by_id: dict[str, dict[str, Any]]
) -> tuple[list[dict[str, Any]], str | None]:
    point = failure_point(spans)
    failure = None if point is None else old_reachable(point, by_id)
    candidates = [
        span
        for span in spans
        if span["kind"] in _DEFAULT_KINDS
        and not old_inside_served(span, by_id)
        and (failure is None or span["sequence"] <= failure["sequence"] or old_is_inside(span, failure, by_id))
    ]
    if failure is None or failure["kind"] in _SERVED_KINDS:
        return candidates, None
    candidates.append(failure)
    made_calls = any(span["kind"] in _SERVED_KINDS and old_is_inside(span, failure, by_id) for span in spans)
    return candidates, failure["spanId"] if made_calls else None


def old_top_level_tools(spans: list[tuple[str, str | None, str, str]]) -> list[str]:
    by_id = {span_id: (parent, kind) for span_id, parent, _, kind in spans}
    names: list[str] = []
    for _, parent, name, kind in spans:
        if kind != "tool":
            continue
        seen: set[str] = set()
        inside_served = False
        while parent is not None and parent in by_id and parent not in seen:
            seen.add(parent)
            parent, parent_kind = by_id[parent]
            if parent_kind in _SERVED_KINDS:
                inside_served = True
                break
        if not inside_served:
            names.append(name)
    return names


# -- generated recordings ------------------------------------------------------------------------------------------


def span_id(n: int) -> str:
    return f"{n:016x}"


def at(ms: int) -> str:
    return (T0 + timedelta(milliseconds=ms)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def random_spans(seed: int) -> list[dict[str, Any]]:
    """Spans under an earlier one, a root, or a parent that never arrived; kinds from all five, some failed, and
    sequences shuffled against creation, so the sort matters."""
    rng = random.Random(seed)
    count = 2 + rng.randrange(80)
    roots = 1 + rng.randrange(2)
    spans: list[dict[str, Any]] = []
    for index in range(count):
        if index < roots:
            parent = None
        elif rng.random() < 0.08:
            parent = span_id(10_000 + index)  # never arrived
        else:
            parent = spans[rng.randrange(len(spans))]["spanId"]
        start = index * 10 + rng.randrange(5)
        failed = rng.random() < 0.3
        span = {
            "spanId": span_id(index + 1),
            "parentSpanId": parent,
            "sequence": index,
            "name": rng.choice(("chat", "search", "read")),
            "kind": rng.choice(KINDS),
            "status": "error" if failed else "ok",
            "startTime": at(start),
            "endTime": at(start + rng.randrange(1, 400)),
        }
        if failed:
            span["error"] = {"type": "Error", "message": "boom"}
        spans.append(span)
    order = list(range(count))
    rng.shuffle(order)
    for span, sequence in zip(spans, order, strict=True):
        span["sequence"] = sequence
    return spans


def ids(spans: list[dict[str, Any]]) -> list[str]:
    return [span["spanId"] for span in spans]


@pytest.mark.parametrize("seed", range(500))
def test_the_one_pass_agrees_with_the_old_walks(seed: int) -> None:
    raw = random_spans(seed)
    # What find_break gives it: the spans under the first root, in sequence order.
    spans = _replayable_spans({"spans": raw, "trace": {"traceId": "0" * 32}})
    by_id = {span["spanId"]: span for span in spans}
    new, new_full = _default_candidates(spans, by_id)
    old, old_full = old_default_candidates(spans, by_id)
    assert (ids(new), new_full) == (ids(old), old_full), f"seed {seed}"
    # And every span, missing parents and second roots included.
    everything = sorted(raw, key=lambda span: span["sequence"])
    all_by_id = {span["spanId"]: span for span in everything}
    outermost = outermost_served_ancestors((s["spanId"], s.get("parentSpanId"), s["kind"]) for s in everything)
    for span in everything:
        reached = old_reachable(span, all_by_id)
        assert outermost[span["spanId"]] == (None if reached is span else reached["spanId"]), f"seed {seed}"
        assert (outermost[span["spanId"]] is not None) == old_inside_served(span, all_by_id), f"seed {seed}"
    tuples = [(s["spanId"], s.get("parentSpanId"), s["name"], s["kind"]) for s in everything]
    assert _top_level_tools(tuples) == old_top_level_tools(tuples), f"seed {seed}"


def deep_recording(levels: int) -> list[dict[str, Any]]:
    """Agent and function spans nested `levels` deep, each failed with the one below and holding a tool call: the
    shape that made the old walks quadratic (each tool walked every level above it)."""
    spans: list[dict[str, Any]] = []
    parent = None
    for level in range(levels):
        own = span_id(2 * level + 1)
        spans.append({
            "spanId": own, "parentSpanId": parent, "sequence": 2 * level,
            "name": "step" if level % 2 == 0 else "lookup", "kind": "agent" if level % 2 == 0 else "function",
            "status": "error", "error": {"type": "Error", "message": "boom"},
            "startTime": at(2 * level), "endTime": at(100_000 - level),
        })
        spans.append({
            "spanId": span_id(2 * level + 2), "parentSpanId": own, "sequence": 2 * level + 1, "name": "get",
            "kind": "tool", "status": "ok", "startTime": at(2 * level + 1), "endTime": at(2 * level + 2),
        })
        parent = own
    return spans


def _deep_spans(levels: int) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    spans = _replayable_spans({"spans": deep_recording(levels), "trace": {"traceId": "0" * 32}})
    return spans, {span["spanId"]: span for span in spans}


def _candidates_and_tools(prepared: tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]) -> tuple[Any, ...]:
    spans, by_id = prepared
    candidates, full = _default_candidates(spans, by_id)
    tools = _top_level_tools([(s["spanId"], s.get("parentSpanId"), s["name"], s["kind"]) for s in spans])
    return candidates, full, tools


def test_a_deep_recording_s_candidates_and_tool_calls_scale_linearly_and_under_200_ms_at_3000_with_perf() -> None:
    candidates, full, tools = _candidates_and_tools(_deep_spans(3000))
    # The deepest level failed last: it is the failure point, made a call, and is replayed in full.
    assert candidates[-1]["spanId"] == span_id(5999) and full == span_id(5999)
    assert len(candidates) == 3001 and len(tools) == 3000
    measured = scaling(750, _candidates_and_tools, setup=_deep_spans)
    assert measured.linear, measured.text
    if STRICT_PERF:  # REINCARN8_PERF=1, on a quiet machine
        assert measured.large < 200, measured.text
