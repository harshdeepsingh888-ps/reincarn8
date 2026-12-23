"""The replay's messages: its divergences, the error a call after a divergence raises, and the setup errors that
name recorded spans. The TypeScript SDK builds the same text, byte for byte (packages/sdk/src/replay/messages.ts):
both suites check these functions against fixtures/replay-messages.json. Names are quoted as JSON."""

from __future__ import annotations

import json
import re

_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def quoted(name: str) -> str:
    """A name as JSON, as JavaScript's JSON.stringify writes it: non-ASCII as it is, and a lone surrogate (which
    json.dumps would leave raw) escaped."""
    text = json.dumps(name, ensure_ascii=False)
    return _LONE_SURROGATE.sub(lambda match: f"\\u{ord(match.group()):04x}", text)


def ordinal(n: int) -> str:
    """1st, 2nd, 3rd, 4th, ..., 11th to 13th, 21st."""
    suffix = "th" if 11 <= n % 100 <= 13 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def describe_span(kind: str, name: str, span_id: str) -> str:
    """A recorded span: `tool "get_weather" (<span id>)`."""
    return f"{kind} {quoted(name)} ({span_id})"


def unexpected_trace_message(name: str) -> str:
    return f"A second trace, {quoted(name)}, started inside the replayed function; it is recorded as a normal trace"


def root_name_mismatch_message(replay_name: str, recorded_name: str) -> str:
    return f"The replay's root is {quoted(replay_name)}, the recording's is {quoted(recorded_name)}"


def unexpected_call_message(kind: str, name: str, parent: str) -> str:
    """`parent` is the recorded span the call ran under, as describe_span writes it."""
    return f"{kind} {quoted(name)} has no recorded counterpart under {parent}"


def input_mismatch_message(kind: str, name: str, source: str) -> str:
    """`source` is the recorded span it was matched to, as describe_span writes it."""
    return f"{kind} {quoted(name)} has another input than the recorded {source}"


def not_run_message(kind: str, name: str, at: str) -> str:
    """`at` is the span of the first divergence, as describe_span writes it."""
    return f"{kind} {quoted(name)} was not run: the replay already diverged at {at}"


def missing_call_message(kind: str, name: str, span_id: str, nth: int, retry: bool) -> str:
    """A recorded call the replay has no counterpart for. `nth` is which of its parent's calls of that kind and
    name it is (1 for the first or only one). When there were several, it says which: "was not called" would read
    as a contradiction after that call ran live, when what is missing is, say, the retry the recording needed.
    `retry`: the call before it failed."""
    if nth < 2:
        return f"The recorded {kind} {quoted(name)} ({span_id}) has no counterpart in the replay"
    which = f"The recording's {ordinal(nth)} {kind} {quoted(name)} call"
    return f"{which} ({'its retry, ' if retry else ''}{span_id}) has no counterpart in the replay"


def point_not_reached_message(kind: str, name: str, span_id: str) -> str:
    return f"The replay never reached {kind} {quoted(name)} ({span_id})"


def no_span_to_replay_from_message(trace_id: str, span_id: str) -> str:
    return f"The recording of trace {trace_id} has no span {quoted(span_id)} to replay from"


def unservable_line(kind: str, name: str, span_id: str, reason: str) -> str:
    """One recorded call a replay cannot serve, in the not_replayable setup error."""
    return f"{describe_span(kind, name, span_id)}: {reason}"
