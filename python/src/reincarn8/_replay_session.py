"""One replay: the recorded trace, indexed for matching, and what happened.

A port of packages/sdk/src/replay/session.ts. Pure: no I/O. The tracer asks
it about each span as the span starts. With no replay point (a full replay)
every recorded span, the root included, is "before" the point: each llm, tool
and retrieval call is served, a root one too, and nothing runs live but agent
and function code.
"""

from __future__ import annotations

import builtins
import copy
import logging
from dataclasses import asdict, dataclass, field
from typing import Any

from ._attributes import (
    GENAI_CHUNKS_ATTRIBUTE,
    GENAI_RESPONSE_ATTRIBUTE,
    OUTPUT_SOURCE_ATTRIBUTE,
    REPLAY_BLOCKED_REASON_ATTRIBUTE,
    REPLAY_DIVERGENCE_ATTRIBUTE,
    REPLAY_FROM_SPAN_ATTRIBUTE,
    REPLAY_MODE_ATTRIBUTE,
    REPLAY_SOURCE_SPAN_ATTRIBUTE,
    REPLAY_SOURCE_TRACE_ATTRIBUTE,
    STREAM_INCOMPLETE_ATTRIBUTE,
    TRUNCATED_FIELDS_ATTRIBUTE,
)
from ._json import canonical_sha256
from ._mask import Mask
from ._replay_messages import (
    Difference,
    blocked_tool_message,
    describe_span,
    first_difference,
    input_mismatch_message,
    missing_call_message,
    no_own_span_message,
    no_span_to_replay_from_message,
    not_run_message,
    other_client_message,
    point_not_reached_message,
    quoted,
    root_name_mismatch_message,
    unexpected_call_message,
    unexpected_trace_message,
    unservable_line,
)
from ._serialize import TRUNCATED_KEY, TRUNCATED_SHA256_KEY, UNDEFINED, http_status, legacy_binary_value, to_json_value

CACHED_KINDS = frozenset({"llm", "tool", "retrieval"})
#: A call that returned a generator (Python) or an iterable with no values in its JSON (TypeScript), by
#: reincarn8.output.source: its values were not recorded, so a replay cannot give its caller what it read. The
#: TypeScript SDK's wording, word for word.
_ITERATOR_REASONS = {
    "iterator": "it returned an iterator, whose values were not recorded",
    "async_iterable": "it returned an async iterable, whose values were not recorded",
}
_CUT_SHORT_REASON = (
    "its streamed result was cut short (the run stopped reading it), so what the caller got was not recorded"
)
#: What a Gemini call's caller received beside its output (llm/_genai.py): a cut one cannot be served.
_RECEIVED_ATTRIBUTES = (GENAI_RESPONSE_ATTRIBUTE, GENAI_CHUNKS_ATTRIBUTE)
MAX_LISTED_SPANS = 20
ABSENT = "absent"


# -- public types --------------------------------------------------------------


@dataclass
class Divergence:
    """Where the replay did not follow the recording."""

    #: input_mismatch, unexpected_call, name_mismatch, unexpected_trace, missing_call, replay_point_not_reached or
    #: other_client.
    kind: str
    #: The span's name: the call that diverged, or the recorded one that is missing.
    name: str
    span_kind: str
    #: "before", "point" or "after" the replay point.
    region: str
    message: str
    span_id: str | None = None
    source_span_id: str | None = None
    #: For an input_mismatch whose inputs can both be shown: the JSON path where they first differ ("" for the
    #: whole value; an r8.wrap call's input is its list of arguments, so the path starts at the argument's index),
    #: and the recorded and the replay's value there, as canonical JSON cut to 120 code points ("(absent)" for a
    #: key or element only the other side has). None otherwise.
    path: str | None = None
    recorded: str | None = None
    replayed: str | None = None


@dataclass
class ReplayStep:
    span_id: str
    parent_span_id: str | None
    source_span_id: str | None
    name: str
    kind: str
    #: "cached" (served, its function not called), "live" or "blocked".
    mode: str
    status: str | None = None
    duration_ms: float | None = None


@dataclass
class Outcome:
    """What a function returned (ok) or raised."""

    ok: bool
    value: Any = None
    error: BaseException | None = None

    def unwrap(self) -> Any:
        if not self.ok and self.error is not None:
            raise self.error
        return self.value


@dataclass
class ReplayResult:
    #: The replay trace: the first root span the function started; all zeros if none.
    trace_id: str
    source_trace_id: str
    #: None for a full replay.
    from_span_id: str | None
    outcome: Outcome
    #: Whether the replay point ran; None for a full replay, which has none (null in to_json, as in TypeScript).
    reached_replay_point: bool | None
    #: False when some call was matched by kind and name alone, its input not compared.
    inputs_verified: bool
    divergences: list[Divergence]
    calls: dict[str, int]
    steps: list[ReplayStep]
    #: The client's mask, for what a test report says of the outcome.
    _mask: Mask | None = field(default=None, repr=False, compare=False)

    def __repr__(self) -> str:
        """A summary: printing every divergence and step of a long run would fill the terminal. to_json() and the
        fields have everything."""
        parts = [f"ok={self.outcome.ok}"]
        if not self.outcome.ok:
            parts.append(f"error={type(self.outcome.error).__name__}")
        divergences = f"divergences={len(self.divergences)}"
        if self.divergences:
            first = self.divergences[0]
            where = f", recorded span {first.source_span_id}" if first.source_span_id else ""
            divergences += f" (first: {first.kind} at {first.span_kind} {quoted(first.name)}{where})"
        parts += [divergences, f"calls={self.calls!r}", f"trace_id={self.trace_id!r}"]
        return f"ReplayResult({', '.join(parts)})"

    def to_json(self) -> dict[str, Any]:
        """The result as plain JSON (for a report file)."""
        outcome: dict[str, Any] = {"ok": self.outcome.ok}
        if self.outcome.ok:
            outcome["value"] = to_json_value(self.outcome.value, mask=self._mask)
            if outcome["value"] is UNDEFINED:
                del outcome["value"]
        else:
            error = self.outcome.error
            message = str(error) if self._mask is None else self._mask(str(error), ("message",))
            outcome["error"] = {"type": type(error).__name__, "message": message}
        return {
            "traceId": self.trace_id,
            "sourceTraceId": self.source_trace_id,
            "fromSpanId": self.from_span_id,
            "outcome": outcome,
            "reachedReplayPoint": self.reached_replay_point,
            "inputsVerified": self.inputs_verified,
            "divergences": [_divergence_json(d) for d in self.divergences],
            "calls": dict(self.calls),
            "steps": [_camel(asdict(s)) for s in self.steps],
        }


def _divergence_json(divergence: Divergence) -> dict[str, Any]:
    """A divergence as JSON: path, recorded and replayed only where they are set (an input_mismatch)."""
    record = _camel(asdict(divergence))
    for key in ("path", "recorded", "replayed"):
        if record[key] is None:
            del record[key]
    return record


def _camel(record: dict[str, Any]) -> dict[str, Any]:
    out = {}
    for key, value in record.items():
        head, *rest = key.split("_")
        out[head + "".join(part.title() for part in rest)] = value
    return out


@dataclass
class RecordResult:
    """What r8.record returns: the run as a cassette (None if it started no trace)."""

    cassette: dict[str, Any] | None
    #: The recorded trace; all zeros if the function started none.
    trace_id: str
    outcome: Outcome
    #: The client's mask, for what a test report says of the outcome.
    _mask: Mask | None = field(default=None, repr=False, compare=False)

    def __repr__(self) -> str:
        """A summary: the cassette holds every recorded input and output."""
        spans = "None" if self.cassette is None else str(len(self.cassette.get("spans", [])))
        return f"RecordResult(ok={self.outcome.ok}, trace_id={self.trace_id!r}, spans={spans})"


class ReplaySetupError(Exception):
    """r8.replay could not start: raised before the replayed function runs. `code` says why:
    no_server, cassette_not_found, unauthorized, invalid_cassette, invalid_options,
    span_not_found, not_replayable or nested_replay."""

    def __init__(self, code: str, message: str, span_ids: list[str] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.span_ids = list(span_ids or [])


class ReplayDivergenceError(Exception):
    """Raised at a call that differs from the recording (on_divergence="error", the default); and then at every
    later model, tool or retrieval call of that replay, which does not run: divergence is always the first one,
    and the message says the call was not run."""

    def __init__(self, divergence: Divergence, message: str | None = None) -> None:
        super().__init__(divergence.message if message is None else message)
        self.divergence = divergence


class ReplayBlockedError(Exception):
    """Raised at a tool call that would run live with a new input, when the tool is not in
    live_tools: running it could repeat a side effect the recording already made."""

    def __init__(self, tool_name: str) -> None:
        super().__init__(blocked_tool_message(tool_name, "live_tools"))
        self.tool_name = tool_name


class RecordedCallError(Exception):
    """A call that failed in the recording, raised again by a replay. Its class is named after
    the recorded error type; catch it by that name, or as RecordedCallError. When that type is a built-in
    exception (ValueError, KeyError, ConnectionError), it is also an instance of the built-in. A served openai or
    anthropic llm call raises an instance of the SDK's own error class as well (see _served_errors)."""

    reincarn8_replayed = True

    def __init__(
        self,
        message: str,
        recorded_type: str = "Error",
        recorded_stack: str | None = None,
        status: int | None = None,
    ) -> None:
        super().__init__(message)
        self.recorded_type = recorded_type
        self.recorded_stack = recorded_stack
        #: The recorded HTTP status, under both names openai, anthropic and httpx use, so a retry policy
        #: decides as it did live; None when none was recorded.
        self.status_code = status
        self.status = status

    def __str__(self) -> str:
        # The recorded message as is: a KeyError's own __str__ would quote it a second time.
        return str(self.args[0]) if self.args else ""


def is_replayed_error(error: object) -> bool:
    """Whether error is one a replay raised again because the recorded call failed: a RecordedCallError, or the
    provider SDK's own error class rebuilt for a served openai or anthropic llm call. False for the replay's own
    errors (ReplayDivergenceError, ReplayBlockedError, ReplaySetupError), for any other exception, and for anything
    that is not an exception. The counterpart of the TypeScript SDK's isReplayedError. Reads the
    reincarn8_replayed marker without trusting the object: one whose attribute lookup raises gives False."""
    if not isinstance(error, BaseException):
        return False
    try:
        return getattr(error, "reincarn8_replayed", False) is True
    except Exception:
        return False


def _builtin_exception(name: str) -> type[Exception] | None:
    """The built-in exception class the recorded type names (ValueError, KeyError, ConnectionError), if any."""
    found = getattr(builtins, name, None)
    return found if isinstance(found, type) and issubclass(found, Exception) and found is not Exception else None


def replayed_error(recorded: dict[str, Any] | None) -> RecordedCallError:
    recorded = recorded or {}
    name = recorded.get("type") if isinstance(recorded.get("type"), str) else "Error"
    message = recorded.get("message") if isinstance(recorded.get("message"), str) else "The recorded call failed"
    stack, status = recorded.get("stack"), http_status(recorded.get("status"))
    builtin = _builtin_exception(name)
    if builtin is not None:
        # Also an instance of the built-in, so `except ValueError` catches it as it caught the live error. A
        # built-in whose constructor needs more (UnicodeDecodeError's five arguments) gets the plain class.
        try:
            return type(name, (RecordedCallError, builtin), {})(message, name, stack, status)
        except TypeError:
            pass
    return type(name, (RecordedCallError,), {})(message, name, stack, status)


# -- the session ---------------------------------------------------------------


def _sibling_positions(nodes: list[SourceNode]) -> dict[int, tuple[int, list[SourceNode]]]:
    """For each node (by id), its index among its parent's calls of the same kind and name, in the order they
    started, and that list. One pass: each parent's groups already hold its children in sequence order (the spans
    are sorted before the tree is built). Nodes without a parent are grouped the same way among themselves."""
    positions: dict[int, tuple[int, list[SourceNode]]] = {}
    roots: dict[tuple[str, str], list[SourceNode]] = {}
    for node in nodes:  # in sequence order
        if node.parent is None:
            roots.setdefault((node.span["kind"], node.span["name"]), []).append(node)
        for group in node.groups.values():
            siblings = group[0]
            for index, child in enumerate(siblings):
                positions[id(child)] = (index, siblings)
    for siblings in roots.values():
        for index, root in enumerate(siblings):
            positions[id(root)] = (index, siblings)
    return positions


def _missing_call(node: SourceNode, positions: dict[int, tuple[int, list[SourceNode]]]) -> str:
    """A recorded call the replay has no counterpart for: which of its parent's calls of that kind and name it is,
    and whether the one before it failed (then it is that call's retry)."""
    span = node.span
    index, siblings = positions.get(id(node), (0, [node]))
    retry = index >= 1 and siblings[index - 1].span.get("status") == "error"
    return missing_call_message(span["kind"], span["name"], span["spanId"], index + 1, retry)


class SourceNode:
    __slots__ = ("by_hash", "children", "consumed", "groups", "hash", "parent", "ran", "span")

    def __init__(self, span: dict[str, Any], parent: SourceNode | None) -> None:
        self.span = span
        self.parent = parent
        self.children: list[SourceNode] = []
        #: Children by (kind, name): [nodes, next index, by-hash index].
        self.groups: dict[tuple[str, str], list[Any]] = {}
        self.consumed = False
        self.ran = False
        self.hash: Any = UNDEFINED
        self.by_hash: Any = None


@dataclass
class SpanReplay:
    session: ReplaySession
    source: SourceNode | None
    #: "run", "serve" or "throw".
    action: str
    mode: str
    error: BaseException | None
    step: ReplayStep = field(repr=False)


def _first_unconsumed(bucket: list[Any]) -> SourceNode | None:
    nodes, _ = bucket[0], bucket[1]
    while bucket[1] < len(nodes):
        node = nodes[bucket[1]]
        if not node.consumed:
            return node
        bucket[1] += 1
    return None


def _is_marker(value: Any) -> bool:
    return isinstance(value, dict) and value.get(TRUNCATED_KEY) is True


def payload_hashes(payload: Any) -> tuple[str | None, str | None]:
    """The hashes of a live call's input, from exactly what its span records.

    Canonical SHA-256 of the serialized value; for a value over the size limit, the marker's sha256 of the
    whole value, as _source_hash reads a recorded one ((None, None), not verifiable, for a marker without
    one). The second, for a value that was not cut and holds binary data: its hash as a recording from before
    binary hashes holds it, so an old recording still matches, its binaries compared by length only.
    """
    if payload is None:
        return ABSENT, None
    if payload.truncated:
        sha256 = payload.value.get(TRUNCATED_SHA256_KEY) if _is_marker(payload.value) else None
        return (sha256, None) if isinstance(sha256, str) else (None, None)
    legacy = legacy_binary_value(payload.value)
    return canonical_sha256(payload.value), None if legacy is UNDEFINED else canonical_sha256(legacy)


class ReplaySession:
    def __init__(
        self,
        cassette: dict[str, Any],
        from_span_id: str | None,
        live_tools: Any,
        on_divergence: str,
        capture_content: bool,
    ) -> None:
        self.cassette = cassette
        #: When set (find_break), the replay trace's spans are collected here as they end.
        self.capture: list[dict[str, Any]] | None = None
        self.live_tools = live_tools
        self.on_divergence = on_divergence
        self.inputs_verified = capture_content
        self.capture_content = capture_content
        spans = sorted(cassette["spans"], key=lambda span: span["sequence"])
        self.content_captured = any("input" in span or "output" in span for span in spans)
        by_id = {span["spanId"]: span for span in spans}
        children_of: dict[str | None, list[dict[str, Any]]] = {}
        for span in spans:
            parent_id = span.get("parentSpanId")
            key = parent_id if parent_id is not None and parent_id in by_id else None
            if parent_id is not None and key is None:
                continue  # An orphan: its parent never arrived.
            children_of.setdefault(key, []).append(span)
        roots = children_of.get(None, [])
        if not roots:
            raise ReplaySetupError("invalid_cassette", "Invalid cassette: no root span")
        self.nodes: list[SourceNode] = []
        node_by_id: dict[str, SourceNode] = {}

        def build(span: dict[str, Any], parent: SourceNode | None) -> SourceNode:
            node = SourceNode(span, parent)
            node_by_id[span["spanId"]] = node
            self.nodes.append(node)
            stack = [(node, children_of.get(span["spanId"], []))]
            while stack:
                current, children = stack.pop()
                for child in children:
                    if child["spanId"] in node_by_id:
                        continue
                    child_node = SourceNode(child, current)
                    node_by_id[child["spanId"]] = child_node
                    self.nodes.append(child_node)
                    current.children.append(child_node)
                    group = current.groups.setdefault((child["kind"], child["name"]), [[], 0, None])
                    group[0].append(child_node)
                    stack.append((child_node, children_of.get(child["spanId"], [])))
            return node

        self.root = build(roots[0], None)
        self.nodes.sort(key=lambda node: node.span["sequence"])
        self.point: SourceNode | None = None
        self.point_ancestors: set[int] = set()
        if from_span_id is not None:
            if from_span_id not in by_id:
                raise ReplaySetupError(
                    "span_not_found",
                    no_span_to_replay_from_message(cassette["trace"]["traceId"], from_span_id),
                )
            point = node_by_id.get(from_span_id)
            if point is None:
                raise ReplaySetupError(
                    "not_replayable",
                    f"Span {from_span_id} is not under the trace's root span (its parent never arrived), "
                    "so replay cannot reach it",
                    [from_span_id],
                )
            self.point = point
            ancestor = point.parent
            while ancestor is not None:
                self.point_ancestors.add(id(ancestor))
                ancestor = ancestor.parent
        self.root_claimed = False
        self.replay_trace_id: str | None = None
        self.point_started = False
        self.finished = False
        #: Root spans another Reincarn8 client opened while this replay ran (see Tracer.start_span): the first
        #: one's kind and name, and how many.
        self.other_client_span: tuple[str, str] | None = None
        self.other_client_spans = 0
        #: The divergence that raised, once one has: every later model, tool or retrieval call of the replay then
        #: raises too (see attach).
        self.diverged: Divergence | None = None
        self.divergences: list[Divergence] = []
        self.steps: list[ReplayStep] = []
        #: id(node) -> its place among the recording's llm, tool and retrieval calls; built at the first mismatch.
        self._call_steps: dict[int, int] | None = None
        self._positions: dict[int, tuple[int, list[SourceNode]]] | None = None
        self._check_needed_recordings()

    # -- regions and recordings --

    def _region(self, node: SourceNode) -> str:
        """Where a recorded span is relative to the replay point. In a full replay (no point) every span is before
        it, the root included, as in the TypeScript SDK: a root llm, tool or retrieval call is served like any other,
        and an agent or function root runs because its kind does."""
        if self.point is None:
            return "before"
        if node is self.point:
            return "point"
        if id(node) in self.point_ancestors:
            return "ancestor"
        return "before" if node.span["sequence"] < self.point.span["sequence"] else "after"

    def _has_served_ancestor(self, node: SourceNode) -> bool:
        ancestor = node.parent
        while ancestor is not None:
            if self._region(ancestor) == "before" and ancestor.span["kind"] in CACHED_KINDS:
                return True
            ancestor = ancestor.parent
        return False

    def _unservable_reason(self, node: SourceNode) -> str | None:
        span = node.span
        attributes = span.get("attributes") or {}
        source = attributes.get(OUTPUT_SOURCE_ATTRIBUTE)
        if source == "set_output":
            return "its output was set with span.set_output(), so what the caller received was not recorded"
        if source in _ITERATOR_REASONS:
            return _ITERATOR_REASONS[source]
        if span["kind"] == "tool" and attributes.get(STREAM_INCOMPLETE_ATTRIBUTE) is True:
            # A tool whose result the run stopped reading; a model's stream left early is served as recorded.
            return _CUT_SHORT_REASON
        cuts = attributes.get(TRUNCATED_FIELDS_ATTRIBUTE)
        if isinstance(cuts, list) and any(key in cuts for key in _RECEIVED_ATTRIBUTES):
            # What a Gemini call's caller received beside its output, a call that then failed included.
            return "its output was cut by max_payload_bytes"
        if span["status"] == "error":
            return None
        if "output" in span:
            truncated = attributes.get(TRUNCATED_FIELDS_ATTRIBUTE)
            if _is_marker(span["output"]) or (isinstance(truncated, list) and "output" in truncated):
                return "its output was cut by max_payload_bytes"
            return None
        return None if self.content_captured else "it was recorded with capture_content=False"

    def _check_needed_recordings(self) -> None:
        unusable = []
        for node in self.nodes:
            if self._region(node) != "before" or node.span["kind"] not in CACHED_KINDS:
                continue
            if self._has_served_ancestor(node):
                continue
            reason = self._unservable_reason(node)
            if reason is not None:
                unusable.append((node, reason))
        if unusable:
            listed = "; ".join(
                unservable_line(node.span["kind"], node.span["name"], node.span["spanId"], reason)
                for node, reason in unusable[:MAX_LISTED_SPANS]
            )
            more = f"; and {len(unusable) - MAX_LISTED_SPANS} more" if len(unusable) > MAX_LISTED_SPANS else ""
            noun = "call" if len(unusable) == 1 else "calls"
            raise ReplaySetupError(
                "not_replayable",
                f"{len(unusable)} recorded {noun} before the replay point cannot be served: {listed}{more}",
                [node.span["spanId"] for node, _ in unusable[:MAX_LISTED_SPANS]],
            )

    # -- matching --

    def _source_hash(self, node: SourceNode) -> str | None:
        if node.hash is not UNDEFINED:
            return node.hash
        span = node.span
        if "input" not in span:
            value = ABSENT if self.content_captured else None
        elif _is_marker(span["input"]):
            sha = span["input"].get(TRUNCATED_SHA256_KEY)
            value = sha if isinstance(sha, str) else None
        else:
            value = canonical_sha256(span["input"])
        node.hash = value
        return value

    def _by_hash(self, group: list[Any]) -> dict[str, list[Any]]:
        if group[2] is None:
            index: dict[str, list[Any]] = {}
            for node in group[0]:
                value = self._source_hash(node)
                if value is not None:
                    index.setdefault(value, [[], 0])[0].append(node)
            group[2] = index
        return group[2]

    def _match(
        self, parent: SourceNode, kind: str, name: str, live_hash: str | None, legacy_hash: str | None = None
    ) -> tuple[SourceNode, str] | None:
        group = parent.groups.get((kind, name))
        if group is None:
            return None
        for hash_ in (live_hash, legacy_hash):
            if hash_ is not None:
                bucket = self._by_hash(group).get(hash_)
                equal = _first_unconsumed(bucket) if bucket is not None else None
                if equal is not None:
                    return equal, "equal"
        node = _first_unconsumed(group)
        if node is None:
            return None
        if live_hash is None or self._source_hash(node) is None:
            return node, "unverified"
        return node, "mismatch"

    def served_outcome(self, node: SourceNode) -> tuple[bool, Any]:
        """(True, value) or (False, error) for a served call."""
        span = node.span
        if span["status"] == "error":
            return False, replayed_error(span.get("error"))
        return True, copy.deepcopy(span["output"]) if "output" in span else None

    def claim_root(self, name: str, trace_id: str) -> bool:
        if not self.root_claimed:
            self.root_claimed = True
            self.replay_trace_id = trace_id
            return True
        self._add_divergence(Divergence(
            kind="unexpected_trace", name=name, span_kind="agent",
            region="after" if self.point_started else "before",
            message=unexpected_trace_message(name),
        ))
        return False

    def note_other_client(self, kind: str, name: str) -> None:
        """A root span opened by another Reincarn8 client while this replay runs. Warned about once, at the first:
        an agent traced with its own client makes its calls live, unseen by this replay. Two clients can be meant,
        so it becomes a divergence only if the replay diverges too (see finish)."""
        if self.finished:
            return
        self.other_client_spans += 1
        if self.other_client_span is None:
            self.other_client_span = (kind, name)
            logging.getLogger("reincarn8").warning(
                "The %s span %s was opened by a different Reincarn8 client than the one replaying: it runs live, and"
                " this replay serves none of its calls",
                kind, quoted(name),
            )

    def _other_client(self) -> Divergence | None:
        """Why a diverged replay served nothing, when its calls went to another client, or seem to have."""
        if not any(d.kind in ("missing_call", "replay_point_not_reached") for d in self.divergences):
            return None
        if self.other_client_span is not None:
            kind, name = self.other_client_span
            message = other_client_message(kind, name, self.other_client_spans - 1)
            return Divergence(kind="other_client", name=name, span_kind=kind, region="before", message=message)
        if not self.root_claimed and self.nodes:
            root = self.root.span
            return Divergence(
                kind="other_client", name=root["name"], span_kind=root["kind"], region="before",
                source_span_id=root["spanId"], message=no_own_span_message(),
            )
        return None

    def _add_divergence(self, divergence: Divergence) -> None:
        if not self.finished:
            self.divergences.append(divergence)

    # -- deciding --

    def attach(self, span: Any, parent: Any, request: Any) -> SpanReplay:
        """Decides what a span of the replay does and records the replay attributes on it."""
        from ._tracer import span_name_text

        name = span_name_text(request.name)
        kind = request.kind
        if self.diverged is not None and parent is not None:
            return self._after_divergence(self.diverged, span, parent, name, kind)
        parent_replay = parent.replay if parent is not None else None
        live_hash, legacy_hash = payload_hashes(span.input_payload) if self.capture_content else (None, None)
        source: SourceNode | None = None
        divergence: tuple[str, str] | None = None
        difference: Difference | None = None
        comparison: str | None = None

        def describe(node: SourceNode) -> str:
            return describe_span(node.span["kind"], node.span["name"], node.span["spanId"])

        if parent is None:
            source = self.root
            if name != self.root.span["name"]:
                divergence = ("name_mismatch", root_name_mismatch_message(name, self.root.span["name"]))
            elif live_hash is None:
                comparison = "unverified"
            else:
                recorded = self._source_hash(self.root)
                comparison = (
                    "unverified" if recorded is None
                    else "equal" if recorded in (live_hash, legacy_hash)
                    else "mismatch"
                )
        elif parent_replay is not None and parent_replay.source is not None and parent_replay.action == "run":
            found = self._match(parent_replay.source, kind, name, live_hash, legacy_hash)
            if found is not None:
                source, comparison = found
            elif not self.point_started:
                divergence = ("unexpected_call", unexpected_call_message(kind, name, describe(parent_replay.source)))
        if comparison == "unverified":
            self.inputs_verified = False
        elif comparison == "mismatch" and source is not None:
            difference = self._input_difference(source, span.input_payload)
            divergence = ("input_mismatch", self._input_mismatch(source, kind, name, difference))
        verified_equal = comparison == "equal"
        if source is not None:
            source.consumed = True
        # When it happened, not where the matched span was recorded (as the TypeScript SDK does).
        divergence_region = (
            "point" if source is not None and source is self.point else "after" if self.point_started else "before"
        )
        region = self._region(source) if source is not None else None
        if region == "point":
            self.point_started = True
        action, mode, blocked_tool = self._decide(request, kind, name, source, region, divergence is not None,
                                                  verified_equal)
        if source is not None:
            source.ran = action == "run"
        step = ReplayStep(
            span_id=span.span_id,
            parent_span_id=parent.span_id if parent is not None else None,
            source_span_id=source.span["spanId"] if source is not None else None,
            name=name,
            kind=kind,
            mode=mode,
        )
        if not self.finished:
            self.steps.append(step)
        error: BaseException | None = None
        if divergence is not None:
            recorded_divergence = Divergence(
                kind=divergence[0], name=name, span_kind=kind, region=divergence_region,
                message=divergence[1], span_id=span.span_id,
                source_span_id=source.span["spanId"] if source is not None else None,
            )
            if divergence[0] == "input_mismatch" and difference is not None:
                recorded_divergence.path = difference.path
                recorded_divergence.recorded = difference.recorded
                recorded_divergence.replayed = difference.replayed
            self._add_divergence(recorded_divergence)
            span.set_sdk_attribute(REPLAY_DIVERGENCE_ATTRIBUTE, divergence[0])
            if action == "throw" and blocked_tool is None:
                error = ReplayDivergenceError(recorded_divergence)
                if self.diverged is None:
                    self.diverged = recorded_divergence
        if blocked_tool is not None:
            error = ReplayBlockedError(blocked_tool)
        span.set_sdk_attribute(REPLAY_MODE_ATTRIBUTE, mode)
        if source is not None:
            span.set_sdk_attribute(REPLAY_SOURCE_SPAN_ATTRIBUTE, source.span["spanId"])
        if parent is None:
            span.set_sdk_attribute(REPLAY_SOURCE_TRACE_ATTRIBUTE, self.cassette["trace"]["traceId"])
            if self.point is not None:
                span.set_sdk_attribute(REPLAY_FROM_SPAN_ATTRIBUTE, self.point.span["spanId"])
        return SpanReplay(self, source, action, mode, error, step)

    def _input_difference(self, source: SourceNode, payload: Any) -> Difference | None:
        """Where the recorded input and the live one first differ; None when a side cannot be shown: no recorded
        input, one cut by max_payload_bytes, or a live input that was cut."""
        recorded = source.span.get("input", UNDEFINED)
        if recorded is UNDEFINED or _is_marker(recorded) or payload is None or payload.truncated:
            return None
        return first_difference(recorded, payload.value)

    def _input_mismatch(self, source: SourceNode, kind: str, name: str, difference: Difference | None) -> str:
        # Built once: with on_divergence="live" every later call can mismatch too.
        if self._positions is None:
            self._positions = _sibling_positions(self.nodes)
        nth = self._positions.get(id(source), (0, [source]))[0] + 1
        if self._call_steps is None:
            calls = [node for node in self.nodes if node.span["kind"] in CACHED_KINDS]  # in sequence order
            self._call_steps = {id(node): index + 1 for index, node in enumerate(calls)}
        step = self._call_steps.get(id(source))
        return input_mismatch_message(
            kind, name, source.span["spanId"], nth, step, len(self._call_steps), difference
        )

    def _after_divergence(self, first: Divergence, span: Any, parent: Any, name: str, kind: str) -> SpanReplay:
        """A span that starts after the replay raised a divergence. It is matched to no recording, adds no
        divergence, and is never served:
        - a model, tool or retrieval call does not run: it raises the first divergence again, with a message that
          says this call was not run. A retry of the call that diverged (a framework's, such as CrewAI's task
          retry, or the user's) would otherwise be matched to the next recorded call, could start the replay point
          and run live from there, and the replay would end as if nothing had happened;
        - an agent or function span runs (the user's own code): its calls stop here.
        Not after a ReplayBlockedError, which a framework hands back to the model on purpose; a ReplaySetupError
        is raised before the replayed function runs."""
        stop = kind in CACHED_KINDS
        mode = "blocked" if stop else "live"
        step = ReplayStep(
            span_id=span.span_id, parent_span_id=parent.span_id, source_span_id=None, name=name, kind=kind, mode=mode,
        )
        if not self.finished:
            self.steps.append(step)
        span.set_sdk_attribute(REPLAY_MODE_ATTRIBUTE, mode)
        if not stop:
            return SpanReplay(self, None, "run", mode, None, step)
        span.set_sdk_attribute(REPLAY_BLOCKED_REASON_ATTRIBUTE, "after_divergence")
        at = describe_span(first.span_kind, first.name, first.source_span_id or first.span_id or "")
        error = ReplayDivergenceError(first, not_run_message(kind, name, at))
        return SpanReplay(self, None, "throw", mode, error, step)

    def _decide(
        self, request: Any, kind: str, name: str, source: SourceNode | None, region: str | None, diverged: bool,
        verified_equal: bool,
    ) -> tuple[str, str, str | None]:
        if region == "point":
            return "run", "live", None
        if diverged and self.on_divergence == "error" and not self.point_started:
            return "throw", "blocked", None
        if region == "ancestor":
            return "run", "live", None
        choice = request.replay
        if not diverged and region == "before":
            cache = choice == "cache" or (choice != "rerun" and kind in CACHED_KINDS)
            if not cache:
                return "run", "live", None
            if source is not None and request.can_serve and self._unservable_reason(source) is None:
                return "serve", "cached", None
        if kind != "tool" or choice == "rerun":
            return "run", "live", None
        if self.live_tools == "all" or name in self.live_tools:
            return "run", "live", None
        if source is not None and verified_equal and request.can_serve and self._unservable_reason(source) is None:
            return "serve", "cached", None
        return "throw", "blocked", name

    def on_span_end(self, replay: SpanReplay, status: str, duration_ms: float) -> None:
        replay.step.status = status
        replay.step.duration_ms = duration_ms

    def finish(self, outcome: Outcome, zero_trace_id: str, mask: Mask | None = None) -> ReplayResult:
        if not self.finished:
            positions = self._positions
            for node in self.nodes:
                if node.consumed or node is self.point:
                    continue
                parent = node.parent
                expected = (not self.root_claimed) if parent is None else (parent.consumed and parent.ran)
                if expected:
                    if positions is None:
                        positions = _sibling_positions(self.nodes)
                    self.divergences.append(Divergence(
                        kind="missing_call", name=node.span["name"], span_kind=node.span["kind"],
                        # Never made, so placed where it was recorded.
                        region="after" if self._region(node) == "after" else "before",
                        source_span_id=node.span["spanId"],
                        message=_missing_call(node, positions),
                    ))
            if self.point is not None and not self.point_started:
                point = self.point.span
                self.divergences.append(Divergence(
                    kind="replay_point_not_reached", name=point["name"], span_kind=point["kind"], region="point",
                    source_span_id=point["spanId"],
                    message=point_not_reached_message(point["kind"], point["name"], point["spanId"]),
                ))
            other = self._other_client()
            if other is not None:
                self.divergences.insert(0, other)  # First: it says why the rest happened.
            self.finished = True
        calls = {"cached": 0, "live": 0, "blocked": 0}
        for step in self.steps:
            calls[step.mode] += 1
        return ReplayResult(
            trace_id=self.replay_trace_id or zero_trace_id,
            source_trace_id=self.cassette["trace"]["traceId"],
            from_span_id=self.point.span["spanId"] if self.point is not None else None,
            outcome=outcome,
            reached_replay_point=None if self.point is None else self.point_started,
            inputs_verified=self.inputs_verified,
            divergences=list(self.divergences),
            calls=calls,
            steps=[copy.copy(step) for step in self.steps],
            _mask=mask,
        )
