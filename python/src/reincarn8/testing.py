"""Cassette tests: record an agent run once, then replay it in every test run, offline.

    from reincarn8.testing import cassette_test

    def test_weather_agent():
        run = cassette_test(weather_agent, "tests/cassettes/weather.json")
        assert "Paris" in run.value

REINCARN8_RECORD picks what happens:

- ``none`` (the default): replay the cassette; a missing cassette fails the test;
- ``missing``: record the cassette if it does not exist yet, else replay it;
- ``all``: record again, overwriting the cassette.

A replay serves every llm, tool and retrieval call from the cassette, so no
provider is called; a divergence (a call with another input, a missing or an
unexpected call) fails the test. ``expect=`` adds outcome checks on what the run
returned and which tools it called (``output_equals``, ``output_matches``,
``tool_called``, ``tool_not_called``, ``satisfies``). With REINCARN8_REPORT_DIR set, each run
writes a JSON report there. With pytest, the ``reincarn8_cassette`` fixture
names the cassette after the test file and the test: ``tests/cassettes/<file stem>/<test name>.json``.
"""

from __future__ import annotations

import hashlib
import inspect
import json
import os
import re
import time
from collections.abc import Awaitable, Callable, Generator, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ._atomic import write_atomic
from ._json import canonical_json
from ._mask import Mask
from ._replay_messages import (
    call_label,
    divergence_cause,
    error_description,
    expectations_cause,
    no_trace_outcome_line,
    nothing_recorded_message,
    outcome_line,
    output_differs_message,
    output_mismatch_message,
    recording_header,
    rerecord_hint,
    stopped_line,
)
from ._replay_session import (
    CACHED_KINDS,
    Divergence,
    RecordResult,
    ReplayBlockedError,
    ReplayDivergenceError,
    ReplayResult,
    ReplaySetupError,
)
from ._serialize import UNDEFINED, to_json_value
from ._served_ancestors import outermost_served_ancestors
from ._tracer import Reincarn8, get_default_reincarn8

RECORD_MODES = ("none", "missing", "all")


class CassetteMismatch(AssertionError):
    """The replay did not follow the cassette, or the run did not meet its expectations."""

    def __init__(self, message: str, result: ReplayResult | None, failures: Sequence[str] = ()) -> None:
        super().__init__(message)
        #: The replay; None when a recorded run failed its expectations.
        self.result = result
        #: One line per failure.
        self.failures = list(failures)


@dataclass
class RunOutcome:
    """What a run did, as an outcome matcher sees it."""

    #: What the function returned.
    value: Any
    #: That value as JSON, the way the SDK records an output: masked, if the client has a mask (None when it has
    #: none). It is what the function returned, not the root span's recorded output, which set_output changes.
    output: Any
    #: The tool calls the run made, served or live, by span name, in the order they started. A tool called inside
    #: another tool, LLM or retrieval call is not counted: a replay serves that call whole and never runs what is
    #: inside it, so a recording and its replay count the same calls.
    tool_calls: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class OutcomeMatcher:
    """One expectation about a run's outcome. ``check`` returns None when it holds, else why not."""

    description: str
    check: Callable[[RunOutcome], Any]


def _json_of(value: Any, mask: Mask | None = None) -> Any:
    converted = to_json_value(value, mask=mask)
    return None if converted is UNDEFINED else converted


def output_equals(expected: Any) -> OutcomeMatcher:
    """The run returned this value, compared as canonical JSON (key order does not matter)."""
    want = _json_of(expected)

    def check(run: RunOutcome) -> str | None:
        expected, returned = canonical_json(want), canonical_json(run.output)
        return None if expected == returned else output_differs_message(expected, returned)

    return OutcomeMatcher("the output equals the expected value", check)


def _output_text(output: Any) -> str:
    if output is None:
        return ""
    return output if isinstance(output, str) else canonical_json(output)


def output_matches(pattern: str | re.Pattern[str]) -> OutcomeMatcher:
    """The run's output contains this text, or matches this compiled regular expression
    (re.search). An output that is not a string is matched as its JSON text."""
    if isinstance(pattern, str):
        description = f"the output contains {json.dumps(pattern, ensure_ascii=False)}"
    else:
        description = f"the output matches /{pattern.pattern}/"

    def check(run: RunOutcome) -> str | None:
        text = _output_text(run.output)
        found = pattern in text if isinstance(pattern, str) else pattern.search(text) is not None
        if found:
            return None
        shown = text if len(text) <= 200 else text[:200] + "..."
        return f"it does not: {json.dumps(shown, ensure_ascii=False)}"

    return OutcomeMatcher(description, check)


def _times(count: int) -> str:
    return f"{count} time{'' if count == 1 else 's'}"


def tool_called(name: str, *, times: int | None = None) -> OutcomeMatcher:
    """The run called the tool with this span name: at least once, or exactly ``times`` times."""
    quoted = json.dumps(name, ensure_ascii=False)
    description = f"the tool {quoted} is called" + ("" if times is None else f" {_times(times)}")

    def check(run: RunOutcome) -> str | None:
        count = run.tool_calls.count(name)
        if (count > 0) if times is None else (count == times):
            return None
        called = ", ".join(json.dumps(call, ensure_ascii=False) for call in run.tool_calls) or "no tools"
        return f"it was called {_times(count)}; the run called {called}"

    return OutcomeMatcher(description, check)


def tool_not_called(name: str) -> OutcomeMatcher:
    """The run never called the tool with this span name."""

    def check(run: RunOutcome) -> str | None:
        count = run.tool_calls.count(name)
        return None if count == 0 else f"it was called {_times(count)}"

    return OutcomeMatcher(f"the tool {json.dumps(name, ensure_ascii=False)} is not called", check)


def satisfies(description: str, predicate: Callable[[RunOutcome], Any]) -> OutcomeMatcher:
    """Your own check: ``predicate`` gets the RunOutcome and returns True when it holds. With
    acassette_test it may be async. An exception fails the check."""

    def check(run: RunOutcome) -> Any:
        result = predicate(run)
        if inspect.isawaitable(result):
            return _AsyncVerdict(result)
        return None if result else "it does not hold"

    return OutcomeMatcher(description, check)


class _AsyncVerdict:
    """An async predicate's verdict: awaited by acassette_test, closed unawaited by cassette_test."""

    def __init__(self, result: Awaitable[Any]) -> None:
        self._result = result

    def __await__(self) -> Generator[Any, None, str | None]:
        return self._resolve().__await__()

    async def _resolve(self) -> str | None:
        return None if await self._result else "it does not hold"

    def close(self) -> None:
        close = getattr(self._result, "close", None)
        if close is not None:
            close()


class _Failure(str):
    """A failed outcome check's line, which also keeps the check's description for the message's header."""

    description: str


def _failure(matcher: OutcomeMatcher, reason: str) -> str:
    line = _Failure(f"expect: {matcher.description}: " + reason.replace("\n", "\n    "))
    line.description = matcher.description
    return line


def _check_expectations(
    matchers: Sequence[OutcomeMatcher], run: RunOutcome, mask: Mask | None = None
) -> list[str]:
    failures: list[str] = []
    for matcher in matchers:
        try:
            reason = matcher.check(run)
            if inspect.isawaitable(reason):
                close = getattr(reason, "close", None)
                if close is not None:
                    close()
                reason = "the check is async: use acassette_test"
        except Exception as error:  # a failing check is a failure, not a crash
            reason = f"the check threw {_error_text(error, mask)}"
        if reason is not None:
            failures.append(_failure(matcher, reason))
    return failures


async def _acheck_expectations(
    matchers: Sequence[OutcomeMatcher], run: RunOutcome, mask: Mask | None = None
) -> list[str]:
    failures: list[str] = []
    for matcher in matchers:
        try:
            reason = matcher.check(run)
            if inspect.isawaitable(reason):
                reason = await reason
        except Exception as error:  # a failing check is a failure, not a crash
            reason = f"the check threw {_error_text(error, mask)}"
        if reason is not None:
            failures.append(_failure(matcher, reason))
    return failures


def _top_level_tools(spans: list[tuple[str, str | None, str, str]]) -> list[str]:
    """Names of the tool spans, given as (span id, parent id, name, kind), with no llm, tool or retrieval ancestor
    (a replay serves that one whole and never runs what is inside it). One pass over the spans."""
    outermost = outermost_served_ancestors((span_id, parent, kind) for span_id, parent, _, kind in spans)
    return [name for span_id, _, name, kind in spans if kind == "tool" and outermost.get(span_id) is None]


def _recorded_outcome(result: RecordResult) -> RunOutcome:
    spans = (result.cassette or {}).get("spans", [])
    tools = _top_level_tools([(s["spanId"], s.get("parentSpanId"), s["name"], s.get("kind", "")) for s in spans])
    return RunOutcome(result.outcome.value, _json_of(result.outcome.value, result._mask), tools)


def _replayed_outcome(result: ReplayResult) -> RunOutcome:
    steps = [step for step in result.steps if step.mode != "blocked"]
    tools = _top_level_tools([(step.span_id, step.parent_span_id, step.name, step.kind) for step in steps])
    return RunOutcome(result.outcome.value, _json_of(result.outcome.value, result._mask), tools)


def _expectations_failed(label: str, path: Path, failures: list[str], result: ReplayResult | None) -> CassetteMismatch:
    what = f"the recorded run ({path} was written)" if result is None else f"the replay of {path}"
    first = failures[0] if failures else None
    description = first.description if isinstance(first, _Failure) else None
    cause = "" if description is None else f" ({expectations_cause(description, len(failures) - 1)})"
    return CassetteMismatch(
        f"{label}: {what} does not meet its expectations{cause}:\n" + "\n".join(f"- {line}" for line in failures),
        result,
        failures,
    )


@dataclass
class CassetteRun:
    #: "recorded" or "replayed".
    mode: str
    cassette_path: Path
    record: RecordResult | None = None
    replay: ReplayResult | None = None

    def __repr__(self) -> str:
        result = f"replay={self.replay!r}" if self.replay is not None else f"record={self.record!r}"
        return f"CassetteRun(mode={self.mode!r}, cassette_path={self.cassette_path!r}, {result})"

    @property
    def value(self) -> Any:
        """What the function returned."""
        outcome = self.replay.outcome if self.replay is not None else self.record.outcome  # type: ignore[union-attr]
        return outcome.value


def _checked_mode(value: str, source: str) -> str:
    mode = value.strip().lower() or "none"
    if mode not in RECORD_MODES:
        raise ValueError(f"{source} must be one of {', '.join(RECORD_MODES)}, not {mode!r}")
    return mode


def record_mode(env: Any = None) -> str:
    return _checked_mode((env if env is not None else os.environ).get("REINCARN8_RECORD", "none"), "REINCARN8_RECORD")


#: What pytest's --reincarn8-record set for this session (None when not given, or outside pytest), and whether the
#: pytest plugin is configured. pytest_configure sets both and pytest_unconfigure restores them, so a pytest run inside
#: another (pytester) leaves the outer one's as they were.
_pytest_record: str | None = None
_in_pytest = False


def _effective_mode(record: str | None) -> str:
    return record or _pytest_record or record_mode()


def _rerecord_hint() -> str:
    """The shared hint (rerecord_hint, the same in both SDKs), naming pytest's option too when pytest runs the test."""
    hint = rerecord_hint()
    return f"{hint[:-1]} (or pytest --reincarn8-record=all)." if _in_pytest else hint


def _resolve(reincarn8: Reincarn8 | None) -> Reincarn8:
    found = reincarn8 or get_default_reincarn8()
    if found is None:
        raise RuntimeError("cassette_test needs a Reincarn8: pass reincarn8=, or create one before the test runs")
    return found


def _should_record(path: Path, mode: str) -> bool:
    return mode == "all" or (mode == "missing" and not path.exists())


def _write_cassette(path: Path, result: RecordResult) -> None:
    __tracebackhide__ = True  # pytest shows the test's line and the message, not the SDK's frames
    if result.cassette is None:
        raise AssertionError(nothing_recorded_message())
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(result.cassette, indent=2, ensure_ascii=False) + "\n"
    # Whole or not at all: a re-record that fails part-way leaves the cassette that was there. LF on every OS, so
    # the same recording is the same bytes wherever it is made.
    write_atomic(path, lambda handle: handle.write(text))


def _load_cassette(path: Path) -> dict[str, Any]:
    __tracebackhide__ = True  # pytest shows the test's line and the message, not the SDK's frames
    if not path.exists():
        raise AssertionError(
            f"no cassette at {path}: record it with REINCARN8_RECORD=missing (or all)"
        )
    return json.loads(path.read_text(encoding="utf-8"))


def _error_text(error: BaseException | None, mask: Mask | None = None) -> str:
    if error is None:
        return "the run failed"
    return f"{type(error).__name__}: {error if mask is None else mask(str(error), ('message',))}"


def _run_threw(result: ReplayResult) -> BaseException | None:
    """The error the run threw itself, when the replay also diverged: not one the replay raised to stop it (a
    divergence, a blocked tool, a setup problem), so most likely a bug in the code under test. The divergences are
    then what it led to, not changes to record (allowed or not). None when there is no such error, or no divergence
    to explain: a run that fails with no divergence fails as its own error, as it did when recorded."""
    error = result.outcome.error
    if result.outcome.ok or error is None or isinstance(error, _REPLAY_ERRORS):
        return None
    return error if result.divergences else None


_REPLAY_ERRORS = (ReplayDivergenceError, ReplayBlockedError, ReplaySetupError)


def _threw_itself(result: ReplayResult) -> BaseException | None:
    """The error the run threw itself, not one the replay raised to stop it: for an outcome line, as cassetteTest
    puts the run's own error first."""
    error = result.outcome.error
    if result.outcome.ok or error is None or isinstance(error, _REPLAY_ERRORS):
        return None
    return error


def _replay_options(cassette: dict[str, Any], live_tools: Any, on_divergence: str) -> dict[str, Any]:
    """A full replay of the cassette, as Reincarn8.replay passes it on."""
    return {
        "source_trace_id": None,
        "cassette": cassette,
        "from_span_id": None,
        "live_tools": live_tools,
        "on_divergence": on_divergence,
    }


def _compares_output(compare_output: bool | None, expect: Sequence[OutcomeMatcher]) -> bool:
    """compare_output, else on when no expect checks are given, as cassetteTest's compareOutput."""
    return (not expect) if compare_output is None else compare_output


def _root(spans: Sequence[dict[str, Any]]) -> dict[str, Any] | None:
    """A trace's root span: the first span without a parent."""
    return next((span for span in spans if span.get("parentSpanId") is None), None)


def _compare_outcome(cassette: dict[str, Any], captured: Sequence[dict[str, Any]], compare_output: bool) -> list[str]:
    """The recorded root span against the replay's, as cassetteTest (@reincarn8/sdk/testing) compares them: how
    each ended (succeeded, or failed with which error type and message), then, with compare_output, what each
    returned, as canonical JSON with a line diff. Only after a replay with no divergence: after one, the run
    stopped there, so the roots say nothing more. The texts are _replay_messages', byte for byte TypeScript's."""
    spans = cassette.get("spans", [])
    root = _root(spans)
    if root is None:
        return []
    replayed = _root(captured)
    if replayed is None:
        return [no_trace_outcome_line()]
    if root.get("status") != replayed.get("status"):
        if root.get("status") == "ok":
            return [outcome_line(None, error_description(replayed.get("error")))]
        return [outcome_line(error_description(root.get("error")), None)]
    if root.get("status") == "error":
        recorded_error, replayed_error = root.get("error") or {}, replayed.get("error") or {}
        if (recorded_error.get("type"), recorded_error.get("message")) != (
            replayed_error.get("type"),
            replayed_error.get("message"),
        ):
            return [outcome_line(error_description(root.get("error")), error_description(replayed.get("error")))]
        return []
    # A cassette recorded with capture_content=False has no output to compare.
    if not compare_output or not any("input" in span or "output" in span for span in spans):
        return []
    recorded = canonical_json(root["output"]) if "output" in root else None
    returned = canonical_json(replayed["output"]) if "output" in replayed else None
    return [] if recorded == returned else [output_mismatch_message(recorded, returned)]


def _verdict(
    run: CassetteRun, failures: Sequence[str], allow_divergences: bool, outcome: Sequence[str] = ()
) -> dict[str, Any]:
    """The fields the replay-tests action reads, as cassetteTest (@reincarn8/sdk/testing) writes them: the status
    ("passed", "failed" or "recorded"), the calls, the divergences and the first failure. A replay fails as _check,
    the outcome and output comparison, and the expectations make it fail."""
    if run.replay is None:
        record = run.record
        error = None if record is None or record.outcome.ok else _error_text(record.outcome.error, record._mask)
        return {
            "status": "failed" if failures else "recorded",
            "calls": None,
            "divergences": [],
            "failure": failures[0] if failures else error,
        }
    replay = run.replay
    problems = [] if allow_divergences else [_divergence_line(replay, d) for d in replay.divergences]
    problems.extend(outcome)
    thrown = _run_threw(replay) or (_threw_itself(replay) if outcome else None)
    if thrown is not None:
        problems.insert(0, f"the run threw {_error_text(thrown, replay._mask)}")
    elif not replay.outcome.ok and not problems:
        # A run that fails as its recording did: the test fails with the run's error, worded as cassetteTest's
        # report words it.
        problems.append(f"the run threw {_error_text(replay.outcome.error, replay._mask)}")
    elif not replay.outcome.ok:
        problems.append(_error_text(replay.outcome.error, replay._mask))
    problems.extend(failures)
    return {
        "status": "failed" if problems else "passed",
        "calls": {key: replay.calls.get(key, 0) for key in ("cached", "live", "blocked")},
        "divergences": [
            _report_divergence(d) for d in replay.divergences
        ],
        "failure": problems[0] if problems else None,
    }


def _report_divergence(divergence: Divergence) -> dict[str, Any]:
    entry = {
        "kind": divergence.kind, "region": divergence.region, "name": divergence.name, "message": divergence.message,
    }
    if divergence.path is not None:
        entry.update(path=divergence.path, recorded=divergence.recorded, replayed=divergence.replayed)
    return entry


#: What a report says it is, first in its JSON: the replay-tests Action also reads reports without them.
REPORT_FORMAT = "reincarn8.cassette-report"
REPORT_VERSION = 1
#: Divergences a report lists, at its top level and in its replay; divergenceCount beside each gives the total. A run
#: that diverges early in a long recording misses every later call, about 0.5 KB each in the report.
MAX_REPORTED_DIVERGENCES = 50


def _bounded(fields: dict[str, Any]) -> dict[str, Any]:
    """The fields with `divergences` cut to MAX_REPORTED_DIVERGENCES and `divergenceCount` after it."""
    if not isinstance(fields.get("divergences"), list):
        return fields
    bounded: dict[str, Any] = {}
    for key, value in fields.items():
        if key == "divergences":
            bounded[key] = value[:MAX_REPORTED_DIVERGENCES]
            bounded["divergenceCount"] = len(value)
        else:
            bounded[key] = value
    return bounded


def _write_report(name: str, report: dict[str, Any]) -> None:
    directory = os.environ.get("REINCARN8_REPORT_DIR")
    if not directory:
        return
    report = _bounded({"format": REPORT_FORMAT, "version": REPORT_VERSION, **report})
    if isinstance(report.get("replay"), dict):
        report["replay"] = _bounded(report["replay"])
    target = Path(directory)
    target.mkdir(parents=True, exist_ok=True)
    # cassette_file_name's rule, as for cassettes: names that differ only in replaced characters, or in the case of
    # their params, would otherwise write one report.
    text = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
    # Whole or not at all, as cassettes are: the replay-tests Action reads these.
    write_atomic(target / f"{cassette_file_name(name)}.json", lambda handle: handle.write(text))


def _duration_ms(started: float) -> int:
    return round((time.monotonic() - started) * 1000)


def _report_raised(name: str, path: Path, started: float, error: BaseException) -> None:
    """A failed report for a replay that raised before it had a result: no cassette (_load_cassette's
    AssertionError, whose text says how to record one), an unreadable one, or a ReplaySetupError."""
    failure = str(error) if isinstance(error, AssertionError) else _error_text(error)
    _write_report(name, {"name": name, "mode": "replayed", "cassette": str(path), "status": "failed",
                         "durationMs": _duration_ms(started), "calls": None, "divergences": [], "failure": failure})


def _report(
    name: str,
    run: CassetteRun,
    started: float,
    failures: Sequence[str] = (),
    allow_divergences: bool = False,
    outcome: Sequence[str] = (),
) -> None:
    if not os.environ.get("REINCARN8_REPORT_DIR"):
        return
    report: dict[str, Any] = {"name": name, "mode": run.mode, "cassette": str(run.cassette_path)}
    report.update(_verdict(run, failures, allow_divergences, outcome))
    report["durationMs"] = _duration_ms(started)
    if failures:
        report["expectationFailures"] = list(failures)
    if run.replay is not None:
        report["replay"] = run.replay.to_json()
    elif run.record is not None:
        outcome: dict[str, Any] = {"ok": run.record.outcome.ok}
        if run.record.outcome.ok:
            value = to_json_value(run.record.outcome.value, mask=run.record._mask)
            if value is not UNDEFINED:
                outcome["value"] = value
        else:
            error, mask = repr(run.record.outcome.error), run.record._mask
            outcome["error"] = error if mask is None else mask(error, ("message",))
        report["record"] = {"traceId": run.record.trace_id, "outcome": outcome}
    _write_report(name, report)


#: How many divergences a CassetteMismatch's message lists; its `failures` and the report keep them all.
MAX_LISTED_DIVERGENCES = 20


def _listed(lines: list[str]) -> str:
    """The lines as a message's bullet list: the first MAX_LISTED_DIVERGENCES, then how many more there are. A run
    that diverges early in a long recording misses every later call, and pytest prints the whole message."""
    shown = [f"- {line}" for line in lines[:MAX_LISTED_DIVERGENCES]]
    if len(lines) > MAX_LISTED_DIVERGENCES:
        shown.append(f"- \u2026 and {len(lines) - MAX_LISTED_DIVERGENCES} more (all of them are in .failures)")
    return "\n".join(shown)


def _divergence_line(result: ReplayResult, divergence: Divergence) -> str:
    """`kind: message`; with the region in parentheses only for a replay from a span, where it says which side of
    the replay point the divergence is on. A full replay (a cassette test) has no replay point."""
    if result.from_span_id is None:
        return f"{divergence.kind}: {divergence.message}"
    return f"{divergence.kind} ({divergence.region}): {divergence.message}"


def _shown_lines(result: ReplayResult, cassette: dict[str, Any] | None) -> tuple[list[str], str | None]:
    """The divergences as the message lists them: the recorded calls a run never reached, because it stopped
    (raised) or ended first, folded into one stopped_line. Those are the missing calls recorded after the last
    recorded call the replay made (served or run, not one stopped at a divergence). A missing call before that
    (one the run skipped, then went on) keeps its own line. Also the header's cause: what the first line is about
    (divergence_cause), None without the cassette."""
    lines = [_divergence_line(result, d) for d in result.divergences]
    if cassette is None or not lines:
        return lines, None
    spans = {span["spanId"]: span for span in cassette.get("spans", [])}
    made = [
        spans[step.source_span_id]["sequence"]
        for step in result.steps
        if step.source_span_id in spans and step.mode != "blocked"
    ]
    last = max(made, default=-1)
    trailing = [
        index
        for index, d in enumerate(result.divergences)
        if d.kind == "missing_call" and d.source_span_id in spans and spans[d.source_span_id]["sequence"] > last
    ]
    ordered = sorted(spans.values(), key=lambda span: span["sequence"])
    siblings: dict[tuple[Any, str, str], list[dict[str, Any]]] = {}
    for span in ordered:
        siblings.setdefault((span.get("parentSpanId"), span["kind"], span["name"]), []).append(span)
    calls = [span["spanId"] for span in ordered if span["kind"] in CACHED_KINDS]

    def nth(span: dict[str, Any]) -> int:
        return siblings[(span.get("parentSpanId"), span["kind"], span["name"])].index(span) + 1

    def label(index: int) -> str:
        span = spans[result.divergences[index].source_span_id]  # type: ignore[index]
        return call_label(span["kind"], span["name"], nth(span))

    def cause(kind: str, divergence: Divergence) -> str:
        span = spans.get(divergence.source_span_id) if divergence.source_span_id is not None else None
        if span is None or kind in ("unexpected_call", "name_mismatch"):
            return divergence_cause(kind, divergence.span_kind, divergence.name, None, None, None)
        step = calls.index(span["spanId"]) + 1 if span["spanId"] in calls else None
        return divergence_cause(kind, span["kind"], span["name"], nth(span), step, len(calls))

    folded = set(trailing)
    first = next((index for index in range(len(lines)) if index not in folded), None)
    if first is not None:
        header = cause(result.divergences[first].kind, result.divergences[first])
    else:
        header = cause("stopped", result.divergences[trailing[0]])
    if not trailing:
        return lines, header
    shown = [line for index, line in enumerate(lines) if index not in folded]
    shown.append(stopped_line(len(trailing), label(trailing[0]), label(trailing[-1])))
    return shown, header


def _check(
    result: ReplayResult,
    allow_divergences: bool,
    path: Path,
    cassette: dict[str, Any] | None = None,
    outcome: Sequence[str] = (),
) -> None:
    __tracebackhide__ = True  # pytest shows the test's line and the message, not the SDK's frames
    lines = [_divergence_line(result, d) for d in result.divergences]
    if outcome and not lines:
        # As cassetteTest: no cause in the header for an outcome or output line, and an error the run threw
        # itself comes first. The replay followed the cassette's calls: what differs is how the run ended, or what
        # it returned.
        thrown = _threw_itself(result)
        if thrown is not None:
            first = f"the run threw {_error_text(thrown, result._mask)}"
            raise CassetteMismatch(
                f"{first}\nreplaying {path}, it led to:\n" + _listed(list(outcome)), result, [first, *outcome]
            ) from thrown
        raise CassetteMismatch(
            "the replay differs from the cassette:\n" + _listed(list(outcome)) + "\n" + _rerecord_hint(),
            result,
            outcome,
        )
    if result.outcome.ok and (allow_divergences or not lines):
        return
    if not result.outcome.ok and result.outcome.error is not None and not lines:
        raise result.outcome.error
    shown, cause = _shown_lines(result, cassette)
    thrown = _run_threw(result)
    if thrown is not None:
        first = f"the run threw {_error_text(thrown, result._mask)}"
        raise CassetteMismatch(
            f"{first}\nreplaying {path}, it led to:\n" + _listed(shown),
            result,
            [first, *lines],
        ) from thrown
    # After other_client, recording again would go through the same wrong client: its message says what to do.
    other_client = any(divergence.kind == "other_client" for divergence in result.divergences)
    raise CassetteMismatch(
        f"the replay did not follow the cassette{'' if cause is None else f' ({cause})'}:\n"
        + _listed(shown)
        + ("" if other_client else "\n" + _rerecord_hint()),
        result,
        lines,
    )



def _default_name(cassette: str | os.PathLike[str]) -> str:
    """A test's name when it gives none: its cassette's file name without `.cassette.json` or `.json`, as the
    TypeScript SDK's cassetteTest names it (`weather.cassette.json` gives `weather`)."""
    file = Path(cassette).name
    for suffix in (".cassette.json", ".json"):
        if file.endswith(suffix):
            return file[: -len(suffix)]
    return file


def cassette_test(
    fn: Callable[[], Any],
    cassette: str | os.PathLike[str],
    *,
    reincarn8: Reincarn8 | None = None,
    live_tools: Any = (),
    on_divergence: str = "error",
    record: str | None = None,
    name: str | None = None,
    allow_divergences: bool = False,
    expect: Sequence[OutcomeMatcher] = (),
    compare_output: bool | None = None,
) -> CassetteRun:
    """Records fn() into the cassette, or replays it from there (see the module docs).

    The record mode is, first to last: ``record=``; pytest's ``--reincarn8-record`` option, when pytest runs the
    test; the ``REINCARN8_RECORD`` environment variable; else ``none``, which replays."""
    __tracebackhide__ = True  # pytest shows the test's line and the message, not the SDK's frames
    started = time.monotonic()
    reincarn8 = _resolve(reincarn8)
    path = Path(cassette)
    label = name or _default_name(path)
    if _should_record(path, _effective_mode(record)):
        recorded = reincarn8._tracer.record(fn, "cassette_test")
        _write_cassette(path, recorded)
        run = CassetteRun("recorded", path, record=recorded)
        missed = (
            _check_expectations(expect, _recorded_outcome(recorded), recorded._mask)
            if expect and recorded.outcome.ok
            else []
        )
        _report(label, run, started, missed)
        recorded.outcome.unwrap()
        if missed:
            raise _expectations_failed(label, path, missed, None)
        return run
    try:
        cassette = _load_cassette(path)
        captured: list[dict[str, Any]] = []
        result = reincarn8._tracer.replay(
            fn, _replay_options(cassette, live_tools, on_divergence), reincarn8._cassette_fetch, captured,
            "cassette_test",
        )
    except Exception as error:
        _report_raised(label, path, started, error)
        raise
    run = CassetteRun("replayed", path, replay=result)
    compared = _compares_output(compare_output, expect)
    outcome = [] if result.divergences else _compare_outcome(cassette, captured, compared)
    failures: list[str] = []
    if expect and result.outcome.ok and not outcome and (allow_divergences or not result.divergences):
        failures = _check_expectations(expect, _replayed_outcome(result), result._mask)
    _report(label, run, started, failures, allow_divergences, outcome)
    _check(result, allow_divergences, path, cassette, outcome)
    if failures:
        raise _expectations_failed(label, path, failures, result)
    return run


async def acassette_test(
    fn: Callable[[], Any],
    cassette: str | os.PathLike[str],
    *,
    reincarn8: Reincarn8 | None = None,
    live_tools: Any = (),
    on_divergence: str = "error",
    record: str | None = None,
    name: str | None = None,
    allow_divergences: bool = False,
    expect: Sequence[OutcomeMatcher] = (),
    compare_output: bool | None = None,
) -> CassetteRun:
    """cassette_test() for an async function."""
    __tracebackhide__ = True  # pytest shows the test's line and the message, not the SDK's frames
    started = time.monotonic()
    reincarn8 = _resolve(reincarn8)
    path = Path(cassette)
    label = name or _default_name(path)
    if _should_record(path, _effective_mode(record)):
        recorded = await reincarn8._tracer.arecord(fn, "acassette_test")
        _write_cassette(path, recorded)
        run = CassetteRun("recorded", path, record=recorded)
        missed = []
        if expect and recorded.outcome.ok:
            missed = await _acheck_expectations(expect, _recorded_outcome(recorded), recorded._mask)
        _report(label, run, started, missed)
        recorded.outcome.unwrap()
        if missed:
            raise _expectations_failed(label, path, missed, None)
        return run
    try:
        cassette = _load_cassette(path)
        captured: list[dict[str, Any]] = []
        result = await reincarn8._tracer.areplay(
            fn, _replay_options(cassette, live_tools, on_divergence), reincarn8._cassette_fetch, captured,
            "acassette_test",
        )
    except Exception as error:
        _report_raised(label, path, started, error)
        raise
    run = CassetteRun("replayed", path, replay=result)
    compared = _compares_output(compare_output, expect)
    outcome = [] if result.divergences else _compare_outcome(cassette, captured, compared)
    failures: list[str] = []
    if expect and result.outcome.ok and not outcome and (allow_divergences or not result.divergences):
        failures = await _acheck_expectations(expect, _replayed_outcome(result), result._mask)
    _report(label, run, started, failures, allow_divergences, outcome)
    _check(result, allow_divergences, path, cassette, outcome)
    if failures:
        raise _expectations_failed(label, path, failures, result)
    return run


class CassetteRunner:
    """What the reincarn8_cassette fixture gives a test: cassette_test with the cassette named
    after the test."""

    def __init__(self, path: Path, name: str) -> None:
        self.path = path
        self.name = name

    def __call__(self, fn: Callable[[], Any], **options: Any) -> CassetteRun:
        __tracebackhide__ = True  # pytest shows the test's line and the message, not the SDK's frames
        return cassette_test(fn, options.pop("cassette", self.path), name=options.pop("name", self.name), **options)

    async def arun(self, fn: Callable[[], Any], **options: Any) -> CassetteRun:
        __tracebackhide__ = True  # pytest shows the test's line and the message, not the SDK's frames
        return await acassette_test(
            fn, options.pop("cassette", self.path), name=options.pop("name", self.name), **options
        )


_LONE_SURROGATE = re.compile("[\ud800-\udfff]")
#: Characters a cassette's file name keeps as they are; any other run of characters becomes one "_".
_CASSETTE_NAME_REPLACED = re.compile(r"[^A-Za-z0-9_.\-\[\]=]+")
#: The longest a cassette's file name gets before its hash, for Windows' 260-character paths.
MAX_CASSETTE_NAME = 100


def cassette_file_name(name: str) -> str:
    """A test's name as a file name (without ".json"): letters, digits, "_", ".", "-", "[", "]" and "=" kept, so
    `test_x[celsius]` stays readable; any other run of characters replaced by "_", and the name cut to
    MAX_CASSETTE_NAME characters. When either changed it, or its `[params]` part holds a capital letter, "-" and the
    first 8 hex digits of the SHA-256 of the whole name follow, so names that differ only in replaced or cut
    characters, or in the case of their params (which Windows and macOS file names ignore), get different files."""
    safe = _CASSETTE_NAME_REPLACED.sub("_", name)[:MAX_CASSETTE_NAME]
    bracket = name.find("[")
    if safe != name or (bracket >= 0 and any("A" <= c <= "Z" for c in name[bracket:])):
        # A lone surrogate is hashed as U+FFFD, as Node's hash.update(string) writes it.
        digest = hashlib.sha256(_LONE_SURROGATE.sub("\ufffd", name).encode("utf-8")).hexdigest()[:8]
        safe = f"{safe or 'cassette'}-{digest}"
    return safe or "cassette"


def cassette_path_for(
    test_file: str | os.PathLike[str], test_name: str, class_name: str | None = None
) -> Path:
    """Where the reincarn8_cassette fixture keeps a test's cassette: `cassettes/<test file stem>/` beside the test
    file, then the test's name (with its class, `TestWeather.test_rain`, and its `[params]`), as cassette_file_name
    writes it, plus ".json". The file's stem and the class keep two tests of the same name apart."""
    test_file = Path(test_file)
    name = f"{class_name}.{test_name}" if class_name else test_name
    return test_file.parent / "cassettes" / test_file.stem / f"{cassette_file_name(name)}.json"


try:  # The pytest plugin, registered by the package's pytest11 entry point.
    import argparse

    import pytest

    _PREVIOUS = pytest.StashKey[tuple[str | None, bool]]()

    def _option_mode(value: str) -> str:
        try:
            return _checked_mode(value, "--reincarn8-record")
        except ValueError as error:
            raise argparse.ArgumentTypeError(str(error)) from None

    def pytest_addoption(parser: Any) -> None:
        group = parser.getgroup("reincarn8")
        group.addoption(
            "--reincarn8-record",
            dest="reincarn8_record",
            metavar="MODE",
            type=_option_mode,
            default=None,
            help="Record mode for cassette tests in this run: none (replay), missing or all. Overrides "
            "REINCARN8_RECORD; a test's own record= overrides it.",
        )

    def pytest_configure(config: Any) -> None:
        global _pytest_record, _in_pytest
        config.stash[_PREVIOUS] = (_pytest_record, _in_pytest)
        _pytest_record, _in_pytest = config.getoption("reincarn8_record"), True

    def pytest_unconfigure(config: Any) -> None:
        global _pytest_record, _in_pytest
        _pytest_record, _in_pytest = config.stash.get(_PREVIOUS, (None, False))

    def pytest_report_header(config: Any) -> str | None:
        """A line when this run records cassettes, naming where the mode came from; none when it replays, so a
        REINCARN8_RECORD left set in the shell shows on every run."""
        option = config.getoption("reincarn8_record")
        if option is not None:
            mode, source = option, "--reincarn8-record"
        else:
            try:
                mode, source = record_mode(), "REINCARN8_RECORD"
            except ValueError:
                return None  # each cassette test fails with the message
        return None if mode == "none" else recording_header(mode, source)

    @pytest.fixture
    def reincarn8_cassette(request: Any) -> CassetteRunner:
        """cassette_test, with the cassette at cassettes/<test file stem>/<Class.>test name.json beside the test
        file (see cassette_path_for)."""
        classes = [node.name for node in request.node.listchain() if isinstance(node, pytest.Class)]
        path = cassette_path_for(request.path, request.node.name, ".".join(classes) or None)
        return CassetteRunner(path, request.node.nodeid)

except ImportError:  # pragma: no cover - pytest is optional
    pass


__all__ = [
    "RECORD_MODES",
    "CassetteMismatch",
    "CassetteRun",
    "CassetteRunner",
    "OutcomeMatcher",
    "RunOutcome",
    "acassette_test",
    "cassette_file_name",
    "cassette_path_for",
    "cassette_test",
    "output_equals",
    "output_matches",
    "record_mode",
    "satisfies",
    "tool_called",
    "tool_not_called",
]
