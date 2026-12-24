"""fixtures/contract/unservable.json: why a replay cannot serve a recorded call, as the TypeScript SDK and the server
say it. Python's rule (ReplaySession._unservable_reason) gives every case's reason: the plain text all three share, or
the "python" wording where each names its own options."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from reincarn8._replay_session import ReplaySession

ROOT = Path(__file__).resolve().parents[2]
CASES = json.loads((ROOT / "fixtures" / "contract" / "unservable.json").read_text("utf-8"))["cases"]


def _expected(reason: Any) -> str | None:
    return reason["python"] if isinstance(reason, dict) else reason


def test_the_fixture_has_its_cases_with_a_python_wording_wherever_the_sdks_differ() -> None:
    assert len(CASES) >= 27  # a case added later runs in the test below rather than failing a count
    assert all("python" in case["reason"] for case in CASES if isinstance(case["reason"], dict))


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_python_gives_the_fixture_s_reason(case: dict[str, Any]) -> None:
    # The rule reads only the span and whether the recording captured content.
    session = SimpleNamespace(content_captured=case["contentCaptured"])
    reason = ReplaySession._unservable_reason(session, SimpleNamespace(span=case["span"]))
    assert reason == _expected(case["reason"])
