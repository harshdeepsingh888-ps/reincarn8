"""fixtures/contract/cassette-reports.json: the cassette test's REPORT, field for field the same in both SDKs
(packages/sdk/test/report-parity.test.ts runs the same cases through cassetteTest). Each case replays its cassette
with a small agent that follows a script, through the real cassette_test and through the reincarn8_cassette pytest
fixture, and the report each writes must equal the case's expected one, durationMs aside. The fixture's description
says how a script runs."""

from __future__ import annotations

import builtins
import json
from pathlib import Path
from typing import Any

import pytest

from reincarn8 import Reincarn8
from reincarn8.testing import (
    cassette_file_name,
    cassette_path_for,
    cassette_test,
    output_equals,
    output_matches,
    tool_called,
    tool_not_called,
)

pytest_plugins = ["pytester"]

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "contract" / "cassette-reports.json"
CASES: list[dict[str, Any]] = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
#: The report fields both SDKs write and the fixture pins.
COMPARED = ("status", "failure", "calls", "divergences", "divergenceCount")


def make_error(spec: dict[str, str]) -> Exception:
    """An exception whose type name is spec["type"]: the built-in of that name, else a class made for it."""
    found = getattr(builtins, spec["type"], None)
    cls = found if isinstance(found, type) and issubclass(found, Exception) else type(spec["type"], (Exception,), {})
    return cls(spec["message"])


def scripted_agent(r8: Reincarn8, script: dict[str, Any]):
    """The agent a script describes: one root span, "agent", making its calls in order, then returning or raising."""

    def call(step: dict[str, Any]) -> Any:
        def body(_input: Any) -> Any:
            if "throws" in step:
                raise make_error(step["throws"])
            return step.get("returns")

        traced = r8.span(kind=step["kind"], name=step["name"])(body)
        if step.get("catch"):
            try:
                return traced(step["input"])
            except Exception:
                return None
        return traced(step["input"])

    def agent() -> Any:
        for step in script["calls"]:
            call(step)
        end = script["end"]
        if "throws" in end:
            raise make_error(end["throws"])
        return end["returns"]

    return r8.trace("agent")(agent)


def matchers(specs: list[dict[str, Any]]) -> list[Any]:
    built = []
    for spec in specs:
        if "outputMatches" in spec:
            built.append(output_matches(spec["outputMatches"]))
        elif "outputEquals" in spec:
            built.append(output_equals(spec["outputEquals"]))
        elif "toolCalled" in spec:
            built.append(tool_called(spec["toolCalled"], times=spec.get("times")))
        else:
            built.append(tool_not_called(spec["toolNotCalled"]))
    return built


def case_options(case: dict[str, Any]) -> dict[str, Any]:
    """The case's options as cassette_test's keyword arguments."""
    options = case.get("options", {})
    keywords: dict[str, Any] = {"record": options.get("record", "none")}
    if "compareOutput" in options:
        keywords["compare_output"] = options["compareOutput"]
    if "expect" in options:
        keywords["expect"] = matchers(options["expect"])
    return keywords


def run_case(case: dict[str, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Runs the case through cassette_test and returns the report it wrote."""
    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    monkeypatch.delenv("REINCARN8_RECORD", raising=False)
    cassette = tmp_path / "case.cassette.json"
    if case.get("cassette") is not None:
        cassette.write_text(json.dumps(case["cassette"]), encoding="utf-8")
    r8 = Reincarn8(enabled=False, logger=lambda _problem: None)
    try:
        agent = scripted_agent(r8, case["script"])
        cassette_test(agent, cassette, reincarn8=r8, name=case["name"], **case_options(case))
    except Exception:
        pass  # a failing case fails its test; the report is what is compared
    return json.loads((reports / f"{cassette_file_name(case['name'])}.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_the_report_is_the_contracts(case: dict[str, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    report = run_case(case, tmp_path, monkeypatch)
    assert {field: report.get(field) for field in COMPARED} == case["expected"]


#: The test module the fixture's run collects: one test per case, each replaying through reincarn8_cassette with the
#: cassette at the fixture's own path and named, in its report, by the test's node id.
FIXTURE_MODULE = """
import pytest
from reincarn8 import Reincarn8
from test_report_parity import CASES, case_options, scripted_agent

@pytest.mark.parametrize("index", range(len(CASES)), ids=[f"case{i}" for i in range(len(CASES))])
def test_case(reincarn8_cassette, index):
    case = CASES[index]
    r8 = Reincarn8(enabled=False, logger=lambda _problem: None)
    reincarn8_cassette(scripted_agent(r8, case["script"]), reincarn8=r8, **case_options(case))
"""


def test_the_pytest_fixture_writes_the_same_reports(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    """Every case again, through reincarn8_cassette: the report it writes is the one cassette_test writes."""
    reports = pytester.path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    monkeypatch.delenv("REINCARN8_RECORD", raising=False)
    monkeypatch.syspath_prepend(str(Path(__file__).parent))
    pytester.makeini("[pytest]\nasyncio_default_fixture_loop_scope = function\n")
    module = pytester.makepyfile(test_parity_cases=FIXTURE_MODULE)
    for index, case in enumerate(CASES):
        if case.get("cassette") is not None:
            cassette = cassette_path_for(module, f"test_case[case{index}]")
            cassette.parent.mkdir(parents=True, exist_ok=True)
            cassette.write_text(json.dumps(case["cassette"]), encoding="utf-8")
    result = pytester.runpytest_inprocess("-p", "no:cacheprovider")
    # A test passes when its report says passed, or recorded with no failure (a recording whose run threw fails).
    passing = sum(case["expected"]["failure"] is None for case in CASES)
    result.assert_outcomes(passed=passing, failed=len(CASES) - passing)
    for index, case in enumerate(CASES):
        name = cassette_file_name(f"test_parity_cases.py::test_case[case{index}]")
        report = json.loads((reports / f"{name}.json").read_text(encoding="utf-8"))
        assert {field: report.get(field) for field in COMPARED} == case["expected"], case["name"]


def test_every_case_has_a_unique_name() -> None:
    assert len({case["name"] for case in CASES}) == len(CASES)
