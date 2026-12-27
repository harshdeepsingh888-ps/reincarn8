"""r8.find_break: given a failed trace and a fixed agent, replay from one candidate step after
another to find the latest step from which the run now succeeds. See docs/REPLAY.md, "Find where
it broke". The same rules as the TypeScript SDK's r8.findBreak."""

from __future__ import annotations

import asyncio
import math
import time
from collections.abc import Callable, Generator, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from ._failure_point import failure_point
from ._replay_messages import quoted
from ._replay_session import Divergence, ReplayResult, ReplaySetupError, ReplayStep
from ._served_ancestors import SERVED_KINDS as _SERVED_KINDS
from ._served_ancestors import outermost_served_ancestors

if TYPE_CHECKING:
    from .testing import OutcomeMatcher

#: Kinds a replay serves whole: what runs inside them is not replayed.
#: Kinds that are candidates by default.
_DEFAULT_KINDS = frozenset({"llm", "tool"})
DEFAULT_MAX_ATTEMPTS = 8
#: After each attempt, find_break waits at most this long for the attempt's replay trace to be sent, before the
#: next attempt adds its spans to the queue. A replay serves its recorded calls in about a millisecond each, so
#: without this, the attempts of a long run end spans faster than they are sent, and the oldest are dropped from the
#: queue: the replay traces the result links to would be incomplete.
ATTEMPT_FLUSH_TIMEOUT = 30.0

#: How a replay from a candidate went.
STATUSES = ("succeeded", "failed", "expect_failed", "blocked", "diverged", "not_reached")


@dataclass
class FindBreakStep:
    span_id: str
    name: str
    kind: str
    #: True for an agent or function span that failed after making calls of its own: it is replayed
    #: in full, every recorded call served and only the fixed code live, since replaying from it
    #: would run all its calls live.
    full_replay: bool = False


@dataclass
class FindBreakFound(FindBreakStep):
    #: The replay that succeeded from this step: a trace of its own, to make a test of.
    replay_trace_id: str = ""


@dataclass
class FindBreakSkipped(FindBreakStep):
    reason: str = ""


@dataclass
class FindBreakAttempt(FindBreakStep):
    """One replay. status: succeeded (returned and passed every check), failed (raised),
    expect_failed (a check did not hold), blocked (it called a tool that may not run live),
    diverged (a step before the candidate no longer matches the recording) or not_reached
    (the run never got to the candidate)."""

    status: str = "failed"
    replay_trace_id: str = ""
    #: What the run raised, as "Type: message"; None when it returned.
    error: str | None = None
    expect_failures: list[str] = field(default_factory=list)
    #: Tools the replay refused to run live, by span name.
    blocked_tools: list[str] = field(default_factory=list)
    #: Divergences before or at the candidate.
    divergences: list[Divergence] = field(default_factory=list)
    #: {"cached", "live", "blocked"}: spans of the replay trace by mode.
    calls: dict[str, int] = field(default_factory=dict)
    #: {"input_tokens", "output_tokens", "cost_usd"} of the steps that ran live: what this attempt
    #: spent. A field is None when no live step reported it.
    usage: dict[str, float | None] = field(default_factory=dict)
    duration_ms: float = 0.0


@dataclass
class FindBreakResult:
    source_trace_id: str
    strategy: str
    #: The latest candidate a replay succeeded from, with that replay's trace; None when none did.
    #: When bisect stops at max_attempts, the latest success found so far, which may not be the
    #: latest possible.
    found: FindBreakFound | None
    #: The candidates, in the order they started.
    candidates: list[FindBreakStep]
    #: Candidates not replayed because their tool may not run live.
    skipped: list[FindBreakSkipped]
    #: Every replay, in the order run.
    attempts: list[FindBreakAttempt]
    #: "found", "exhausted" (no candidate left to try) or "max_attempts".
    stopped_by: str


@dataclass
class _Settings:
    candidates: list[str] | None
    expect: Sequence[OutcomeMatcher]
    live_tools: Any
    strategy: str
    max_attempts: int


def read_settings(
    run: Any, candidates: Any, expect: Any, live_tools: Any, strategy: Any, max_attempts: Any
) -> _Settings:
    def invalid(message: str) -> ReplaySetupError:
        return ReplaySetupError("invalid_options", f"r8.find_break: {message}")

    if not callable(run):
        raise invalid("run must be the function that runs the agent")
    if candidates is not None and not (
        isinstance(candidates, (list, tuple)) and all(isinstance(span_id, str) for span_id in candidates)
    ):
        raise invalid("candidates, if given, must be a list of span IDs")
    if expect is not None and not (
        isinstance(expect, (list, tuple)) and all(callable(getattr(matcher, "check", None)) for matcher in expect)
    ):
        raise invalid("expect, if given, must be a list of outcome matchers from reincarn8.testing")
    if live_tools is None:
        live_tools = ()
    if live_tools != "all" and not (
        isinstance(live_tools, (list, tuple, set, frozenset)) and all(isinstance(n, str) for n in live_tools)
    ):
        raise invalid('live_tools must be "all" or a list of tool names')
    if strategy not in ("linear", "bisect"):
        raise invalid('strategy must be "linear" or "bisect"')
    if isinstance(max_attempts, bool) or not isinstance(max_attempts, int) or max_attempts < 1:
        raise invalid("max_attempts must be a whole number of at least 1")
    return _Settings(
        None if candidates is None else list(candidates),
        list(expect or ()),
        live_tools,
        strategy,
        max_attempts,
    )


def _replayable_spans(cassette: dict[str, Any]) -> list[dict[str, Any]]:
    """The spans under the recording's first root (the one a replay replays), in sequence order."""
    spans = sorted(cassette["spans"], key=lambda span: span["sequence"])
    root = next((span for span in spans if span.get("parentSpanId") is None), None)
    if root is None:
        return []
    children: dict[str, list[dict[str, Any]]] = {}
    for span in spans:
        parent = span.get("parentSpanId")
        if parent is not None:
            children.setdefault(parent, []).append(span)
    reached: list[dict[str, Any]] = []
    stack = [root]
    seen: set[str] = set()
    while stack:
        span = stack.pop()
        if span["spanId"] in seen:
            continue
        seen.add(span["spanId"])
        reached.append(span)
        stack.extend(children.get(span["spanId"], []))
    return sorted(reached, key=lambda span: span["sequence"])


def _descendants(span: dict[str, Any], spans: list[dict[str, Any]]) -> set[str]:
    """The ids of the spans under span (its children, theirs, and so on), in one pass."""
    children: dict[str, list[str]] = {}
    for item in spans:
        parent = item.get("parentSpanId")
        if parent is not None:
            children.setdefault(parent, []).append(item["spanId"])
    found: set[str] = set()
    stack = list(children.get(span["spanId"], []))
    while stack:
        span_id = stack.pop()
        if span_id not in found:
            found.add(span_id)
            stack.extend(children.get(span_id, []))
    return found


def _default_candidates(
    spans: list[dict[str, Any]], by_id: dict[str, dict[str, Any]]
) -> tuple[list[dict[str, Any]], str | None]:
    """The default candidates, and the one replayed in full (see FindBreakStep.full_replay)."""
    # Where the run failed: its failure point, which passes over failed calls the run recovered from (see
    # _failure_point).
    point = failure_point(spans)
    # Each span's outermost served ancestor, in one pass: a span inside a served call is served with it, and a
    # replay can only start from that call.
    outermost = outermost_served_ancestors((span["spanId"], span.get("parentSpanId"), span["kind"]) for span in spans)
    failure = None
    if point is not None:
        holder = outermost.get(point["spanId"])
        failure = by_id[holder] if holder is not None else point
    inside_failure = set() if failure is None else _descendants(failure, spans)
    # The steps that ran before it failed: those that started before it, and its own (an agent or
    # function span starts before the calls it makes).
    candidates = [
        span
        for span in spans
        if span["kind"] in _DEFAULT_KINDS
        and outermost.get(span["spanId"]) is None
        and (failure is None or span["sequence"] <= failure["sequence"] or span["spanId"] in inside_failure)
    ]
    if failure is None or failure["kind"] in _SERVED_KINDS:
        return candidates, None
    # A failure in the agent's own code, the latest candidate: replaying it serves every recorded
    # call and runs only the fixed code live. From the span itself when it made no calls; when it
    # did, replaying from it would run them all live, so it is replayed in full instead.
    candidates.append(failure)
    made_calls = any(span["kind"] in _SERVED_KINDS and span["spanId"] in inside_failure for span in spans)
    return candidates, failure["spanId"] if made_calls else None


def _step(span: dict[str, Any], full_replay: bool = False) -> FindBreakStep:
    return FindBreakStep(span["spanId"], span["name"], span["kind"], full_replay)


@dataclass
class Plan:
    cassette: dict[str, Any]
    settings: _Settings
    candidates: list[dict[str, Any]]
    skipped: list[FindBreakSkipped]
    #: The candidate replayed in full, if any.
    full_replay: str | None = None

    def step(self, span: dict[str, Any]) -> FindBreakStep:
        return _step(span, span["spanId"] == self.full_replay)


def plan(cassette: dict[str, Any], settings: _Settings) -> Plan:
    """The candidates to replay from, checked before any replay runs."""
    spans = _replayable_spans(cassette)
    by_id = {span["spanId"]: span for span in spans}
    full_replay = None
    if settings.candidates is None:
        chosen, full_replay = _default_candidates(spans, by_id)
    else:
        chosen = []
        seen: set[str] = set()
        for span_id in settings.candidates:
            if span_id not in by_id:
                raise ReplaySetupError(
                    "span_not_found",
                    f"r8.find_break: the recording of trace {cassette['trace']['traceId']} has no span "
                    f"{span_id!r} under its root to replay from",
                )
            if span_id not in seen:
                seen.add(span_id)
                chosen.append(by_id[span_id])
        chosen.sort(key=lambda span: span["sequence"])

    # Never run a tool live that was not allowed: a replay runs its starting step live.
    def allowed(span: dict[str, Any]) -> bool:
        return span["kind"] != "tool" or settings.live_tools == "all" or span["name"] in settings.live_tools

    skipped = [
        FindBreakSkipped(
            span["spanId"],
            span["name"],
            span["kind"],
            reason=f"the tool {quoted(span['name'])} is not in live_tools, and a replay from it would run it live",
        )
        for span in chosen
        if not allowed(span)
    ]
    return Plan(cassette, settings, [span for span in chosen if allowed(span)], skipped, full_replay)


def search(target: Plan) -> Generator[dict[str, Any], FindBreakAttempt, FindBreakResult]:
    """The search, as a generator: it yields each candidate to replay from, is sent back the
    attempt, and returns the result. The sync and async drivers run the replays."""
    candidates = target.candidates
    settings = target.settings
    attempts: list[FindBreakAttempt] = []

    def result(found: FindBreakAttempt | None, stopped_by: str) -> FindBreakResult:
        return FindBreakResult(
            source_trace_id=target.cassette["trace"]["traceId"],
            strategy=settings.strategy,
            found=None
            if found is None
            else FindBreakFound(found.span_id, found.name, found.kind, found.full_replay, found.replay_trace_id),
            candidates=[target.step(span) for span in candidates],
            skipped=target.skipped,
            attempts=attempts,
            stopped_by=stopped_by,
        )

    if settings.strategy == "linear":
        # From the latest candidate back: the first success is the latest good starting point,
        # found with the fewest live steps.
        for span in reversed(candidates):
            if len(attempts) >= settings.max_attempts:
                return result(None, "max_attempts")
            attempt = yield span
            attempts.append(attempt)
            if attempt.status == "succeeded":
                return result(attempt, "found")
        return result(None, "exhausted")

    # Bisect for the latest success, assuming successes form a prefix: every candidate up to some
    # step succeeds, every one after it does not. An attempt that is not a success counts as one.
    last_good: FindBreakAttempt | None = None
    last_good_index = -1
    first_bad_index = len(candidates)
    while first_bad_index - last_good_index > 1:
        if len(attempts) >= settings.max_attempts:
            # The best step proved so far, though a later one may also work.
            return result(last_good, "max_attempts")
        middle = math.ceil((last_good_index + first_bad_index) / 2)
        attempt = yield candidates[middle]
        attempts.append(attempt)
        if attempt.status == "succeeded":
            last_good, last_good_index = attempt, middle
        else:
            first_bad_index = middle
    return result(last_good, "found" if last_good is not None else "exhausted")


def _blocked_tools(result: ReplayResult, divergences: list[Divergence]) -> list[str]:
    diverged = {divergence.span_id for divergence in divergences if divergence.span_id is not None}
    return [
        step.name
        for step in result.steps
        if step.kind == "tool" and step.mode == "blocked" and step.span_id not in diverged
    ]


def _live_usage(captured: list[dict[str, Any]], steps: list[ReplayStep]) -> dict[str, float | None]:
    live = {step.span_id for step in steps if step.mode == "live"}
    usage: dict[str, float | None] = {"input_tokens": None, "output_tokens": None, "cost_usd": None}
    for span in captured:
        if span.get("spanId") not in live:
            continue
        for key, field_name in (("inputTokens", "input_tokens"), ("outputTokens", "output_tokens"),
                                ("costUsd", "cost_usd")):
            value = span.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                usage[field_name] = (usage[field_name] or 0) + value
    return usage


def judge(
    target: Plan, span: dict[str, Any], result: ReplayResult, captured: list[dict[str, Any]], started: float
) -> tuple[FindBreakAttempt, bool]:
    """The attempt for a replay, before its checks; the bool says whether the checks should run."""
    from .testing import _error_text

    divergences = [divergence for divergence in result.divergences if divergence.region != "after"]
    blocked = _blocked_tools(result, divergences)
    if divergences:
        status = "diverged"
    elif blocked:
        status = "blocked"
    elif result.from_span_id is not None and not result.reached_replay_point:
        status = "not_reached"
    elif not result.outcome.ok:
        status = "failed"
    else:
        status = "succeeded"
    error = result.outcome.error
    attempt = FindBreakAttempt(
        span["spanId"],
        span["name"],
        span["kind"],
        span["spanId"] == target.full_replay,
        status=status,
        replay_trace_id=result.trace_id,
        error=None if result.outcome.ok or error is None else _error_text(error, result._mask),
        blocked_tools=blocked,
        divergences=divergences,
        calls=dict(result.calls),
        usage=_live_usage(captured, result.steps),
        duration_ms=(time.monotonic() - started) * 1000,
    )
    return attempt, status == "succeeded"


def with_checks(attempt: FindBreakAttempt, failures: list[str]) -> FindBreakAttempt:
    if failures:
        attempt.status = "expect_failed"
        attempt.expect_failures = [failure.removeprefix("expect: ") for failure in failures]
    return attempt


def replay_options(target: Plan, span: dict[str, Any]) -> dict[str, Any]:
    return {
        "source_trace_id": None,
        "cassette": target.cassette,
        # The full-replay candidate has no replay point: every recorded call is served.
        "from_span_id": None if span["spanId"] == target.full_replay else span["spanId"],
        "live_tools": target.settings.live_tools,
        "on_divergence": "error",
    }


def _start(tracer: Any, cassette_fetch: Any, run: Any, options: dict[str, Any]) -> tuple[Plan, Any]:
    settings = read_settings(
        run, options["candidates"], options["expect"], options["live_tools"], options["strategy"],
        options["max_attempts"],
    )
    if tracer.in_replay():
        raise ReplaySetupError("nested_replay", "r8.find_break cannot run inside r8.replay or r8.record")
    target = plan(tracer.source_cassette(options["source_trace_id"], options["cassette"], cassette_fetch), settings)
    return target, search(target)


def _flush_attempt(tracer: Any) -> None:
    """Sends the attempt's replay trace before the next attempt starts, for at most ATTEMPT_FLUSH_TIMEOUT."""
    exporter = tracer.exporter
    if exporter is not None:
        exporter.flush(ATTEMPT_FLUSH_TIMEOUT)


def find_break(tracer: Any, cassette_fetch: Any, run: Callable[[], Any], options: dict[str, Any]) -> FindBreakResult:
    from .testing import _check_expectations, _replayed_outcome

    target, steps = _start(tracer, cassette_fetch, run, options)
    try:
        span = next(steps)
        while True:
            started, captured = time.monotonic(), []
            result = tracer.replay(run, replay_options(target, span), cassette_fetch, captured, "r8.find_break")
            _flush_attempt(tracer)
            attempt, check = judge(target, span, result, captured, started)
            if check and target.settings.expect:
                failures = _check_expectations(target.settings.expect, _replayed_outcome(result), result._mask)
                attempt = with_checks(attempt, failures)
            span = steps.send(attempt)
    except StopIteration as done:
        return done.value


async def afind_break(
    tracer: Any, cassette_fetch: Any, run: Callable[[], Any], options: dict[str, Any]
) -> FindBreakResult:
    from .testing import _acheck_expectations, _replayed_outcome

    target, steps = _start(tracer, cassette_fetch, run, options)
    try:
        span = next(steps)
        while True:
            started, captured = time.monotonic(), []
            result = await tracer.areplay(
                run, replay_options(target, span), cassette_fetch, captured, "r8.afind_break"
            )
            await asyncio.to_thread(_flush_attempt, tracer)
            attempt, check = judge(target, span, result, captured, started)
            if check and target.settings.expect:
                failures = await _acheck_expectations(
                    target.settings.expect, _replayed_outcome(result), result._mask
                )
                attempt = with_checks(attempt, failures)
            span = steps.send(attempt)
    except StopIteration as done:
        return done.value
