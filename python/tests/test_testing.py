from __future__ import annotations

import asyncio
import hashlib
import json
import re

import pytest

from helpers import make_trace
from reincarn8 import ReplaySetupError
from reincarn8.testing import (
    CassetteMismatch,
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
    with pytest.raises(CassetteMismatch, match=r"input_mismatch \(before\)") as raised:
        cassette_test(agent, path, reincarn8=r8, name="changed input")
    assert raised.value.result.divergences[0].name == "lookup"
    report = json.loads((reports / "changed_input.json").read_text("utf-8"))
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
    assert diverged["failure"].startswith("input_mismatch (before): ")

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
    with pytest.raises(CassetteMismatch, match=r"input_mismatch \(before\)") as raised:
        cassette_test(build(r8, state), path, reincarn8=r8, expect=[output_matches("degrees")])
    assert raised.value.failures[0].startswith("input_mismatch (before)")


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
    assert rest and all(line.startswith("- missing_call") for line in rest), rest
    assert "REINCARN8_RECORD" not in message and "record the cassette" not in message
    assert isinstance(raised.value.__cause__, TypeError) and str(raised.value.__cause__) == "client is None"
    assert raised.value.failures[0] == first
    report = json.loads((reports / "bug.json").read_text("utf-8"))
    assert report["status"] == "failed" and report["failure"] == first


def test_an_error_after_the_same_calls_fails_as_itself(tmp_path) -> None:
    """No divergence to explain: the run's own error, unchanged, as a run that fails like its recording does."""
    r8, _ = make_trace()
    state = {"city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    state["bug"] = "after"
    with pytest.raises(KeyError, match="answer"):
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none")


def test_a_changed_input_still_fails_as_a_divergence(tmp_path) -> None:
    r8, _ = make_trace()
    state = {"city": "Paris"}
    path = tmp_path / "weather.json"
    cassette_test(build_failing(r8, state), path, reincarn8=r8, record="all")
    state["city"] = "Berlin"
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(build_failing(r8, state), path, reincarn8=r8, record="none")
    assert str(raised.value).startswith("the replay did not follow the cassette:\n- input_mismatch (before)")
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


def test_a_long_run_that_diverges_early_lists_twenty_divergences_and_keeps_them_all(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    r8, _ = make_trace()
    state = {"changed": False}

    @r8.span(kind="tool")
    def lookup(step: int) -> int:
        return step

    @r8.trace("agent")
    def agent() -> int:
        total = 0
        for step in range(60):
            # The third lookup's input changes: the replay stops there, and every later lookup is missing.
            total += lookup(step + 1000 if state["changed"] and step == 2 else step)
        return total

    path = tmp_path / "long.json"
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    cassette_test(agent, path, reincarn8=r8, record="all")
    state["changed"] = True
    with pytest.raises(CassetteMismatch) as raised:
        cassette_test(agent, path, reincarn8=r8, record="none", name="long")

    error = raised.value
    divergences = error.result.divergences
    assert len(divergences) > 20
    # The error's own divergence (input_mismatch) and every missing call are in failures and in the report.
    assert len(error.failures) >= len(divergences)
    bullets = [line for line in str(error).splitlines() if line.startswith("- ")]
    assert len(bullets) == 21
    hidden = len(error.failures) - 20 - (1 if error.failures[0].startswith("the run threw") else 0)
    assert bullets[-1] == f"- … and {hidden} more (all of them are in .failures)"
    report = json.loads((reports / "long.json").read_text("utf-8"))
    assert len(report["replay"]["divergences"]) == len(divergences)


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
    pytester.makepyfile(agents=AGENT_MODULE)
    test = "def test_happy_path(reincarn8_cassette):\n    reincarn8_cassette(agent({label!r}), reincarn8=r8)\n"
    pytester.makepyfile(
        test_a="from agents import agent, r8\n\n" + test.format(label="a"),
        test_b="from agents import agent, r8\n\n" + test.format(label="b"),
        test_classes=(
            "from agents import agent, r8\n\n\nclass TestRain:\n    class TestHeavy:\n"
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
    pytester.makepyfile(agents=AGENT_MODULE)
    pytester.makepyfile(
        test_weather=(
            "import os\n\nimport pytest\n\nfrom agents import agent, r8\n"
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
        assert output.count("CassetteMismatch: the replay did not follow the cassette") == 2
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
