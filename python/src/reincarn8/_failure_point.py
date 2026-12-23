"""The failure point of a trace: where a failed run failed.

It tells a failed call that its caller recovered from apart from one that ended the run, the same as the
TypeScript SDK's ``failurePoint``:

- A failed span is recovered when a later sibling (same parent, higher sequence) started at or after it
  ended: its caller went on to do more work, so the error did not end the caller. Otherwise it is terminal.
- From the failed root that ended last (a span whose parent is not in the trace counts as a root), go down
  through terminal failed children, taking the one that ended last (ties: the higher sequence). Where none
  remain, that span is the failure point: a call that ended the run, or the agent's own code that failed
  after only recovered failures.
- None when no root failed.

Times are compared in whole milliseconds. Known limits: a parallel sibling that started in the millisecond a
failed call ended, though before it ended, makes the call read as recovered; and a framework that catches an
error, makes another call, then raises the same error again makes the real failure read as recovered, so the
failure point is its parent: a step too high (a fuller replay), never the wrong step.

fixtures/contract/failure-point.json holds the cases both SDKs check.
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime, timedelta, timezone
from typing import Any

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_MILLISECOND = timedelta(milliseconds=1)


def failure_point(spans: Sequence[dict[str, Any]]) -> dict[str, Any] | None:
    """The failure point of ``spans`` (cassette spans), or None when no root failed."""
    ids = {span["spanId"] for span in spans}
    children: dict[str | None, list[dict[str, Any]]] = {}
    for span in spans:
        parent = span.get("parentSpanId")
        children.setdefault(parent if parent in ids else None, []).append(span)

    def terminal(siblings: list[dict[str, Any]], are_roots: bool) -> list[dict[str, Any]]:
        return [
            span
            for span in siblings
            if span.get("status") == "error"
            and (
                are_roots
                or not any(
                    other["sequence"] > span["sequence"] and _millis(other["startTime"]) >= _millis(span["endTime"])
                    for other in siblings
                )
            )
        ]

    # Roots are not recovered by one another: each failed root is a candidate.
    current = _last_ended(terminal(children.get(None, []), True))
    seen: set[str] = set()
    while current is not None and current["spanId"] not in seen:
        seen.add(current["spanId"])
        following = _last_ended(terminal(children.get(current["spanId"], []), False))
        if following is None:
            return current
        current = following
    return current


def _last_ended(spans: list[dict[str, Any]]) -> dict[str, Any] | None:
    return max(spans, key=lambda span: (_millis(span["endTime"]), span["sequence"]), default=None)


def _millis(time: str) -> int:
    """A timestamp in whole milliseconds: the precision the SDKs record."""
    moment = datetime.fromisoformat(time.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return (moment - _EPOCH) // _MILLISECOND
