from __future__ import annotations

import asyncio
import hashlib
import json
import re

import pytest

from helpers import make_trace
from reincarn8 import ReplaySetupError
from reincarn8._replay_messages import rerecord_hint
from reincarn8.testing import (
    CassetteMismatch,
    CassetteRunner,
    RunOutcome,
    acassette_test,
    cassette_file_name,
    cassette_path_for,
    cassette_test,
    output_equals,
    output_matches,
    record_mode,
    satisfies,
    tool_called,
    tool_not_called,
)

pytest_plugins = ["pytester"]


def build(r8, state):
    @r8.span(kind="tool")
    def lookup(city: str) -> dict:
        state["calls"] += 1
        return {"city": city, "temp": 20}

    @r8.trace("agent")
    def agent() -> str:
        return f"{lookup(state['city'])['temp']} degrees"

    return agent


def test_record_modes(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    agent = build(r8, state)
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))

    monkeypatch.setenv("REINCARN8_RECORD", "none")
    with pytest.raises(AssertionError, match="REINCARN8_RECORD=missing"):
        cassette_test(agent, path, reincarn8=r8)

    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    first = cassette_test(agent, path, reincarn8=r8)
    assert first.mode == "recorded" and first.value == "20 degrees" and state["calls"] == 1
    assert json.loads(path.read_text("utf-8"))["format"] == "reincarn8.cassette"
    second = cassette_test(agent, path, reincarn8=r8)
    assert second.mode == "replayed" and second.value == "20 degrees" and state["calls"] == 1
    assert second.replay.calls == {"cached": 1, "live": 1, "blocked": 0}

    monkeypatch.setenv("REINCARN8_RECORD", "all")
    assert cassette_test(agent, path, reincarn8=r8).mode == "recorded" and state["calls"] == 2

    report = json.loads((reports / "weather.json").read_text("utf-8"))
    assert report["mode"] == "recorded" and report["record"]["outcome"] == {"ok": True, "value": "20 degrees"}

    monkeypatch.setenv("REINCARN8_RECORD", "none")
    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch, match=r"- input_mismatch: The tool \"lookup\" call") as raised:
        cassette_test(agent, path, reincarn8=r8, name="changed input")
    assert raised.value.result.divergences[0].name == "lookup"
    # A report is named as a cassette is (cassette_file_name): the space is replaced, so the name is hashed.
    report = json.loads((reports / f"{cassette_file_name('changed input')}.json").read_text("utf-8"))
    assert cassette_file_name("changed input").startswith("changed_input-")
    assert report["replay"]["divergences"][0]["region"] == "before"


def test_record_mode_validation() -> None:
    assert record_mode({}) == "none"
    assert record_mode({"REINCARN8_RECORD": "Missing"}) == "missing"
    with pytest.raises(ValueError):
        record_mode({"REINCARN8_RECORD": "sometimes"})


async def test_async_cassette_test(tmp_path) -> None:
    r8, _ = make_trace()

    @r8.span(kind="llm")
    async def complete(prompt: str) -> str:
        return prompt[::-1]

    @r8.trace("async agent")
    async def agent() -> str:
        return await complete("abc")

    path = tmp_path / "async.json"
    assert (await acassette_test(agent, path, reincarn8=r8, record="missing")).mode == "recorded"
    run = await acassette_test(agent, path, reincarn8=r8, record="none")
    assert run.mode == "replayed" and run.value == "cba"


#: A test module for the --reincarn8-record tests: GAME_RECORD is the record= its test passes (None: none passed).
RECORD_OPTION_MODULE = """
import os

from reincarn8 import Reincarn8

r8 = Reincarn8(enabled=False, logger=lambda p: None)

@r8.span(kind="tool")
def roll() -> int:
    return 4

@r8.trace("dice")
def game() -> int:
    return roll() * 2

def test_game(reincarn8_cassette):
    record = os.environ.get("GAME_RECORD")
    run = reincarn8_cassette(game, reincarn8=r8, **({"record": record} if record else {}))
    print("MODE", run.mode)
"""


def run_game(pytester: pytest.Pytester, *args: str) -> tuple[str, list[str]]:
    """Runs RECORD_OPTION_MODULE's test with args: the run's mode and its reincarn8 header lines."""
    result = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider", *args)
    result.assert_outcomes(passed=1)
    (mode,) = re.findall(r"\bMODE (\w+)", result.stdout.str())
    return mode, [line for line in result.stdout.lines if line.startswith("reincarn8:")]


@pytest.fixture
def game_project(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> pytest.Pytester:
    for name in ("REINCARN8_RECORD", "GAME_RECORD"):
        monkeypatch.delenv(name, raising=False)
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    pytester.makepyfile(test_game=RECORD_OPTION_MODULE)
    return pytester


def test_the_record_option_records_for_one_run(game_project: pytest.Pytester) -> None:
    assert run_game(game_project, "--reincarn8-record=missing") == (
        "recorded", ["reincarn8: recording cassettes (missing, from --reincarn8-record)"])
    # The next run, without it, replays, and says nothing.
    assert run_game(game_project) == ("replayed", [])
    assert run_game(game_project, "--reincarn8-record=all") == (
        "recorded", ["reincarn8: recording cassettes (all, from --reincarn8-record)"])
    assert run_game(game_project, "--reincarn8-record=none") == ("replayed", [])


def test_the_record_option_overrides_the_environment(game_project: pytest.Pytester, monkeypatch) -> None:
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    assert run_game(game_project, "--reincarn8-record=missing")[0] == "recorded"
    monkeypatch.setenv("REINCARN8_RECORD", "all")
    assert run_game(game_project, "--reincarn8-record=none") == ("replayed", [])


def test_a_tests_own_record_overrides_the_option(game_project: pytest.Pytester, monkeypatch) -> None:
    run_game(game_project, "--reincarn8-record=missing")
    monkeypatch.setenv("GAME_RECORD", "none")
    assert run_game(game_project, "--reincarn8-record=all")[0] == "replayed"
    monkeypatch.setenv("GAME_RECORD", "all")
    assert run_game(game_project, "--reincarn8-record=none")[0] == "recorded"


def test_the_header_names_the_environment_variable_when_it_records(game_project: pytest.Pytester, monkeypatch) -> None:
    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    assert run_game(game_project) == ("recorded", ["reincarn8: recording cassettes (missing, from REINCARN8_RECORD)"])
    # Left set, it shows on every run, even one that finds the cassette and replays.
    assert run_game(game_project) == ("replayed", ["reincarn8: recording cassettes (missing, from REINCARN8_RECORD)"])
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    assert run_game(game_project) == ("replayed", [])


def test_an_invalid_record_option_is_a_usage_error(game_project: pytest.Pytester) -> None:
    result = game_project.runpytest_inprocess("-p", "no:cacheprovider", "--reincarn8-record=sometimes")
    assert result.ret == pytest.ExitCode.USAGE_ERROR
    assert "--reincarn8-record must be one of none, missing, all, not 'sometimes'" in result.stderr.str()
    assert not (game_project.path / "cassettes").exists()


def test_the_record_option_is_in_pytest_help(game_project: pytest.Pytester) -> None:
    text = game_project.runpytest_inprocess("--help").stdout.str()
    assert "reincarn8:" in text
    assert "--reincarn8-record=MODE" in text


def test_the_hint_names_the_option_only_under_pytest(monkeypatch: pytest.MonkeyPatch) -> None:
    from reincarn8 import testing

    assert testing._in_pytest  # this test runs under pytest, with the plugin
    assert testing._rerecord_hint() == PYTEST_HINT
    monkeypatch.setattr(testing, "_in_pytest", False)
    assert testing._rerecord_hint() == HINT == rerecord_hint()


def test_a_pytest_run_inside_another_leaves_the_outer_runs_mode(game_project: pytest.Pytester) -> None:
    from reincarn8 import testing

    before = (testing._pytest_record, testing._in_pytest)
    run_game(game_project, "--reincarn8-record=all")
    assert (testing._pytest_record, testing._in_pytest) == before


def test_the_pytest_fixture(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("REINCARN8_RECORD", raising=False)
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    pytester.makepyfile(
        """
        from reincarn8 import Reincarn8

        r8 = Reincarn8(enabled=False, logger=lambda p: None)

        @r8.span(kind="tool")
        def roll() -> int:
            return 4

        @r8.trace("dice")
        def game() -> int:
            return roll() * 2

        def test_game(reincarn8_cassette):
            run = reincarn8_cassette(game)
            assert run.value == 8
            print("MODE", run.mode, run.cassette_path.name)
        """
    )
    first = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    first.assert_outcomes(failed=1)
    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    second = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    second.assert_outcomes(passed=1)
    assert "MODE recorded test_game.json" in second.stdout.str()
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    third = pytester.runpytest_inprocess("-s", "-p", "no:cacheprovider")
    third.assert_outcomes(passed=1)
    assert "MODE replayed test_game.json" in third.stdout.str()


def test_expect_checks_the_outcome_not_the_exact_output(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build(r8, state), path, reincarn8=r8, record="all")

    run = cassette_test(
        build(r8, state),
        path,
        reincarn8=r8,
        expect=[
            output_matches("degrees"),
            output_matches(re.compile(r"^\d+ degrees$")),
            output_equals("20 degrees"),
            tool_called("lookup"),
            tool_called("lookup", times=1),
            tool_not_called("send_email"),
            satisfies("short", lambda outcome: len(outcome.value) < 20),
        ],
    )
    assert run.value == "20 degrees" and state["calls"] == 1


def test_reports_carry_the_fields_the_replay_tests_action_reads(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """status, calls, divergences and failure, as cassetteTest (@reincarn8/sdk/testing) writes them."""
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))

    def read(name: str) -> dict:
        report = json.loads((reports / f"{name}.json").read_text("utf-8"))
        # How long the test took, in whole milliseconds, as cassetteTest writes it.
        assert isinstance(report["durationMs"], int) and report["durationMs"] >= 0
        return {key: report[key] for key in ("name", "status", "calls", "divergences", "failure")}

    with pytest.raises(AssertionError, match="no cassette"):
        cassette_test(build(r8, state), path, reincarn8=r8, name="missing", record="none")
    missing = read("missing")
    assert (missing["status"], missing["calls"], missing["divergences"]) == ("failed", None, [])
    assert missing["failure"].startswith("no cassette at ")

    cassette_test(build(r8, state), path, reincarn8=r8, name="recorded", record="all")
    assert read("recorded") == {"name": "recorded", "status": "recorded", "calls": None, "divergences": [],
                                "failure": None}

    cassette_test(build(r8, state), path, reincarn8=r8, name="passed", record="none")
    assert read("passed") == {"name": "passed", "status": "passed",
                              "calls": {"cached": 1, "live": 1, "blocked": 0}, "divergences": [], "failure": None}

    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch):
        cassette_test(build(r8, state), path, reincarn8=r8, name="diverged", record="none")
    diverged = read("diverged")
    assert diverged["status"] == "failed"
    assert [(d["kind"], d["region"], d["name"]) for d in diverged["divergences"]] == [
        ("input_mismatch", "before", "lookup")
    ]
    assert diverged["failure"].startswith('input_mismatch: The tool "lookup" call (step 1 of 1, recorded span ')
    # Where the inputs differ, in the entries the Action reads.
    first = diverged["divergences"][0]
    assert (first["path"], first["recorded"], first["replayed"]) == ("[0]", '"Paris"', '"Berlin"')

    # A divergence the test allows passes, and is still listed.
    cassette_test(build(r8, state), path, reincarn8=r8, name="allowed", record="none", allow_divergences=True,
                  on_divergence="live", live_tools=["lookup"])
    allowed = read("allowed")
    assert (allowed["status"], allowed["failure"]) == ("passed", None) and allowed["divergences"]

    with pytest.raises(CassetteMismatch):
        cassette_test(build(r8, state), path, reincarn8=r8, name="missed", record="none", allow_divergences=True,
                      on_divergence="live", live_tools=["lookup"], expect=[output_equals("21 degrees")])
    missed = read("missed")
    assert missed["status"] == "failed" and missed["failure"].startswith("expect: ")


@pytest.mark.parametrize("is_async", [False, True], ids=["cassette_test", "acassette_test"])
def test_a_replay_that_raises_writes_a_failed_report_and_still_raises(
    tmp_path, monkeypatch: pytest.MonkeyPatch, is_async: bool
) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    cassette_test(build(r8, state), path, reincarn8=r8, record="all")

    def run(name: str) -> None:
        if is_async:
            async def agent() -> str:
                return build(r8, state)()

            asyncio.run(acassette_test(agent, path, reincarn8=r8, name=name, record="none"))
        else:
            cassette_test(build(r8, state), path, reincarn8=r8, name=name, record="none")

    # A cassette the replay cannot use: a ReplaySetupError, raised before there is a result.
    cassette = json.loads(path.read_text("utf-8"))
    cassette["spans"] = []
    path.write_text(json.dumps(cassette), "utf-8")
    with pytest.raises(ReplaySetupError):
        run("setup")
    report = json.loads((reports / "setup.json").read_text("utf-8"))
    assert (report["status"], report["calls"], report["divergences"]) == ("failed", None, [])
    assert report["failure"].startswith("ReplaySetupError: ") and isinstance(report["durationMs"], int)

    # A file that is not JSON.
    path.write_text("{ nope", "utf-8")
    with pytest.raises(json.JSONDecodeError):
        run("corrupt")
    report = json.loads((reports / "corrupt.json").read_text("utf-8"))
    assert report["status"] == "failed" and report["failure"].startswith("JSONDecodeError: ")


def test_each_failing_expectation_is_listed(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    cassette_test(build(r8, state), path, reincarn8=r8, record="all")

    def broken(outcome: RunOutcome) -> bool:
        raise ValueError("bad")

    with pytest.raises(CassetteMismatch, match="does not meet its expectations") as raised:
        cassette_test(
            build(r8, state),
            path,
            reincarn8=r8,
            name="missed",
            expect=[
                output_matches("rain"),
                tool_called("lookup", times=2),
                tool_not_called("lookup"),
                output_equals("21 degrees"),
                satisfies("long", lambda outcome: len(outcome.value) > 50),
                satisfies("parses", broken),
                tool_called("lookup"),
            ],
        )
    assert [line.split("\n")[0] for line in raised.value.failures] == [
        'expect: the output contains "rain": it does not: "20 degrees"',
        'expect: the tool "lookup" is called 2 times: it was called 1 time; the run called "lookup"',
        'expect: the tool "lookup" is not called: it was called 1 time',
        "expect: the output equals the expected value: the output differs (- expected, + returned)",
        "expect: long: it does not hold",
        "expect: parses: the check threw ValueError: bad",
    ]
    assert '- "21 degrees"' in raised.value.failures[3] and '+ "20 degrees"' in raised.value.failures[3]
    assert raised.value.result is not None
    report = json.loads((reports / "missed.json").read_text("utf-8"))
    assert len(report["expectationFailures"]) == 6


def test_output_equals_ignores_key_order_and_sees_tool_calls(tmp_path) -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def lookup(city: str) -> dict:
        return {"city": city, "sky": "clear"}

    @r8.trace("agent")
    def agent() -> dict:
        return {"answer": "yes", "source": lookup("Oslo")}

    path = tmp_path / "dict.json"
    cassette_test(agent, path, reincarn8=r8, record="all")
    seen: list[RunOutcome] = []
    cassette_test(
        agent,
        path,
        reincarn8=r8,
        expect=[
            output_equals({"source": {"sky": "clear", "city": "Oslo"}, "answer": "yes"}),
            satisfies("sees the run", lambda outcome: seen.append(outcome) is None),
        ],
    )
    assert seen[0].tool_calls == ["lookup"]
    assert seen[0].output == {"answer": "yes", "source": {"city": "Oslo", "sky": "clear"}}


def test_divergences_still_fail_with_expect(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build(r8, state), path, reincarn8=r8, record="all")
    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch, match=r"- input_mismatch: ") as raised:
        cassette_test(build(r8, state), path, reincarn8=r8, expect=[output_matches("degrees")])
    assert raised.value.failures[0].startswith("input_mismatch: ")


def test_a_recorded_run_is_checked_too(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    path = tmp_path / "weather.json"
    recorded = cassette_test(build(r8, state), path, reincarn8=r8, record="all", expect=[tool_called("lookup")])
    assert recorded.mode == "recorded"
    with pytest.raises(CassetteMismatch, match=r"the recorded run \(.*was written\) does not meet") as raised:
        cassette_test(build(r8, state), path, reincarn8=r8, record="all", expect=[tool_not_called("lookup")])
    assert raised.value.result is None and path.exists()


async def test_async_expectations(tmp_path) -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool")
    async def search(query: str) -> list[str]:
        return [query.upper()]

    @r8.trace("async agent")
    async def agent() -> str:
        return (await search("oslo"))[0]

    async def judged(outcome: RunOutcome) -> bool:
        return outcome.value == "OSLO"

    path = tmp_path / "async.json"
    await acassette_test(agent, path, reincarn8=r8, record="all")
    run = await acassette_test(agent, path, reincarn8=r8, expect=[satisfies("judged", judged), tool_called("search")])
    assert run.value == "OSLO"

    @r8.trace("sync agent")
    def sync_agent() -> str:
        return "OSLO"

    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(
            sync_agent, tmp_path / "sync.json", reincarn8=r8, record="all", expect=[satisfies("judged", judged)]
        )
    assert raised.value.failures == ["expect: judged: the check is async: use acassette_test"]


def test_a_tool_inside_another_tool_counts_in_neither_mode(tmp_path) -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def fetch_forecast(city: str) -> str:
        return f"{city}: rain"

    @r8.span(kind="tool")
    def get_weather(city: str) -> str:
        return fetch_forecast(city)

    @r8.trace("agent")
    def agent() -> str:
        return get_weather("Oslo")

    path = tmp_path / "nested.json"
    seen: list[list[str]] = []
    for record in ("all", "none"):
        cassette_test(
            agent,
            path,
            reincarn8=r8,
            record=record,
            expect=[
                tool_called("get_weather", times=1),
                tool_not_called("fetch_forecast"),
                satisfies("sees the tools", lambda outcome: seen.append(outcome.tool_calls) is None),
            ],
        )
    assert seen == [["get_weather"], ["get_weather"]]


def build_failing(r8, state):
    """The weather agent, with a bug it can be given: an error before its first call, or after its last."""

    @r8.span(kind="tool")
    def lookup(city: str) -> dict:
        return {"city": city, "temp": 20}

    @r8.trace("agent")
    def agent() -> str:
        if state.get("bug") == "before":
            raise TypeError("client is None")
        temp = lookup(state["city"])["temp"]
        if state.get("bug") == "after":
            raise KeyError("answer")
        return f"{temp} degrees"

    return agent


@pytest.mark.parametrize("is_async", [False, True], ids=["cassette_test", "acassette_test"])
def test_an_error_the_run_threw_comes_first_and_is_chained(
    tmp_path, monkeypatch: pytest.MonkeyPatch, is_async: bool
) -> None:
    r8, _ = make_trace()
    state = {"city": "Paris"}
    path = tmp_path / "weather.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")

    state["bug"] = "before"
    with pytest.raises(CassetteMismatch) as raised:
        if is_async:
            async def agent() -> str:
                return build_failing(r8, state)()

            asyncio.run(acassette_test(agent, path, reincarn8=r8, name="bug", record="none"))
        else:
            cassette_test(build_failing(r8, state), path, reincarn8=r8, name="bug", record="none")
    message = str(raised.value)
    first, second, *rest = message.split("\n")
    assert first == "the run threw TypeError: client is None"
    assert second == f"replaying {path}, it led to:"
    # The run stopped before the recorded lookup: one line says so, and failures keeps the missing call itself.
    assert rest == ['- then the run stopped: the recording\'s 1 later call was not made (the tool "lookup"); it is in '
                    ".failures"], rest
    assert raised.value.failures[1].startswith('missing_call: The recorded tool "lookup" (')
    assert "REINCARN8_RECORD" not in message and "record the cassette" not in message
    assert isinstance(raised.value.__cause__, TypeError) and str(raised.value.__cause__) == "client is None"
    assert raised.value.failures[0] == first
    report = json.loads((reports / "bug.json").read_text("utf-8"))
    assert report["status"] == "failed" and report["failure"] == first


def test_an_error_after_the_same_calls_is_an_outcome_change(tmp_path) -> None:
    """The recording succeeded and the replay raised: as cassetteTest, an outcome line, with the run's own error
    first and chained, so pytest shows its traceback."""
    r8, _ = make_trace()
    state = {"city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    state["bug"] = "after"
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none")
    assert str(raised.value).split("\n") == [
        "the run threw KeyError: 'answer'",
        f"replaying {path}, it led to:",
        "- outcome: the recording succeeded, the replay failed with KeyError: 'answer'",
    ]
    assert isinstance(raised.value.__cause__, KeyError)


def test_a_run_that_fails_as_its_recording_did_fails_as_itself(tmp_path) -> None:
    """The same error, recorded and replayed: nothing changed, so the run's own error, unchanged."""
    r8, _ = make_trace()
    state = {"city": "Paris", "bug": "after"}
    path = tmp_path / "weather.json"
    with pytest.raises(KeyError):
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    with pytest.raises(KeyError, match="answer"):
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none")


#: The last line of a message for a change that may be intended: a divergence, another outcome or output.
HINT = "If the change is intended, record the cassette again with REINCARN8_RECORD=all."
#: The same line when pytest runs the test, as here: the Python SDK names its option too (the shared HINT is the
#: cross-SDK contract's rerecord_hint).
PYTEST_HINT = (
    "If the change is intended, record the cassette again with REINCARN8_RECORD=all (or pytest --reincarn8-record=all)."
)


def test_the_rerecord_hint_ends_a_changed_replay_but_not_a_thrown_run_or_failed_expectations(tmp_path) -> None:
    """As cassetteTest: the hint when the run did not throw and something other than an expect check failed."""
    assert rerecord_hint() == HINT
    r8, _ = make_trace()
    state: dict = {"city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    state["city"] = "Berlin"  # a divergence
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none")
    assert str(raised.value).endswith(f"\n{PYTEST_HINT}")
    state.update(city="Paris", bug="before")  # the run throws
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none")
    assert "REINCARN8_RECORD" not in str(raised.value)
    del state["bug"]  # only an expect check fails
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none", expect=[output_matches("snow")])
    assert "REINCARN8_RECORD" not in str(raised.value)
    # Another output: test_another_output_fails_with_a_line_diff checks the whole message, hint included.


def test_a_run_that_fails_as_its_recording_did_is_reported_failed(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The test fails with the run's own error, and the report says so, as cassetteTest's does."""
    r8, _ = make_trace()
    state = {"city": "Paris", "bug": "after"}
    path, reports = tmp_path / "weather.json", tmp_path / "reports"
    with pytest.raises(KeyError):
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    with pytest.raises(KeyError, match="answer"):
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none", name="same failure")
    report = json.loads((reports / f"{cassette_file_name('same failure')}.json").read_text("utf-8"))
    assert report["status"] == "failed"
    assert report["failure"] == "the run threw KeyError: 'answer'"
    assert report["divergences"] == []


def build_outcome(r8, state):
    """An agent whose last step, after its served call, can raise or format its answer another way."""

    @r8.span(kind="tool")
    def lookup(city: str) -> dict:
        return {"city": city, "temp": 20}

    @r8.trace("agent")
    def agent() -> str:
        temp = lookup("Paris")["temp"]
        if state.get("error") is not None:
            raise ValueError(state["error"])
        return state.get("format", "{} degrees").format(temp)

    return agent


def replay_outcome(r8, state, path, is_async: bool = False, **options):
    if is_async:
        async def agent() -> str:
            return build_outcome(r8, state)()

        return asyncio.run(acassette_test(agent, path, reincarn8=r8, record="none", **options))
    return cassette_test(build_outcome(r8, state), path, reincarn8=r8, record="none", **options)


def last_report(reports) -> dict:
    (written,) = list(reports.iterdir())
    return json.loads(written.read_text("utf-8"))


@pytest.mark.parametrize("is_async", [False, True], ids=["cassette_test", "acassette_test"])
def test_the_recording_failed_and_the_replay_succeeded(tmp_path, monkeypatch: pytest.MonkeyPatch, is_async) -> None:
    r8, _ = make_trace()
    path, reports = tmp_path / "agent.json", tmp_path / "reports"
    state: dict = {"error": "boom"}
    with pytest.raises(ValueError):
        cassette_test(build_outcome(r8, state), path, reincarn8=r8, record="all")
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    state["error"] = None
    with pytest.raises(CassetteMismatch) as raised:
        replay_outcome(r8, state, path, is_async)
    line = "outcome: the recording failed with ValueError: boom, the replay succeeded"
    assert str(raised.value) == f"the replay differs from the cassette:\n- {line}\n{PYTEST_HINT}"
    assert raised.value.failures == [line] and raised.value.__cause__ is None
    report = last_report(reports)
    assert report["status"] == "failed" and report["failure"] == line


def test_another_error_message_is_an_outcome_change(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    r8, _ = make_trace()
    path, reports = tmp_path / "agent.json", tmp_path / "reports"
    state: dict = {"error": "the city is unknown"}
    with pytest.raises(ValueError):
        cassette_test(build_outcome(r8, state), path, reincarn8=r8, record="all")
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    state["error"] = "the city is missing"
    with pytest.raises(CassetteMismatch) as raised:
        replay_outcome(r8, state, path)
    assert str(raised.value).split("\n") == [
        "the run threw ValueError: the city is missing",
        f"replaying {path}, it led to:",
        "- outcome: the recording failed with ValueError: the city is unknown, the replay with ValueError: the city "
        "is missing",
    ]
    assert isinstance(raised.value.__cause__, ValueError)
    assert last_report(reports)["failure"] == "the run threw ValueError: the city is missing"


@pytest.mark.parametrize("is_async", [False, True], ids=["cassette_test", "acassette_test"])
def test_another_output_fails_with_a_line_diff(tmp_path, monkeypatch: pytest.MonkeyPatch, is_async) -> None:
    """The served calls are the same; the code after them formats the answer another way."""
    r8, _ = make_trace()
    path, reports = tmp_path / "agent.json", tmp_path / "reports"
    state: dict = {}
    cassette_test(build_outcome(r8, state), path, reincarn8=r8, record="all")
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    state["format"] = "{} degrees!"
    with pytest.raises(CassetteMismatch) as raised:
        replay_outcome(r8, state, path, is_async)
    line = 'output: the run returned another value than it recorded\n    - "20 degrees"\n    + "20 degrees!"'
    assert str(raised.value) == f"the replay differs from the cassette:\n- {line}\n{PYTEST_HINT}"
    assert raised.value.failures == [line]
    assert raised.value.result.outcome.value == "20 degrees!"
    report = last_report(reports)
    assert report["status"] == "failed" and report["failure"] == line


def test_compare_output_false_passes_another_output(tmp_path) -> None:
    r8, _ = make_trace()
    path = tmp_path / "agent.json"
    state: dict = {}
    cassette_test(build_outcome(r8, state), path, reincarn8=r8, record="all")
    state["format"] = "{} degrees!"
    assert replay_outcome(r8, state, path, compare_output=False).value == "20 degrees!"
    # The fixture passes it on.
    runner = CassetteRunner(path, "tests/test_x.py::test_x")
    assert runner(build_outcome(r8, state), reincarn8=r8, record="none", compare_output=False).value == "20 degrees!"


def test_expect_turns_the_output_comparison_off_but_not_the_outcome_one(tmp_path) -> None:
    r8, _ = make_trace()
    path = tmp_path / "agent.json"
    state: dict = {}
    cassette_test(build_outcome(r8, state), path, reincarn8=r8, record="all")
    state["format"] = "{} degrees!"
    checks = [output_matches("degrees")]
    assert replay_outcome(r8, state, path, expect=checks).value == "20 degrees!"
    with pytest.raises(CassetteMismatch, match=r"^the replay differs from the cassette:\n- output: "):
        replay_outcome(r8, state, path, expect=checks, compare_output=True)
    state["error"] = "boom"
    with pytest.raises(CassetteMismatch) as raised:
        replay_outcome(r8, state, path, expect=checks)
    assert raised.value.failures[1] == "outcome: the recording succeeded, the replay failed with ValueError: boom"


@pytest.mark.parametrize("capture_content", [True, False])
def test_a_cassette_without_content_has_no_output_to_compare(tmp_path, capture_content: bool) -> None:
    """Recorded with capture_content=False, the cassette holds no output, so there is nothing to compare. (An agent
    with no served calls: such a cassette cannot serve one.)"""
    r8, _ = make_trace(capture_content=capture_content)
    path = tmp_path / "agent.json"
    state = {"answer": "20 degrees"}

    @r8.trace("agent")
    def agent() -> str:
        return state["answer"]

    cassette_test(agent, path, reincarn8=r8, record="all")
    state["answer"] = "20 degrees!"
    if capture_content:
        with pytest.raises(CassetteMismatch, match="- output: "):
            cassette_test(agent, path, reincarn8=r8, record="none")
    else:
        assert cassette_test(agent, path, reincarn8=r8, record="none").value == "20 degrees!"


def test_a_changed_input_still_fails_as_a_divergence(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none")
    assert str(raised.value).startswith(
        'the replay did not follow the cassette (input_mismatch at the tool "lookup" call, step 1 of 1):\n'
        "- input_mismatch: The tool"
    )
    assert raised.value.__cause__ is None


def test_an_error_the_run_threw_is_named_with_divergences_allowed(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    state["bug"] = "before"
    with pytest.raises(CassetteMismatch, match=r"\Athe run threw TypeError: client is None\n") as raised:
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none", allow_divergences=True)
    assert isinstance(raised.value.__cause__, TypeError)


def build_chatty(r8, state: dict) -> object:
    """Ten turns (or state["turns"]) of an llm call and a tool call. From turn state["edit"] on, the system prompt is
    edited."""

    @r8.span(kind="llm")
    def chat(messages: list) -> dict:
        return {"city": f"city{len(messages)}"}

    @r8.span(kind="tool")
    def lookup(city: str) -> dict:
        return {"temp": 20}

    @r8.trace("agent")
    def agent() -> str:
        messages = [{"role": "system", "content": "You are a helper"}, {"role": "user", "content": "Umbrella?"}]
        for turn in range(state.get("turns", 10)):
            if turn == state.get("edit"):
                messages[0] = {"role": "system", "content": "You are a careful helper"}
            reply = chat(messages)
            messages.append({"role": "tool", "content": str(lookup(reply["city"])["temp"])})
        return "done"

    return agent


@pytest.mark.parametrize(
    ("edit", "nth", "step", "stopped"),
    [
        (1, "2nd", 3, "the recording's 17 later calls were not made (from the 2nd tool \"lookup\" to the 10th tool "
         "\"lookup\"); all of them are in .failures"),
        (9, "10th", 19, "the recording's 1 later call was not made (the 10th tool \"lookup\"); it is in .failures"),
    ],
    ids=["early", "late"],
)
def test_a_changed_input_says_where_and_what_and_folds_the_calls_never_reached(
    tmp_path, monkeypatch: pytest.MonkeyPatch, edit: int, nth: str, step: int, stopped: str
) -> None:
    r8, _ = make_trace()
    state: dict = {}
    path = tmp_path / "chatty.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    cassette_test(build_chatty(r8, state), path, reincarn8=r8, record="all")
    state["edit"] = edit
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_chatty(r8, state), path, reincarn8=r8, record="none", name="chatty")

    error = raised.value
    first = error.result.divergences[0]
    cause = (
        f'The {nth} llm "chat" call (step {step} of 20, recorded span {first.source_span_id}) has another input than '
        'the recording: at [0][0].content, recorded "You are a helper" vs now "You are a careful helper"'
    )
    assert str(error) == (
        f'the replay did not follow the cassette (input_mismatch at the {nth} llm "chat" call, step {step} of 20):\n'
        f"- input_mismatch: {cause}\n- then the run stopped: {stopped}\n"
        f"{PYTEST_HINT}"
    )
    # The exception the run raised at that call says the same.
    assert str(error.result.outcome.error) == cause
    assert (first.path, first.recorded, first.replayed) == ("[0][0].content", '"You are a helper"',
                                                            '"You are a careful helper"')
    # failures and the report keep every missing call, unfolded.
    missing = [line for line in error.failures if line.startswith("missing_call: ")]
    assert len(missing) == len(error.result.divergences) - 1 == (17 if edit == 1 else 1)
    report = json.loads((reports / "chatty.json").read_text("utf-8"))
    assert len(report["replay"]["divergences"]) == len(error.result.divergences)
    replayed = report["replay"]["divergences"][0]
    assert (replayed["path"], replayed["recorded"]) == ("[0][0].content", '"You are a helper"')
    assert report["failure"] == f"input_mismatch: {cause}"


@pytest.mark.parametrize(("file", "expected"), [
    ("weather.cassette.json", "weather"),
    ("weather.json", "weather"),
    ("weather", "weather"),
    ("weather.cassette", "weather.cassette"),
])
def test_without_a_name_a_test_is_named_after_its_cassette_as_in_typescript(
    file: str, expected: str, tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # TypeScript's cassetteTest drops `.cassette.json` or `.json`; Path.stem kept `weather.cassette`.
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def get_weather(city: str) -> str:
        return f"rain in {city}"

    @r8.trace("agent")
    def agent() -> str:
        return get_weather("Oslo")

    @r8.trace("agent")
    async def async_agent() -> str:
        return get_weather("Oslo")

    for kind in ("sync", "async"):
        reports = tmp_path / kind / "reports"
        monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
        path = tmp_path / kind / file
        if kind == "sync":
            cassette_test(agent, path, reincarn8=r8, record="all")
            cassette_test(agent, path, reincarn8=r8, record="none")
        else:
            asyncio.run(acassette_test(async_agent, path, reincarn8=r8, record="all"))
            asyncio.run(acassette_test(async_agent, path, reincarn8=r8, record="none"))
        assert sorted(entry.name for entry in reports.iterdir()) == [f"{expected}.json"], kind
        assert json.loads((reports / f"{expected}.json").read_text("utf-8"))["name"] == expected, kind


def test_a_report_says_what_it_is_and_lists_at_most_50_divergences_with_their_count(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    r8, _ = make_trace()
    state: dict = {"turns": 40}  # 80 calls
    path = tmp_path / "long.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    cassette_test(build_chatty(r8, state), path, reincarn8=r8, record="all", name="recorded")
    recorded = json.loads((reports / "recorded.json").read_text("utf-8"))
    assert list(recorded)[:2] == ["format", "version"]
    assert (recorded["format"], recorded["version"]) == ("reincarn8.cassette-report", 1)
    assert (recorded["divergences"], recorded["divergenceCount"]) == ([], 0)

    state["edit"] = 0
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_chatty(r8, state), path, reincarn8=r8, record="none", name="diverged")
    report = json.loads((reports / "diverged.json").read_text("utf-8"))
    total = len(raised.value.result.divergences)
    assert total == 80  # the changed call, then the 79 the run never made
    for fields in (report, report["replay"]):
        assert len(fields["divergences"]) == 50 and fields["divergenceCount"] == total
        keys = list(fields)
        assert keys[keys.index("divergences") + 1] == "divergenceCount"
    assert report["divergences"][0]["kind"] == "input_mismatch"
    # Only the report is cut: the result, its JSON and the failures keep every divergence.
    assert len(raised.value.result.to_json()["divergences"]) == len(raised.value.failures) == total


def header(error: BaseException) -> str:
    return str(error).split("\n", 1)[0]


def test_the_header_says_the_run_stopped_when_it_ended_before_the_recorded_calls(tmp_path) -> None:
    r8, _ = make_trace()
    path = tmp_path / "chatty.json"
    cassette_test(build_chatty(r8, {"turns": 3}), path, reincarn8=r8, record="all")
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_chatty(r8, {"turns": 1}), path, reincarn8=r8, record="none")
    assert header(raised.value) == (
        'the replay did not follow the cassette (the run stopped before the 2nd llm "chat" call):'
    )


def test_the_header_names_a_new_call_and_a_renamed_root(tmp_path) -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def lookup(city: str) -> str:
        return city

    @r8.span(kind="tool")
    def alert(city: str) -> str:
        return city

    def agent(name: str, extra: bool):
        def run() -> str:
            with r8.trace(name):
                lookup("Oslo")
                if extra:
                    alert("Oslo")
                return "done"
        return run

    path = tmp_path / "agent.json"
    cassette_test(agent("weather", False), path, reincarn8=r8, record="all")
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(agent("weather", True), path, reincarn8=r8, record="none")
    assert header(raised.value) == (
        'the replay did not follow the cassette (unexpected_call at a new tool "alert" call):'
    )
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(agent("forecast", False), path, reincarn8=r8, record="none")
    assert header(raised.value) == "the replay did not follow the cassette (name_mismatch at the root):"


def test_the_header_names_the_first_failed_check_cut_to_160_code_points(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"calls": 0, "city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build(r8, state), path, reincarn8=r8, record="all")
    never = satisfies("it rains", lambda run: False)
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build(r8, state), path, reincarn8=r8, record="none", name="w", expect=[never])
    assert header(raised.value) == f"w: the replay of {path} does not meet its expectations (it rains):"
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build(r8, state), path, reincarn8=r8, record="none", name="w",
                      expect=[output_equals("snow"), never, satisfies("it snows", lambda run: False)])
    assert header(raised.value) == (
        f"w: the replay of {path} does not meet its expectations "
        "(the output equals the expected value, and 2 more checks):"
    )
    accent = "\u00e9"  # one code point, two UTF-8 bytes
    long = satisfies(accent * 200, lambda run: False)
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build(r8, state), path, reincarn8=r8, record="none", name="w", expect=[long])
    assert header(raised.value) == f"w: the replay of {path} does not meet its expectations ({accent * 160}\u2026):"


def test_skipped_calls_keep_their_own_lines_and_the_cap_applies_after_folding(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"skip": False}

    @r8.span(kind="tool")
    def lookup(step: int) -> int:
        return step

    @r8.trace("agent")
    def agent() -> int:
        # The replay skips every odd lookup and goes on: each skip is its own missing_call, except the last
        # recorded lookup, which comes after every call the replay made.
        return sum(lookup(step) for step in range(60) if not (state["skip"] and step % 2))

    path = tmp_path / "skips.json"
    cassette_test(agent, path, reincarn8=r8, record="all")
    state["skip"] = True
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(agent, path, reincarn8=r8, record="none")

    error = raised.value
    assert len(error.result.divergences) == len(error.failures) == 30
    bullets = [line for line in str(error).splitlines() if line.startswith("- ")]
    # 29 skips and the stopped line, listed 20 at most.
    assert len(bullets) == 21
    assert bullets[0].startswith('- missing_call: The recording\'s 2nd tool "lookup" call (')
    assert bullets[19].startswith('- missing_call: The recording\'s 40th tool "lookup" call (')
    assert bullets[-1] == "- \u2026 and 10 more (all of them are in .failures)"
    assert "then the run stopped" not in str(error)  # it is the 30th line, past the cap
    assert error.failures[-1].startswith('missing_call: The recording\'s 60th tool "lookup" call (')


def test_a_replay_from_a_span_keeps_the_region_in_its_lines() -> None:
    from types import SimpleNamespace

    from reincarn8.testing import _divergence_line

    divergence = SimpleNamespace(kind="missing_call", region="after", message="m")
    assert _divergence_line(SimpleNamespace(from_span_id="abc"), divergence) == "missing_call (after): m"
    assert _divergence_line(SimpleNamespace(from_span_id=None), divergence) == "missing_call: m"


def test_results_print_a_summary(tmp_path) -> None:
    r8, _ = make_trace()
    state: dict = {}
    path = tmp_path / "chatty.json"
    recorded = cassette_test(build_chatty(r8, state), path, reincarn8=r8, record="all")
    trace_id = recorded.record.trace_id
    assert repr(recorded.record) == f"RecordResult(ok=True, trace_id='{trace_id}', spans=21)"
    assert repr(recorded) == f"CassetteRun(mode='recorded', cassette_path={path!r}, record={recorded.record!r})"
    replayed = cassette_test(build_chatty(r8, state), path, reincarn8=r8, record="none")
    assert repr(replayed.replay) == (
        f"ReplayResult(ok=True, divergences=0, calls={{'cached': 20, 'live': 1, 'blocked': 0}}, "
        f"trace_id='{replayed.replay.trace_id}')"
    )
    state["edit"] = 1
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_chatty(r8, state), path, reincarn8=r8, record="none")
    result = raised.value.result
    assert repr(result) == (
        "ReplayResult(ok=False, error=ReplayDivergenceError, divergences=18 (first: input_mismatch at llm \"chat\", "
        f"recorded span {result.divergences[0].source_span_id}), calls={{'cached': 2, 'live': 1, 'blocked': 1}}, "
        f"trace_id='{result.trace_id}')"
    )


AGENT_MODULE = """
from reincarn8 import Reincarn8

r8 = Reincarn8(enabled=False, logger=lambda p: None)


@r8.span(kind="tool")
def roll(label: str) -> str:
    return label


def agent(label: str):
    return lambda: r8.trace("agent")(lambda: roll(label))()
"""


def test_tests_of_the_same_name_get_their_own_cassettes(pytester: pytest.Pytester, monkeypatch) -> None:
    """Two files with a test of the same name, and two classes with a method of the same name, each record and
    replay their own cassette (they shared one: the second replayed the first's and failed)."""
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    # A module name nothing installs: an installed `agents` (the OpenAI Agents SDK) would be imported instead.
    pytester.makepyfile(r8_cassette_agent=AGENT_MODULE)
    test = "def test_happy_path(reincarn8_cassette):\n    reincarn8_cassette(agent({label!r}), reincarn8=r8)\n"
    pytester.makepyfile(
        test_a="from r8_cassette_agent import agent, r8\n\n" + test.format(label="a"),
        test_b="from r8_cassette_agent import agent, r8\n\n" + test.format(label="b"),
        test_classes=(
            "from r8_cassette_agent import agent, r8\n\n\nclass TestRain:\n    class TestHeavy:\n"
            "        def test_run(self, reincarn8_cassette):\n"
            "            reincarn8_cassette(agent('heavy'), reincarn8=r8)\n"
            "\n\nclass TestSun:\n    def test_run(self, reincarn8_cassette):\n"
            "        reincarn8_cassette(agent('sun'), reincarn8=r8)\n"
        ),
    )
    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    pytester.runpytest_inprocess("-p", "no:cacheprovider").assert_outcomes(passed=4)
    cassettes = pytester.path / "cassettes"
    assert sorted(str(path.relative_to(cassettes)).replace("\\", "/") for path in cassettes.rglob("*.json")) == [
        "test_a/test_happy_path.json",
        "test_b/test_happy_path.json",
        "test_classes/TestRain.TestHeavy.test_run.json",
        "test_classes/TestSun.test_run.json",
    ]
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    pytester.runpytest_inprocess("-p", "no:cacheprovider").assert_outcomes(passed=4)


def test_a_failing_cassette_test_shows_the_test_and_the_message_not_the_sdk_frames(
    pytester: pytest.Pytester, monkeypatch
) -> None:
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    # A module name nothing installs: an installed `agents` (the OpenAI Agents SDK) would be imported instead.
    pytester.makepyfile(r8_cassette_agent=AGENT_MODULE)
    pytester.makepyfile(
        test_weather=(
            "import os\n\nimport pytest\n\nfrom r8_cassette_agent import agent, r8\n"
            "from reincarn8.testing import output_equals\n\n\n"
            "def test_weather(reincarn8_cassette):\n"
            "    reincarn8_cassette(agent(os.environ.get('LABEL', 'rain')), reincarn8=r8)\n\n\n"
            "@pytest.mark.asyncio\nasync def test_weather_async(reincarn8_cassette):\n"
            "    async def run():\n        return agent(os.environ.get('LABEL', 'rain'))()\n"
            "    await reincarn8_cassette.arun(run, reincarn8=r8)\n\n\n"
            "def test_expect(reincarn8_cassette):\n"
            "    reincarn8_cassette(agent('rain'), reincarn8=r8, expect=[output_equals('snow')])\n\n\n"
            "def test_never_recorded(reincarn8_cassette):\n"
            "    if os.environ.get('LABEL'):\n        reincarn8_cassette(agent('rain'), reincarn8=r8)\n"
        )
    )
    monkeypatch.setenv("REINCARN8_RECORD", "missing")
    pytester.runpytest_inprocess("-p", "no:cacheprovider").assert_outcomes(passed=3, failed=1)
    monkeypatch.setenv("REINCARN8_RECORD", "none")
    monkeypatch.setenv("LABEL", "sun")
    for style in ("long", "short"):
        result = pytester.runpytest_inprocess("-p", "no:cacheprovider", f"--tb={style}")
        result.assert_outcomes(failed=4)
        output = result.stdout.str()
        # The `E` lines only: the short summary repeats the message as far as the terminal is wide.
        mismatches = re.findall(r"^E +reincarn8\.testing\.CassetteMismatch: the replay did not follow", output, re.M)
        assert len(mismatches) == 2, output
        assert "no cassette at " in output  # test_never_recorded
        assert "does not meet its expectations" in output  # test_expect's outcome check
        assert "reincarn8_cassette(agent(" in output and "await reincarn8_cassette.arun(run" in output
        assert "testing.py" not in output, output


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("test_x[celsius]", "test_x[celsius]"),
        ("TestRain.test_x[units=c]", "TestRain.test_x[units=c]"),
        ("test_b[a b]", "test_b[a_b]-" + hashlib.sha256(b"test_b[a b]").hexdigest()[:8]),
        ("test_b[a_b]", "test_b[a_b]"),
    ],
)
def test_a_cassette_file_name_keeps_readable_names_and_hashes_changed_ones(name: str, expected: str) -> None:
    assert cassette_file_name(name) == expected


def test_params_that_differ_only_in_case_get_different_files() -> None:
    # Windows and macOS file names ignore case. Only the [params] part is hashed for its capitals.
    names = ["test_x[a]", "test_x[A]", "TestRain.test_X[Oslo]", "TestRain.test_X"]
    files = [cassette_file_name(name) for name in names]
    assert len({file.lower() for file in files}) == 4
    assert files[0] == "test_x[a]" and files[3] == "TestRain.test_X"
    assert files[1] == "test_x[A]-" + hashlib.sha256(b"test_x[A]").hexdigest()[:8]
    assert files[2].startswith("TestRain.test_X[Oslo]-")


def test_names_that_differ_only_in_replaced_characters_get_different_files() -> None:
    names = ["test_b[a b]", "test_b[a/b]", "test_b[a_b]", "test_b[a\\b]", "test_b[a  b]"]
    assert len({cassette_file_name(name) for name in names}) == len(names)


@pytest.mark.parametrize("character", list(':*?"<>|'))
def test_characters_windows_does_not_allow_in_file_names_are_replaced(character: str) -> None:
    name = cassette_file_name(f"test_x[a{character}b]")
    assert not set(':*?"<>|\\/') & set(name)
    assert name.startswith("test_x[a_b]-") and len(name) == len("test_x[a_b]-") + 8


def test_a_300_character_param_is_cut_to_100_characters_and_hashed() -> None:
    one, two = (cassette_file_name(f"test_x[{'y' * 300}{end}]") for end in ("1", "2"))
    assert len(one) == len(two) == 100 + 9
    assert one[:100] == two[:100] and one != two


def test_the_cassette_path_has_the_file_stem_and_the_class(tmp_path) -> None:
    test_file = tmp_path / "tests" / "test_weather.py"
    assert cassette_path_for(test_file, "test_rain[heavy]") == (
        tmp_path / "tests" / "cassettes" / "test_weather" / "test_rain[heavy].json"
    )
    assert cassette_path_for(test_file, "test_rain", "TestDaily.TestOslo") == (
        tmp_path / "tests" / "cassettes" / "test_weather" / "TestDaily.TestOslo.test_rain.json"
    )
