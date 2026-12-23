"""fixtures/contract/replay-messages.json: the replay's messages, byte for byte the same in both SDKs
(packages/sdk/test/replay-messages.test.ts checks the same cases). A change to one side fails the other's suite."""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from reincarn8 import _replay_messages as messages
from reincarn8.testing import cassette_file_name

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "replay-messages.json"
CASES: list[dict[str, Any]] = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]

def _difference(found: messages.Difference | None) -> list[Any] | None:
    """A Difference as the fixture writes it: [path, recorded, replayed, more, start], or null when the values are
    equal."""
    return None if found is None else [found.path, found.recorded, found.replayed, found.more, found.start]


#: The fixture's message names, which the TypeScript suite maps to the same functions.
BUILDERS: dict[str, Callable[..., str]] = {
    "quoted": messages.quoted,
    "ordinal": messages.ordinal,
    "describe_span": messages.describe_span,
    "unexpected_trace": messages.unexpected_trace_message,
    "name_mismatch": messages.root_name_mismatch_message,
    "unexpected_call": messages.unexpected_call_message,
    "input_mismatch": lambda kind, name, span_id, nth, step, total, difference: messages.input_mismatch_message(
        kind, name, span_id, nth, step, total, None if difference is None else messages.Difference(*difference)
    ),
    "first_difference": lambda recorded, replayed: _difference(messages.first_difference(recorded, replayed)),
    "difference_text": messages.difference_text,
    "call_label": messages.call_label,
    "stopped_line": messages.stopped_line,
    "blocked_tool": messages.blocked_tool_message,
    "not_run": messages.not_run_message,
    "missing_call": messages.missing_call_message,
    "replay_point_not_reached": messages.point_not_reached_message,
    "no_span_to_replay_from": messages.no_span_to_replay_from_message,
    "unservable_line": messages.unservable_line,
    # A cassette test's header cause, and the file name of its cassette and report (reincarn8.testing).
    "divergence_cause": messages.divergence_cause,
    "expectations_cause": messages.expectations_cause,
    "cassette_file_name": cassette_file_name,
}


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_replay_message(case: dict[str, Any]) -> None:
    assert BUILDERS[case["message"]](*case["args"]) == case["expected"]


def test_every_case_has_a_unique_name_and_every_builder_is_covered() -> None:
    assert len({case["name"] for case in CASES}) == len(CASES)
    assert {case["message"] for case in CASES} == set(BUILDERS)
