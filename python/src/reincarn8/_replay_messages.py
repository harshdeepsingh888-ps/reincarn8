"""The replay's messages: its divergences, the error a call after a divergence raises, and the setup errors that
name recorded spans. The TypeScript SDK builds the same text, byte for byte (packages/sdk/src/replay/messages.ts):
both suites check these functions against fixtures/contract/replay-messages.json. Names are quoted as JSON."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

from ._json import canonical_json

_LONE_SURROGATE = re.compile("[\ud800-\udfff]")
#: How many code points of each value an input_mismatch shows.
MAX_DIFFERENCE_TEXT = 120
#: Two strings that first differ at this code point or later are shown from a little before it, not from the start.
STRING_WINDOW_AFTER = 60
#: How many equal code points such a window shows before the first difference.
STRING_WINDOW_LEAD = 20
_IDENTIFIER = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")
_ABSENT: Any = object()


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


@dataclass(frozen=True)
class Difference:
    """Where two inputs first differ: the JSON path ("" for the whole value) and each side's canonical JSON, cut
    to MAX_DIFFERENCE_TEXT code points ("(absent)" where one side has no such key or element), and how many more
    differences the same walk found. Two strings that first differ at code point STRING_WINDOW_AFTER or later are
    shown from STRING_WINDOW_LEAD code points before it: `start` is that first shown character, counted in code
    points from 1, and each side starts with "\u2026" outside its quote. None when shown from the start."""

    path: str
    recorded: str
    replayed: str
    more: int
    start: int | None = None


def difference_text(value: Any) -> str:
    """A value as an input_mismatch shows it: its canonical JSON (the text the input hash is taken of), cut to
    MAX_DIFFERENCE_TEXT code points, with "\u2026" appended when cut. Nothing is re-closed. Code points, not UTF-16
    units: an emoji is one, so a cut never splits it."""
    text = canonical_json(value)
    return text if len(text) <= MAX_DIFFERENCE_TEXT else text[:MAX_DIFFERENCE_TEXT] + "\u2026"


def _utf16_key(key: str) -> bytes:
    return key.encode("utf-16-be", "surrogatepass")


def _child_path(path: str, key: str | int) -> str:
    if isinstance(key, int):
        return f"{path}[{key}]"
    if _IDENTIFIER.fullmatch(key):
        return f"{path}.{key}" if path else key
    return f"{path}[{quoted(key)}]"


def first_difference(recorded: Any, replayed: Any) -> Difference | None:
    """The first place two JSON values differ, walking object keys in canonical order (UTF-16 code units) and
    array indices; None when they are equal. Values of two different types, or a key or element on one side only,
    are one difference each, not walked into. Values compare as canonical JSON, so 1.0 equals 1."""
    found: list[tuple[str, Any, Any]] = []
    count = 0
    stack: list[tuple[str, Any, Any]] = [("", recorded, replayed)]
    while stack:
        path, left, right = stack.pop()
        if isinstance(left, dict) and isinstance(right, dict):
            keys = sorted(set(left) | set(right), key=_utf16_key)
            stack.extend(
                (_child_path(path, key), left.get(key, _ABSENT), right.get(key, _ABSENT)) for key in reversed(keys)
            )
        elif isinstance(left, list) and isinstance(right, list):
            stack.extend(
                (
                    _child_path(path, index),
                    left[index] if index < len(left) else _ABSENT,
                    right[index] if index < len(right) else _ABSENT,
                )
                for index in reversed(range(max(len(left), len(right))))
            )
        elif left is _ABSENT or right is _ABSENT or canonical_json(left) != canonical_json(right):
            count += 1
            if not found:
                found.append((path, left, right))
    if not found:
        return None
    path, left, right = found[0]
    if isinstance(left, str) and isinstance(right, str):
        shorter = min(len(left), len(right))
        index = next((i for i in range(shorter) if left[i] != right[i]), shorter)
        if index >= STRING_WINDOW_AFTER:
            begin = index - STRING_WINDOW_LEAD
            return Difference(
                path,
                "\u2026" + difference_text(left[begin:]),
                "\u2026" + difference_text(right[begin:]),
                count - 1,
                begin + 1,
            )

    def side(value: Any) -> str:
        return "(absent)" if value is _ABSENT else difference_text(value)

    return Difference(path, side(left), side(right), count - 1)


def call_label(kind: str, name: str, nth: int) -> str:
    """A recorded call by its place among its parent's calls of that kind and name: `the 3rd tool "get_weather"`,
    or `the tool "get_weather"` for the first or only one."""
    return f"the {ordinal(nth)} {kind} {quoted(name)}" if nth >= 2 else f"the {kind} {quoted(name)}"


def input_mismatch_message(
    kind: str, name: str, span_id: str, nth: int, step: int | None, total: int, difference: Difference | None
) -> str:
    """A call whose input differs from the recorded call it was matched to (span_id). `nth`: which of its
    parent's calls of that kind and name it is. `step`: its place among the recording's llm, tool and retrieval
    calls in sequence order, `total` of them (None for an agent or function span). `difference`: where the inputs
    first differ, or None when it cannot be shown (the recorded input was cut by max_payload_bytes, or a side has
    none)."""
    label = call_label(kind, name, nth)
    where = f"step {step} of {total}, " if step is not None else ""
    text = f"{label[0].upper()}{label[1:]} call ({where}recorded span {span_id}) has another input than the recording"
    if difference is None:
        return text
    at = f"at {difference.path}" if difference.path else "at the top level"
    if difference.start is not None:
        at += f" (from character {difference.start})"
    more = f" (+{difference.more} more difference{'' if difference.more == 1 else 's'})" if difference.more else ""
    return f"{text}: {at}, recorded {difference.recorded} vs now {difference.replayed}{more}"


def blocked_tool_message(name: str, option: str) -> str:
    """A tool call a replay refused to run: it would run live with a new input, and the tool is not in the option
    that allows it (live_tools in Python, liveTools in TypeScript)."""
    return f"The tool {quoted(name)} would run live with a new input; add {quoted(name)} to {option} to allow it"


def stopped_line(count: int, first: str, last: str) -> str:
    """The line a cassette test's message puts in place of the recorded calls a run never reached because it
    stopped (raised) or ended first: `first` and `last` as call_label writes them."""
    if count == 1:
        return f"then the run stopped: the recording's 1 later call was not made ({first}); it is in .failures"
    return (
        f"then the run stopped: the recording's {count} later calls were not made (from {first} to {last}); "
        "all of them are in .failures"
    )


def not_run_message(kind: str, name: str, at: str) -> str:
    """`at` is the span of the first divergence, as describe_span writes it."""
    return f"{kind} {quoted(name)} was not run: the replay already diverged at {at}"


#: The most code points a cassette test's header shows of its cause; a longer one is cut, with "…" appended, so
#: pytest's one-line summary stays short.
MAX_CAUSE_TEXT = 160


def _cut_cause(text: str) -> str:
    return text if len(text) <= MAX_CAUSE_TEXT else text[:MAX_CAUSE_TEXT] + "\u2026"


def divergence_cause(
    kind: str, span_kind: str, name: str, nth: int | None, step: int | None, total: int | None
) -> str:
    """What a cassette test's header says in parentheses about its first listed line, a divergence or the stopped
    line (kind "stopped"). `nth` is which of its parent's recorded calls of that kind and name the call is, as
    call_label takes it; `step` and `total` are its place among the recording's calls, as input_mismatch says it."""
    label = call_label(span_kind, name, nth or 1)
    if kind == "stopped":
        text = f"the run stopped before {label} call"
    elif kind == "missing_call":
        text = f"missing_call at {label} call"
    elif kind == "input_mismatch":
        text = f"input_mismatch at {label} call" + (f", step {step} of {total}" if step is not None else "")
    elif kind == "unexpected_call":
        text = f"unexpected_call at a new {span_kind} {quoted(name)} call"
    elif kind == "name_mismatch":
        text = "name_mismatch at the root"
    else:
        text = kind
    return _cut_cause(text)


def expectations_cause(description: str, more: int) -> str:
    """What a cassette test's header says in parentheses when only its outcome checks failed: the first failed
    check's description, and how many more failed."""
    text = description if more == 0 else f"{description}, and {more} more check{'' if more == 1 else 's'}"
    return _cut_cause(text)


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
