"""The weather agent as a test: its recorded run, tests/cassettes/weather.cassette.json, is replayed
offline and must still match. No server, no API key, no model: the cassette is all it needs.

After an intended change, record it again (it overwrites the cassette):

    REINCARN8_RECORD=all python -m pytest          # bash
    $env:REINCARN8_RECORD="all"; python -m pytest  # PowerShell
"""

from __future__ import annotations

from pathlib import Path

import pytest
import weather_agent
from weather_agent import FakeOpenAI, create_fixed_weather_api, run_agent

from reincarn8 import Reincarn8
from reincarn8.testing import CassetteMismatch, cassette_test

CASSETTE = Path(__file__).parent / "cassettes" / "weather.cassette.json"


def quiet_reincarn8() -> Reincarn8:
    # enabled=False: record() and replay() work without a server; the logger skips the notice.
    return Reincarn8(enabled=False, logger=lambda _problem: None)


def test_the_weather_agent_still_does_what_its_cassette_recorded() -> None:
    r8 = quiet_reincarn8()
    model = FakeOpenAI()
    # The weather API with its timeout fixed, as examples/basic-agent records its cassette.
    run = cassette_test(
        lambda: run_agent(r8, model.client(), weather_api=create_fixed_weather_api()), CASSETTE, reincarn8=r8
    )

    assert "umbrella" in run.value["answer"]
    if run.mode == "replayed":
        # Both model calls and the tool came from the cassette; only the agent span ran.
        assert run.replay.calls == {"cached": 3, "live": 1, "blocked": 0}
        assert model.requests == 0


def test_a_change_after_the_served_calls_fails_the_test(monkeypatch: pytest.MonkeyPatch) -> None:
    # The model's replies come from the cassette, so only the agent's own code can change the answer: here, how it
    # formats the last reply. The test compares the answer with the recorded one and fails on the difference.
    monkeypatch.setattr(weather_agent, "format_answer", lambda content: (content or "").upper())
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    r8 = quiet_reincarn8()
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(
            lambda: run_agent(r8, FakeOpenAI().client(), weather_api=create_fixed_weather_api()), CASSETTE, reincarn8=r8
        )
    first, second, *diff, hint = str(raised.value).split("\n")
    assert first == "the replay differs from the cassette:"
    assert hint == "If the change is intended, record the cassette again with REINCARN8_RECORD=all."
    assert second == "- output: the run returned another value than it recorded"
    assert any(line.startswith('    -   "answer": "It\'s 14°C') for line in diff), diff


def test_the_fixture_names_the_cassette_after_the_test(reincarn8_cassette) -> None:
    # The pytest plugin's fixture: tests/cassettes/<test file stem>/<test name>.json.
    r8 = quiet_reincarn8()
    run = reincarn8_cassette(
        lambda: run_agent(r8, FakeOpenAI().client(), weather_api=create_fixed_weather_api()), reincarn8=r8
    )
    assert run.value["answer"].startswith("It's 14°C with light rain in Oslo")
