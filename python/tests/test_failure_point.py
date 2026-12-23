"""fixtures/contract/failure-point.json: span lists and the failure point both SDKs must find in them.

packages/sdk/test/failure-point.test.ts checks the same cases.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from reincarn8._failure_point import failure_point

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "failure-point.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", CASES, ids=[case["name"].split(":")[0] for case in CASES])
def test_failure_point(case: dict[str, Any]) -> None:
    for spans in (case["spans"], list(reversed(case["spans"]))):
        found = failure_point(spans)
        assert (None if found is None else found["spanId"]) == case["expected"], case["name"]


def test_every_case_is_named_once_and_its_expected_span_exists() -> None:
    assert len(CASES) >= 19
    assert len({case["name"] for case in CASES}) == len(CASES)
    for case in CASES:
        if case["expected"] is not None:
            assert any(span["spanId"] == case["expected"] for span in case["spans"]), case["name"]
