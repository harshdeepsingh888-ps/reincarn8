"""Spans, their context, and the Reincarn8 entry point.

A port of packages/sdk/src/tracer.ts. The active span lives in a
contextvars.ContextVar, Python's counterpart of AsyncLocalStorage: it follows
await and asyncio tasks, and each thread starts with none.
"""

from __future__ import annotations

import atexit
import contextvars
import functools
import inspect
import itertools
import json
import math
import os
import threading
import time
import weakref
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, TypeVar

from ._attributes import (
    DROPPED_ATTRIBUTES_ATTRIBUTE,
    MAX_SPAN_ATTRIBUTES,
    OUTPUT_SOURCE_ATTRIBUTE,
    STREAM_INCOMPLETE_ATTRIBUTE,
    TRUNCATED_FIELDS_ATTRIBUTE,
)
from ._dotenv import dotenv_has_api_key
from ._exporter import Exporter, ExporterConfig, Stats, Transport
from ._ids import INVALID_SPAN_ID, INVALID_TRACE_ID, RandomBytes, new_span_id, new_trace_id
from ._mask import Mask, resolve_mask
from ._replay_messages import dotenv_key_hint
from ._report import Logger, Report, create_report
from ._score import send_score
from ._serialize import (
    MAX_INT4,
    MAX_LABEL_LENGTH,
    MAX_NAME_LENGTH,
    UNDEFINED,
    Payload,
    clamp_cost_usd,
    clamp_label,
    clamp_text,
    clamp_token_count,
    describe_error,
    safe_string,
    serialize_payload,
)

SPAN_KINDS = ("agent", "llm", "tool", "retrieval", "function")
DEFAULT_SPAN_NAME = "unnamed"
# 127.0.0.1, not localhost: Docker publishes the server on IPv4 only, and on Windows a connection to localhost
# tries ::1 first and waits about 2 seconds before it falls back. Every request opens a connection.
DEFAULT_BASE_URL = "http://127.0.0.1:4000"
DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024
DEFAULT_MAX_QUEUE_SIZE = 10_000
#: The queue's bound in bytes of span JSON: each input, output and attributes may be up to max_payload_bytes, so a
#: count alone does not bound its memory.
DEFAULT_MAX_QUEUE_BYTES = 64 * 1024 * 1024
DEFAULT_MAX_BATCH_SIZE = 200
MAX_BATCH_SIZE = 1000
DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024
DEFAULT_FLUSH_INTERVAL = 1.0
MIN_PAYLOAD_BYTES = 1024
#: set_content_attribute's "no metadata given" (None is a value a caller may record).
UNSET_METADATA: Any = object()
#: How long the exit handler waits for queued spans to be sent.
EXIT_FLUSH_TIMEOUT = 5.0

F = TypeVar("F", bound=Callable[..., Any])


# -- configuration -----------------------------------------------------------


@dataclass
class Config:
    enabled: bool
    api_key: str
    endpoint: str
    capture_content: bool
    mask: Mask | None
    max_payload_bytes: int
    max_queue_size: int
    max_queue_bytes: int
    max_batch_size: int
    max_batch_bytes: int
    flush_interval: float
    #: With enabled=False, the notice that says so. The tracer reports it at the first use outside r8.record and
    #: r8.replay, not here: a cassette test, which runs inside them, is where enabled=False is recommended.
    disabled_notice: str | None = None


def _read_text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _read_integer(value: Any, name: str, fallback: int, low: int, high: int, report: Report) -> int:
    if value is None:
        return fallback
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        report("invalid_option", f"{name} must be a finite number; using the default, {fallback}")
        return fallback
    clamped = min(high, max(low, math.floor(value)))
    if clamped != value:
        report("invalid_option", f"{name} must be an integer from {low} to {high}; using {clamped}")
    return clamped


def resolve_config(options: Mapping[str, Any], env: Mapping[str, str], report: Report) -> Config:
    """Options, then environment variables, then defaults. Never raises."""
    interval = options.get("flush_interval")
    if interval is not None and (
        isinstance(interval, bool) or not isinstance(interval, (int, float)) or not 0 <= interval < 1e7
    ):
        report("invalid_option", f"flush_interval must be seconds >= 0; using {DEFAULT_FLUSH_INTERVAL}")
        interval = None
    config = Config(
        enabled=options.get("enabled") is not False,
        api_key=_read_text(options.get("api_key")) or _read_text(env.get("REINCARN8_API_KEY")) or "",
        endpoint="",
        capture_content=options.get("capture_content") is not False,
        mask=resolve_mask(options.get("mask"), report),
        max_payload_bytes=_read_integer(
            options.get("max_payload_bytes"), "max_payload_bytes", DEFAULT_MAX_PAYLOAD_BYTES,
            MIN_PAYLOAD_BYTES, 2**53 - 1, report,
        ),
        max_queue_size=_read_integer(
            options.get("max_queue_size"), "max_queue_size", DEFAULT_MAX_QUEUE_SIZE, 1, 2**53 - 1, report
        ),
        max_queue_bytes=_read_integer(
            options.get("max_queue_bytes"), "max_queue_bytes", DEFAULT_MAX_QUEUE_BYTES,
            MIN_PAYLOAD_BYTES, 2**53 - 1, report,
        ),
        max_batch_size=_read_integer(
            options.get("max_batch_size"), "max_batch_size", DEFAULT_MAX_BATCH_SIZE, 1, MAX_BATCH_SIZE, report
        ),
        max_batch_bytes=_read_integer(
            options.get("max_batch_bytes"), "max_batch_bytes", DEFAULT_MAX_BATCH_BYTES,
            MIN_PAYLOAD_BYTES, 2**53 - 1, report,
        ),
        flush_interval=DEFAULT_FLUSH_INTERVAL if interval is None else float(interval),
    )
    if not config.enabled:
        config.disabled_notice = "Reincarn8 is disabled (enabled=False): nothing is recorded"
        return config
    if not config.api_key:
        message = "Reincarn8 is disabled: no API key. Pass api_key or set REINCARN8_API_KEY. Nothing is recorded"
        report("disabled", f"{message}. {dotenv_key_hint()}" if dotenv_has_api_key() else message)
        config.enabled = False
        return config
    base_url = (
        _read_text(options.get("base_url")) or _read_text(env.get("REINCARN8_BASE_URL")) or DEFAULT_BASE_URL
    )
    if not (base_url.startswith("http://") or base_url.startswith("https://")) or len(base_url) <= 8:
        report("disabled", f"Reincarn8 is disabled: base_url {base_url!r} is not an http(s) URL")
        config.enabled = False
        return config
    config.endpoint = base_url.rstrip("/") + "/v1/spans"
    return config


# -- spans -------------------------------------------------------------------


@dataclass
class TraceState:
    trace_id: str
    wall_anchor_ms: float
    monotonic_anchor_ms: float
    sequence: itertools.count = field(default_factory=itertools.count)
    #: Set on the trace a replay runs as.
    replay: Any = None
    #: Set on the trace r8.record runs as: every ended span is also kept here.
    capture: list[dict[str, Any]] | None = None


@dataclass
class StartSpanRequest:
    name: Any
    kind: str
    #: A 1-tuple, so that an input of None can be told from none.
    input: tuple[Any] | None = None
    attributes: Any = None
    #: trace() always starts a new trace; span() only without an active span.
    new_trace: bool = False
    #: "cache" or "rerun", for replay.
    replay: str | None = None
    #: Whether the caller can serve a recorded result without running (decorators and LLM wrappers).
    can_serve: bool = False


@dataclass
class SpanContext:
    trace: TraceState
    span: RecordingSpan


class SpanHandle:
    """The span user code sees. No method raises; calls after the span ended are ignored."""

    __slots__ = ("_span",)

    def __init__(self, span: RecordingSpan | None) -> None:
        self._span = span

    @property
    def trace_id(self) -> str:
        """32 lowercase hex characters; all zeros when nothing is recorded."""
        return self._span.trace_id if self._span else INVALID_TRACE_ID

    @property
    def span_id(self) -> str:
        """16 lowercase hex characters; all zeros when nothing is recorded."""
        return self._span.span_id if self._span else INVALID_SPAN_ID

    def _guard(self, method: str, action: Callable[[RecordingSpan], None]) -> None:
        span = self._span
        if span is None:
            return
        if span.ended:
            span.tracer.report(
                "span_already_ended", f"span.{method}() was called after the span ended; the call was ignored"
            )
            return
        try:
            action(span)
        except Exception as error:
            span.tracer.report("internal", f"span.{method}() failed", error)

    def set_attributes(self, attributes: Mapping[str, Any]) -> None:
        """Merged into the span's attributes; later calls win per key."""
        self._guard("set_attributes", lambda span: _copy_entries(attributes, span.attributes))

    def set_model(self, model: str, provider: str | None = None) -> None:
        self._guard("set_model", lambda span: span.set_model(model, provider))

    def set_usage(
        self,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        cost_usd: float | None = None,
    ) -> None:
        """Merged into the recorded usage; later calls win per field."""
        self._guard(
            "set_usage",
            lambda span: span.set_usage(
                input_tokens=input_tokens, output_tokens=output_tokens, cost_usd=cost_usd
            ),
        )

    def set_output(self, output: Any) -> None:
        """Recorded as the output instead of the function's return value."""

        def action(span: RecordingSpan) -> None:
            span.set_output(output)
            span.output_set_by_user = True

        self._guard("set_output", action)


NOOP_SPAN_HANDLE = SpanHandle(None)


def _copy_entries(source: Any, target: dict[str, Any]) -> None:
    if not isinstance(source, Mapping):
        return
    for key in list(source.keys()):
        try:
            target[key] = source[key]
        except Exception:
            target[key] = UNDEFINED


def _iso(epoch_ms: float) -> str:
    moment = datetime.fromtimestamp(math.floor(epoch_ms) / 1000, tz=timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


def span_name_text(name: Any) -> str:
    if name is None:
        return DEFAULT_SPAN_NAME
    text = name if isinstance(name, str) else safe_string(name)
    return clamp_text(text, MAX_NAME_LENGTH) if text else DEFAULT_SPAN_NAME


def clean_sdk_value(value: Any) -> Any:
    """A storable copy: strings sanitized and cut to MAX_LABEL_LENGTH, non-finite numbers null."""
    if isinstance(value, str):
        return clamp_text(value, MAX_LABEL_LENGTH)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (list, tuple)):
        return [clean_sdk_value(item) for item in value]
    if isinstance(value, Mapping):
        return {clamp_text(str(key), MAX_LABEL_LENGTH): clean_sdk_value(item) for key, item in value.items()}
    return value


def _snapshot_payload(tracer: Tracer, value: Any, field: str) -> Payload | None:
    """A value as the span records it, cut to the size limit, taken now: a call's input when it starts, a
    set_output value when it is set.

    Never raises: a value that cannot be read is reported and recorded as none.
    """
    try:
        return serialize_payload(value, tracer.config.max_payload_bytes, tracer.config.mask)
    except Exception as error:
        tracer.report("internal", f"Could not serialize a span {field}; it is recorded without one", error)
        return None


class RecordingSpan:
    """One span between start and end. Its input is serialized when the call starts (a function that mutates
    its arguments must not record their later state, which a replay comparing the call-time input would see
    as another input); its output and attributes once, at the end."""

    def __init__(
        self, tracer: Tracer, request: StartSpanRequest, trace: TraceState, parent: RecordingSpan | None
    ) -> None:
        self.tracer = tracer
        self.trace_id = trace.trace_id
        self.span_id = new_span_id(tracer.random)
        self.parent_span_id = parent.span_id if parent else None
        self.exported = tracer.recording
        self.replay: Any = None
        self.name = request.name
        self.kind = request.kind
        self.sequence = min(next(trace.sequence), MAX_INT4)
        self.start_monotonic_ms = tracer.monotonic_ms()
        self.start_wall_ms = trace.wall_anchor_ms + (self.start_monotonic_ms - trace.monotonic_anchor_ms)
        #: The input, serialized now; None when not captured, or when the span is never exported or replayed.
        self.input_payload: Payload | None = (
            _snapshot_payload(tracer, request.input[0], "input")
            if request.input is not None
            and tracer.config.capture_content
            and (self.exported or trace.replay is not None or trace.capture is not None)
            else None
        )
        #: The set_output value, serialized when it was set: (payload,), the payload None when none is recorded.
        self.output: tuple[Payload | None] | None = None
        self.attributes: dict[str, Any] = {}
        _copy_entries(request.attributes, self.attributes)
        self.sdk_attributes: dict[str, Any] = {}
        #: Attributes that hold what the caller received (set_content_attribute), serialized when set.
        self.content_attributes: dict[str, Payload] = {}
        self.model: Any = None
        self.provider: Any = None
        self.usage: dict[str, Any] = {}
        self.ended = False
        self.output_set_by_user = False
        #: "iterator" or "async_iterable" for a function that returned a generator: its values are not recorded.
        self.output_source: str | None = None
        self.context = SpanContext(trace, self)
        self.handle = SpanHandle(self)

    def set_model(self, model: Any, provider: Any = None) -> None:
        if isinstance(model, str):
            self.model = model
        if isinstance(provider, str):
            self.provider = provider

    def set_usage(self, **usage: Any) -> None:
        for key in ("input_tokens", "output_tokens", "cost_usd"):
            if usage.get(key) is not None:
                self.usage[key] = usage[key]

    def set_output(self, output: Any) -> None:
        # Serialized now, as the input is at the start: a value the caller mutates after setting it records its
        # set-time state.
        record = self.tracer.config.capture_content and (self.exported or self.context.trace.capture is not None)
        self.output = (_snapshot_payload(self.tracer, output, "output") if record else None,)

    def set_sdk_attribute(self, key: str, value: Any) -> None:
        self.sdk_attributes[key] = clean_sdk_value(value)

    def set_content_attribute(self, key: str, value: Any, metadata: Any = UNSET_METADATA) -> None:
        """An attribute that holds content, as the output does (packages/sdk/src/tracer.ts setContentAttribute):
        serialized now, cut to what max_payload_bytes leaves after the span's other content attributes (at least
        1 KiB), and listed in reincarn8.truncated_fields when cut. With capture_content=False, `metadata` is recorded
        in its place, when given. Never raises."""
        try:
            config = self.tracer.config
            if not config.capture_content:
                if metadata is not UNSET_METADATA:
                    self.set_sdk_attribute(key, metadata)
                return
            if not (self.exported or self.context.trace.capture is not None):
                return
            self.content_attributes.pop(key, None)
            used = sum(
                len(json.dumps(other.value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
                for other in self.content_attributes.values()
            )
            payload = serialize_payload(value, max(MIN_PAYLOAD_BYTES, config.max_payload_bytes - used), config.mask)
            if payload is not None:
                self.content_attributes[key] = payload
        except Exception as error:
            self.tracer.report("internal", f"Could not serialize the span attribute {key}; it is left out", error)

    def end(self, ok: bool, value: Any = None, error: BaseException | None = None) -> None:
        """Ends the span once; later calls do nothing. Never raises."""
        if self.ended:
            return
        self.ended = True
        try:
            duration_ms = max(0.0, self.tracer.monotonic_ms() - self.start_monotonic_ms)
            if self.replay is not None:
                self.replay.session.on_span_end(self.replay, "ok" if ok else "error", duration_ms)
            capture = self.context.trace.capture
            exporter = self.tracer.exporter if self.exported else None
            if exporter is not None or capture is not None:
                exported = self.to_exported_span(ok, value, error, self.start_wall_ms + duration_ms)
                if capture is not None:
                    capture.append(exported)
                if exporter is not None:
                    exporter.enqueue(exported)
        except Exception as problem:
            self.tracer.report("internal", "Could not record a span; it was dropped", problem)

    def to_exported_span(
        self, ok: bool, value: Any, error: BaseException | None, end_wall_ms: float
    ) -> dict[str, Any]:
        config = self.tracer.config
        span: dict[str, Any] = {
            "traceId": self.trace_id,
            "spanId": self.span_id,
            "name": span_name_text(self.name),
            "kind": self.kind,
            "status": "ok" if ok else "error",
            "startTime": _iso(self.start_wall_ms),
            "endTime": _iso(end_wall_ms),
            "sequence": self.sequence,
        }
        if self.parent_span_id is not None:
            span["parentSpanId"] = self.parent_span_id
        truncated: list[str] = []
        if config.capture_content:
            output = (
                self.output[0]
                if self.output is not None
                else serialize_payload(value, config.max_payload_bytes, config.mask)
                if ok
                else None
            )
            for name, payload in (("input", self.input_payload), ("output", output)):
                if payload is not None:
                    span[name] = payload.value
                    if payload.truncated:
                        truncated.append(name)
        if not ok:
            span["error"] = (
                describe_error(error, config.mask) if error is not None else {"message": "unknown error"}
            )
        model = clamp_label(self.model)
        if model is not None:
            span["model"] = model
        provider = clamp_label(self.provider)
        if provider is not None:
            span["provider"] = provider
        for key, wire, clamp in (
            ("input_tokens", "inputTokens", clamp_token_count),
            ("output_tokens", "outputTokens", clamp_token_count),
            ("cost_usd", "costUsd", clamp_cost_usd),
        ):
            clamped = clamp(self.usage.get(key))
            if clamped is not None:
                span[wire] = clamped
        attributes: dict[str, Any] = {}
        if self.attributes:
            payload = serialize_payload(self.attributes, config.max_payload_bytes, config.mask)
            if payload is not None and isinstance(payload.value, dict):
                attributes = payload.value
                if payload.truncated:
                    truncated.append("attributes")
        # The server rejects a span with more than 256 keys, and with it the whole batch.
        dropped = len(attributes) - MAX_SPAN_ATTRIBUTES
        if dropped > 0:
            attributes = dict(itertools.islice(attributes.items(), MAX_SPAN_ATTRIBUTES))
        attributes.update(self.sdk_attributes)
        for key, content in self.content_attributes.items():
            attributes[key] = content.value
            if content.truncated:
                truncated.append(key)
        if dropped > 0:
            attributes[DROPPED_ATTRIBUTES_ATTRIBUTE] = dropped
        if config.capture_content and self.output_source is not None:
            attributes[OUTPUT_SOURCE_ATTRIBUTE] = self.output_source
        elif config.capture_content and self.output_set_by_user:
            attributes[OUTPUT_SOURCE_ATTRIBUTE] = "set_output"
        if truncated:
            attributes[TRUNCATED_FIELDS_ATTRIBUTE] = truncated
        if attributes:
            span["attributes"] = attributes
        return span


# -- the tracer --------------------------------------------------------------

#: The replay running in this context, whichever client runs it: (a weak reference to its tracer, its session). A
#: tracer's own replay_scope is seen only by that tracer, so this is how another client's spans are noticed: an
#: agent traced with its module's client, replayed by a new one, makes all its calls live.
_ACTIVE_REPLAY: contextvars.ContextVar[tuple[weakref.ref[Tracer], Any] | None] = contextvars.ContextVar(
    "reincarn8_active_replay", default=None
)


class Tracer:
    """The part of a Reincarn8 the LLM wrappers and replay build on."""

    def __init__(
        self,
        config: Config,
        report: Report,
        exporter: Exporter | None,
        random: RandomBytes | None = None,
        clock: Callable[[], float] | None = None,
        monotonic: Callable[[], float] | None = None,
    ) -> None:
        self.config = config
        self.report = report
        self.exporter = exporter
        self.random = random or os.urandom
        #: Epoch milliseconds, and milliseconds that never go backwards.
        self.wall_ms = clock or (lambda: time.time() * 1000)
        self.monotonic_ms = monotonic or (lambda: time.perf_counter() * 1000)
        self.recording = config.enabled and exporter is not None
        #: enabled=False's notice, until the first use outside r8.record and r8.replay reports it.
        self._disabled_notice = config.disabled_notice
        self.storage: contextvars.ContextVar[SpanContext | None] = contextvars.ContextVar(
            "reincarn8_span", default=None
        )
        #: The replay whose function is running, until its root span claims it.
        self.replay_scope: contextvars.ContextVar[Any] = contextvars.ContextVar(
            "reincarn8_replay", default=None
        )
        self.active_replays = 0
        #: r8.record calls in progress, and the one whose function is running (until its root claims it).
        self.active_captures = 0
        self.capture_scope: contextvars.ContextVar[Any] = contextvars.ContextVar("reincarn8_capture", default=None)
        self._lock = threading.Lock()

    @property
    def capture_content(self) -> bool:
        return self.config.capture_content

    @property
    def active(self) -> bool:
        """Whether spans are made at all: recording, or inside a replay or r8.record. Asked before every traced
        call, so a false answer is where enabled=False's notice is reported, once."""
        active = self.recording or self.active_replays > 0 or self.active_captures > 0
        if not active:
            self._report_disabled()
        return active

    def _report_disabled(self) -> None:
        with self._lock:
            notice, self._disabled_notice = self._disabled_notice, None
        if notice is not None:
            self.report("disabled", notice)

    def active_span(self) -> RecordingSpan | None:
        context = self.storage.get()
        return context.span if context else None

    def start_span(self, request: StartSpanRequest) -> RecordingSpan | None:
        """A new span, or None if nothing is recorded. Never raises."""
        running = _ACTIVE_REPLAY.get()
        if running is not None and running[0]() is not self:
            self._note_other_client(running[1], request)
        if not self.active:
            return None
        try:
            parent = None if request.new_trace else self.storage.get()
            if parent is not None:
                if self.recording or parent.trace.replay is not None or parent.trace.capture is not None:
                    return self._create_span(request, parent.trace, parent.span)
                return None
            trace_id = new_trace_id(self.random)
            replay = self.replay_scope.get() if self.active_replays > 0 else None
            if replay is not None and not replay.claim_root(span_name_text(request.name), trace_id):
                replay = None  # A second trace in the replay: recorded as a normal one.
            capture = None
            if replay is not None:
                capture = replay.capture
            elif self.active_captures > 0:
                capture = self._claim_capture()
            if replay is None and capture is None and not self.recording:
                # A trace outside the r8.record or r8.replay in progress.
                self._report_disabled()
                return None
            trace = TraceState(trace_id, self.wall_ms(), self.monotonic_ms(), replay=replay, capture=capture)
            return self._create_span(request, trace, None)
        except Exception as error:
            self.report("internal", "Could not start a span; the function runs untraced", error)
            return None

    def _note_other_client(self, session: Any, request: StartSpanRequest) -> None:
        """Tells the replay another client runs that this one opened a root span outside it. Never raises."""
        try:
            if self.storage.get() is None and self.replay_scope.get() is None:
                session.note_other_client(request.kind, span_name_text(request.name))
        except Exception as error:
            self.report("internal", "Could not check the span against the replay in progress", error)

    def _claim_capture(self) -> list[dict[str, Any]] | None:
        scope = self.capture_scope.get()
        if scope is None or scope["claimed"]:
            return None
        scope["claimed"] = True
        return scope["spans"]

    def _create_span(
        self, request: StartSpanRequest, trace: TraceState, parent: RecordingSpan | None
    ) -> RecordingSpan:
        span = RecordingSpan(self, request, trace, parent)
        if trace.replay is not None:
            span.replay = trace.replay.attach(span, parent, request)
        return span

    def activate(self, span: RecordingSpan) -> contextvars.Token[SpanContext | None]:
        return self.storage.set(span.context)

    def deactivate(self, token: contextvars.Token[SpanContext | None]) -> None:
        try:
            self.storage.reset(token)
        except Exception:
            # Reset from another context (a generator finished elsewhere): leave it.
            pass

    def settle_without_running(self, span: RecordingSpan) -> Any:
        """Ends a replayed span whose function is not called; returns or raises what the call does."""
        replay = span.replay
        if replay.action == "serve" and replay.source is not None:
            source_span = replay.source.span
            span.set_model(source_span.get("model"), source_span.get("provider"))
            ok, value = replay.session.served_outcome(replay.source)
        else:
            ok, value = False, replay.error or RuntimeError("reincarn8: replay refused this call")
        if ok:
            span.end(True, value)
            return value
        span.end(False, error=value)
        raise value

    def run(self, request: StartSpanRequest, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        """Calls fn in a new span and returns exactly what it returns."""
        span = self.start_span(request)
        if span is None:
            return fn(*args, **kwargs)
        if span.replay is not None and span.replay.action != "run":
            return self.settle_without_running(span)
        token = self.activate(span)
        try:
            result = fn(*args, **kwargs)
        except BaseException as error:
            span.end(False, error=error)
            raise
        finally:
            self.deactivate(token)
        if inspect.iscoroutine(result):
            # A coroutine runs when awaited: run it inside the span, which ends when it does.
            return self._run_coroutine(span, result)
        return self._finish(span, result)

    def _finish(self, span: RecordingSpan, result: Any) -> Any:
        """Ends the span with what the function returned. A generator or an async generator has not run yet: it
        is returned wrapped, and the span ends when it does."""
        if inspect.isgenerator(result):
            span.output_source = "iterator"
            wrapped: Any = self._run_generator(span, result)
        elif inspect.isasyncgen(result):
            span.output_source = "async_iterable"
            wrapped = self._run_async_generator(span, result)
        else:
            span.end(True, result)
            return result
        # Never read, the wrapper never runs: the span ends when the wrapper is let go, as a stream left unread.
        weakref.finalize(wrapped, _abandon_if_open, span)
        return wrapped

    async def _run_coroutine(self, span: RecordingSpan, coroutine: Any) -> Any:
        token = self.activate(span)
        try:
            result = await coroutine
        except BaseException as error:
            span.end(False, error=error)
            raise
        finally:
            self.deactivate(token)
        return self._finish(span, result)

    def _abandon(self, span: RecordingSpan) -> None:
        _abandon_if_open(span)

    def _step_context(self, span: RecordingSpan, context: SpanContext | None) -> contextvars.Token[Any]:
        """Makes the span, or the span the body left open at its last yield (a `with r8.span()` around it), the
        active one for the next step."""
        return self.storage.set(context if context is not None else span.context)

    def _run_generator(self, span: RecordingSpan, generator: Any) -> Any:
        """A generator the function returned, run in the span step by step: spans its body opens nest in it, and
        the span ends when it returns, raises, or is closed before its end (marked reincarn8.stream.incomplete).
        Its values are not recorded; the span says so, and a replay cannot serve it. send() and throw() reach the
        generator as they would unwrapped."""
        throw: BaseException | None = None
        sent: Any = None
        context: SpanContext | None = None
        while True:
            token = self._step_context(span, context)
            try:
                item = generator.throw(throw) if throw is not None else generator.send(sent)
            except StopIteration as stop:
                span.end(True, UNDEFINED)
                return stop.value
            except BaseException as error:
                span.end(False, error=error)
                raise
            finally:
                context = self.storage.get()
                self.deactivate(token)
            throw = None
            try:
                sent = yield item
            except GeneratorExit:
                # close(), or a break that let the generator go: the consumer stopped reading.
                self._abandon(span)
                token = self.activate(span)
                try:
                    generator.close()
                finally:
                    self.deactivate(token)
                raise
            except BaseException as thrown:
                throw = thrown

    async def _run_async_generator(self, span: RecordingSpan, generator: Any) -> Any:
        """_run_generator for an async generator. A CancelledError at the yield (the event loop's finalizer
        closing a generator left after a break, which asyncio.run cancels) is the consumer stopping too."""
        import asyncio

        throw: BaseException | None = None
        sent: Any = None
        context: SpanContext | None = None
        while True:
            token = self._step_context(span, context)
            try:
                item = await (generator.athrow(throw) if throw is not None else generator.asend(sent))
            except StopAsyncIteration:
                span.end(True, UNDEFINED)
                return
            except BaseException as error:
                span.end(False, error=error)
                raise
            finally:
                context = self.storage.get()
                self.deactivate(token)
            throw = None
            try:
                sent = yield item
            except (GeneratorExit, asyncio.CancelledError):
                self._abandon(span)
                token = self.activate(span)
                try:
                    await generator.aclose()
                finally:
                    self.deactivate(token)
                raise
            except BaseException as thrown:
                throw = thrown

    async def run_async(
        self, request: StartSpanRequest, fn: Callable[..., Any], *args: Any, **kwargs: Any
    ) -> Any:
        """run() for a coroutine function: the span ends when the coroutine does."""
        span = self.start_span(request)
        if span is None:
            return await fn(*args, **kwargs)
        if span.replay is not None and span.replay.action != "run":
            return self.settle_without_running(span)
        token = self.activate(span)
        try:
            result = await fn(*args, **kwargs)
        except BaseException as error:
            span.end(False, error=error)
            raise
        finally:
            self.deactivate(token)
        return self._finish(span, result)


    # -- replay and record --

    def server(self) -> tuple[str, str] | None:
        """(base URL, API key) of the server, if the SDK can reach one."""
        endpoint = self.config.endpoint
        if not self.config.enabled or not endpoint:
            return None
        return endpoint[: -len("/v1/spans")], self.config.api_key

    def score(self, trace_id: Any, name: Any, good: Any, value: Any, note: Any) -> bool:
        """r8.score, for a run this client or another sent."""
        server = self.server()
        if server is None or self.exporter is None or trace_id == INVALID_TRACE_ID:
            self._report_disabled()
            return False
        # The server scores only a run it has.
        self.exporter.flush()
        score = {"name": name, "good": good, "value": value, "note": note}
        return send_score(server[0], trace_id, score, exporter=self.exporter, report=self.report, mask=self.config.mask)

    def _replay_session(self, fn: Any, options: dict[str, Any], cassette_fetch: Any) -> Any:
        from ._cassette import fetch_cassette, is_trace_id, validate_cassette
        from ._replay_session import ReplaySession, ReplaySetupError

        def invalid(message: str) -> ReplaySetupError:
            return ReplaySetupError("invalid_options", f"r8.replay: {message}")

        if self.replay_scope.get() is not None or (
            self.storage.get() is not None and self.storage.get().trace.replay is not None
        ):
            raise ReplaySetupError("nested_replay", "r8.replay cannot run inside another replay")
        if not callable(fn):
            raise invalid("fn must be the function to replay")
        source_trace_id = options.get("source_trace_id")
        cassette = options.get("cassette")
        if (source_trace_id is None) == (cassette is None):
            raise invalid("pass exactly one of source_trace_id and cassette")
        if source_trace_id is not None and not is_trace_id(source_trace_id):
            raise invalid("source_trace_id must be a trace ID: 32 lowercase hex characters")
        from_span_id = options.get("from_span_id")
        if from_span_id is not None and not isinstance(from_span_id, str):
            raise invalid("from_span_id must be the ID of the span where the replay goes live, or None")
        live_tools: Any = options.get("live_tools", ())
        if live_tools == "all":
            tools: Any = "all"
        elif isinstance(live_tools, (list, tuple, set, frozenset)) and all(isinstance(n, str) for n in live_tools):
            tools = frozenset(live_tools)
        else:
            raise invalid('live_tools must be "all" or a list of tool names')
        on_divergence = options.get("on_divergence", "error")
        if on_divergence not in ("error", "live"):
            raise invalid('on_divergence must be "error" or "live"')
        recording = (
            validate_cassette(cassette)
            if source_trace_id is None
            else fetch_cassette(self.server(), source_trace_id, cassette_fetch)
        )
        return ReplaySession(recording, from_span_id, tools, on_divergence, self.config.capture_content)

    def source_cassette(self, source_trace_id: Any, cassette: Any, cassette_fetch: Any) -> dict[str, Any]:
        """The recording find_break replays: `cassette` checked, or trace `source_trace_id` downloaded."""
        from ._cassette import fetch_cassette, is_trace_id, validate_cassette
        from ._replay_session import ReplaySetupError

        if (source_trace_id is None) == (cassette is None):
            raise ReplaySetupError("invalid_options", "r8.find_break: pass exactly one of source_trace_id and cassette")
        if source_trace_id is None:
            return validate_cassette(cassette)
        if not is_trace_id(source_trace_id):
            raise ReplaySetupError(
                "invalid_options", "r8.find_break: source_trace_id must be a trace ID: 32 lowercase hex characters"
            )
        return fetch_cassette(self.server(), source_trace_id, cassette_fetch)

    def in_replay(self) -> bool:
        """Whether r8.replay or r8.record is running in this context."""
        context = self.storage.get()
        return (
            self.replay_scope.get() is not None
            or self.capture_scope.get() is not None
            or (context is not None and (context.trace.replay is not None or context.trace.capture is not None))
        )

    def _enter(self, scope: contextvars.ContextVar[Any], value: Any, counter: str) -> Any:
        with self._lock:
            setattr(self, counter, getattr(self, counter) + 1)
        return scope.set(value), self.storage.set(None)

    def _leave(self, scope: contextvars.ContextVar[Any], tokens: Any, counter: str) -> None:
        with self._lock:
            setattr(self, counter, getattr(self, counter) - 1)
        scope.reset(tokens[0])
        self.storage.reset(tokens[1])

    def replay(
        self, fn: Callable[[], Any], options: dict[str, Any], cassette_fetch: Any = None, capture: Any = None,
        method: str = "r8.replay",
    ) -> Any:
        from ._replay_session import Outcome

        session = self._replay_session(fn, options, cassette_fetch)
        session.capture = capture
        tokens = self._enter(self.replay_scope, session, "active_replays")
        running = _ACTIVE_REPLAY.set((weakref.ref(self), session))
        try:
            outcome = Outcome(True, fn())
        except Exception as error:
            outcome = Outcome(False, error=error)
        finally:
            _ACTIVE_REPLAY.reset(running)
            self._leave(self.replay_scope, tokens, "active_replays")
        _refuse_generator(method, outcome)
        return session.finish(outcome, INVALID_TRACE_ID, self.config.mask)

    async def areplay(
        self, fn: Callable[[], Any], options: dict[str, Any], cassette_fetch: Any = None, capture: Any = None,
        method: str = "r8.areplay",
    ) -> Any:
        from ._replay_session import Outcome

        session = self._replay_session(fn, options, cassette_fetch)
        session.capture = capture
        tokens = self._enter(self.replay_scope, session, "active_replays")
        running = _ACTIVE_REPLAY.set((weakref.ref(self), session))
        try:
            result = fn()
            outcome = Outcome(True, await result if inspect.isawaitable(result) else result)
        except Exception as error:
            outcome = Outcome(False, error=error)
        finally:
            _ACTIVE_REPLAY.reset(running)
            self._leave(self.replay_scope, tokens, "active_replays")
        _refuse_generator(method, outcome)
        return session.finish(outcome, INVALID_TRACE_ID, self.config.mask)

    def _record_result(self, scope: dict[str, Any], outcome: Any) -> Any:
        from ._cassette import cassette_from_spans
        from ._replay_session import RecordResult

        spans = scope["spans"]
        if not spans:
            return RecordResult(None, INVALID_TRACE_ID, outcome, self.config.mask)
        cassette = cassette_from_spans(spans, _iso(self.wall_ms()))
        return RecordResult(cassette, cassette["trace"]["traceId"], outcome, self.config.mask)

    def record(self, fn: Callable[[], Any], method: str = "r8.record") -> Any:
        from ._replay_session import Outcome

        scope = {"claimed": False, "spans": []}
        tokens = self._enter(self.capture_scope, scope, "active_captures")
        try:
            outcome = Outcome(True, fn())
        except Exception as error:
            outcome = Outcome(False, error=error)
        finally:
            self._leave(self.capture_scope, tokens, "active_captures")
        _refuse_generator(method, outcome)
        return self._record_result(scope, outcome)

    async def arecord(self, fn: Callable[[], Any], method: str = "r8.arecord") -> Any:
        from ._replay_session import Outcome

        scope = {"claimed": False, "spans": []}
        tokens = self._enter(self.capture_scope, scope, "active_captures")
        try:
            result = fn()
            outcome = Outcome(True, await result if inspect.isawaitable(result) else result)
        except Exception as error:
            outcome = Outcome(False, error=error)
        finally:
            self._leave(self.capture_scope, tokens, "active_captures")
        _refuse_generator(method, outcome)
        return self._record_result(scope, outcome)


# -- the public API ----------------------------------------------------------


def _read_kind(raw: Any, fallback: str) -> str:
    return raw if raw in SPAN_KINDS else fallback


def _read_replay_choice(raw: Any) -> str | None:
    return raw if raw in ("cache", "rerun") else None


def _call_input(args: tuple[Any, ...], kwargs: dict[str, Any]) -> list[Any]:
    """A call's arguments as its input: the positional ones, then the keyword ones as one object."""
    return [*args, kwargs] if kwargs else list(args)


#: Set on a function traced as a tool (r8.wrap(kind="tool"), @r8.span(kind="tool"), the framework helpers), so the
#: helpers never trace it twice: a second, outer tool span would also serve a replay="rerun" tool it should run.
TRACED_MARK = "__reincarn8_tool__"


class SpanScope:
    """What trace(), span() and wrap() return: a context manager and a decorator in one.

    `with r8.span("x") as span:` records the block; `@r8.span("x")` records
    each call of the function. A `with` block cannot be skipped, so in a
    replay only decorated functions can be served from the recording.
    """

    def __init__(self, tracer: Tracer, name: Any, options: dict[str, Any], new_trace: bool, kind: str):
        self._tracer = tracer
        self._name = name
        self._options = options
        self._new_trace = new_trace
        self._default_kind = kind
        self._stack: list[tuple[RecordingSpan, contextvars.Token[SpanContext | None]]] = []

    def _request(self, name: Any, input: tuple[Any] | None, can_serve: bool) -> StartSpanRequest:
        options = self._options
        return StartSpanRequest(
            name=name,
            kind=_read_kind(options.get("kind"), self._default_kind),
            input=input,
            attributes=options.get("attributes"),
            new_trace=self._new_trace,
            replay=_read_replay_choice(options.get("replay")),
            can_serve=can_serve,
        )

    # As a context manager.

    def __enter__(self) -> SpanHandle:
        given = (("input" in self._options) and (self._options["input"],)) or None
        span = self._tracer.start_span(self._request(self._name, given, False))
        if span is None:
            return NOOP_SPAN_HANDLE
        if span.replay is not None and span.replay.action != "run":
            # A with block cannot be skipped, so it is never served: replay refused it, and it raises.
            self._tracer.settle_without_running(span)
        self._stack.append((span, self._tracer.activate(span)))
        return span.handle

    def __exit__(self, exc_type: Any, exc: BaseException | None, tb: Any) -> bool:
        if not self._stack:
            return False
        span, token = self._stack.pop()
        self._tracer.deactivate(token)
        if exc is None:
            span.end(True, UNDEFINED)
        else:
            span.end(False, error=exc)
        return False

    async def __aenter__(self) -> SpanHandle:
        return self.__enter__()

    async def __aexit__(self, exc_type: Any, exc: BaseException | None, tb: Any) -> bool:
        return self.__exit__(exc_type, exc, tb)

    # As a decorator.

    def __call__(self, fn: F) -> F:
        if not callable(fn):
            return fn
        tracer = self._tracer
        name = self._name if self._name is not None else getattr(fn, "__name__", "anonymous")
        given = (("input" in self._options) and (self._options["input"],)) or None

        if inspect.iscoroutinefunction(fn):

            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                request = self._request(name, given or (_call_input(args, kwargs),), True)
                return await tracer.run_async(request, fn, *args, **kwargs)

            return self._mark(async_wrapper)  # type: ignore[return-value]

        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            request = self._request(name, given or (_call_input(args, kwargs),), True)
            return tracer.run(request, fn, *args, **kwargs)

        return self._mark(wrapper)  # type: ignore[return-value]

    def _mark(self, wrapper: Any) -> Any:
        if self._options.get("kind") == "tool":
            setattr(wrapper, TRACED_MARK, True)
        return wrapper


def _refuse_generator(method: str, outcome: Any) -> None:
    """Raises TypeError when the function given to record or replay returned a generator: its trace would end
    before anything read it. A sync generator is closed first; an unstarted async one is left to its finalizer."""
    value = outcome.value if outcome.ok else None
    if inspect.isgenerator(value):
        value.close()
        raise TypeError(
            f"{method} ran a function that returned a generator, which it would end before reading; read it "
            f"inside the function, e.g. {method}(lambda: list(agent()))"
        )
    if inspect.isasyncgen(value):
        raise TypeError(
            f"{method} ran a function that returned an async generator, which it would end before reading; read "
            f"it inside the function, e.g. async def run(): return [item async for item in agent()], then "
            f"await {method}(run)"
        )


def _abandon_if_open(span: RecordingSpan) -> None:
    """Ends a generator's span that is still open: its consumer stopped reading (or never began)."""
    if not span.ended:
        span.set_sdk_attribute(STREAM_INCOMPLETE_ATTRIBUTE, True)
        span.end(True, UNDEFINED)


_instances: weakref.WeakSet[Reincarn8] = weakref.WeakSet()
_default_tracer: Tracer | None = None


_latest_reincarn8: Any = None


def get_default_reincarn8() -> Reincarn8 | None:
    """The most recently created Reincarn8."""
    found = _latest_reincarn8() if _latest_reincarn8 is not None else None
    return found


def get_default_tracer() -> Tracer | None:
    """The most recently created Reincarn8's tracer: the LLM wrappers' default."""
    return _default_tracer


@atexit.register
def _flush_at_exit() -> None:
    for instance in list(_instances):
        try:
            instance._shutdown_at_exit()
        except Exception:
            pass


class Reincarn8:
    """The SDK. Never raises: without an API key, or with enabled=False, it records nothing
    and only runs what it is given.

    Options (all optional): api_key, base_url (default REINCARN8_API_KEY and
    REINCARN8_BASE_URL, then http://127.0.0.1:4000), enabled, capture_content,
    mask (what to hide before it is recorded: see create_mask),
    max_payload_bytes, max_queue_size, max_queue_bytes, max_batch_size,
    max_batch_bytes, flush_interval (seconds), logger, transport.
    """

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        *,
        enabled: bool = True,
        capture_content: bool = True,
        mask: Mask | None = None,
        max_payload_bytes: int | None = None,
        max_queue_size: int | None = None,
        max_queue_bytes: int | None = None,
        max_batch_size: int | None = None,
        max_batch_bytes: int | None = None,
        flush_interval: float | None = None,
        logger: Logger | None = None,
        transport: Transport | None = None,
        _deps: Mapping[str, Any] | None = None,
    ) -> None:
        global _default_tracer
        deps = dict(_deps or {})
        report = create_report(logger)
        try:
            config = resolve_config(
                {
                    "api_key": api_key,
                    "base_url": base_url,
                    "enabled": enabled,
                    "capture_content": capture_content,
                    "mask": mask,
                    "max_payload_bytes": max_payload_bytes,
                    "max_queue_size": max_queue_size,
                    "max_queue_bytes": max_queue_bytes,
                    "max_batch_size": max_batch_size,
                    "max_batch_bytes": max_batch_bytes,
                    "flush_interval": flush_interval,
                },
                deps.get("env", os.environ),
                report,
            )
            exporter = None
            if config.enabled:
                exporter = Exporter(
                    ExporterConfig(
                        endpoint=config.endpoint,
                        api_key=config.api_key,
                        max_queue_size=config.max_queue_size,
                        max_queue_bytes=config.max_queue_bytes,
                        max_batch_size=config.max_batch_size,
                        max_batch_bytes=config.max_batch_bytes,
                        flush_interval=config.flush_interval,
                    ),
                    report,
                    transport=transport,
                    **{k: deps[k] for k in ("sleep", "jitter") if k in deps},
                )
        except Exception as error:
            report("internal", "Reincarn8 could not start and records nothing", error)
            config = resolve_config({"enabled": False}, {}, lambda *_: None)
            exporter = None
        self._tracer = Tracer(
            config,
            report,
            exporter,
            random=deps.get("random"),
            clock=deps.get("clock"),
            monotonic=deps.get("monotonic"),
        )
        self._cassette_fetch = deps.get("cassette_fetch")
        global _latest_reincarn8
        _default_tracer = self._tracer
        _latest_reincarn8 = weakref.ref(self)
        _instances.add(self)

    @property
    def tracer(self) -> Tracer:
        return self._tracer

    def trace(self, name: Any = None, **options: Any) -> Any:
        """The root span of a new trace: `with r8.trace("name", input=...) as span:`,
        `@r8.trace` or `@r8.trace("name", kind="agent")`."""
        if callable(name) and not isinstance(name, str):
            return SpanScope(self._tracer, None, options, True, "agent")(name)
        return SpanScope(self._tracer, name, options, True, "agent")

    def span(self, name: Any = None, **options: Any) -> Any:
        """A child of the active span (a new trace if there is none): `with r8.span("x", kind="tool"):`,
        `@r8.span` or `@r8.span(kind="tool")`."""
        if callable(name) and not isinstance(name, str):
            return SpanScope(self._tracer, None, options, False, "function")(name)
        return SpanScope(self._tracer, name, options, False, "function")

    def wrap(self, fn: Any = None, *, name: str | None = None, **options: Any) -> Any:
        """A traced version of fn: each call is a span with the arguments as its input and the
        return value as its output. `r8.wrap(fn)`, `@r8.wrap` or `@r8.wrap(kind="tool")`."""
        options.pop("input", None)
        if fn is None:
            return SpanScope(self._tracer, name, options, False, "function")
        return SpanScope(self._tracer, name, options, False, "function")(fn)

    def current_span(self) -> SpanHandle:
        """The active span's handle, or a no-op handle outside any span."""
        span = self._tracer.active_span()
        return span.handle if span is not None else NOOP_SPAN_HANDLE

    def flush(self, timeout: float | None = None) -> bool:
        """Sends every span ended so far. Never raises; False if the timeout passed first."""
        exporter = self._tracer.exporter
        return True if exporter is None else exporter.flush(timeout)

    def shutdown(self, timeout: float | None = None) -> bool:
        """Flushes, then stops: later spans run but are not recorded. Never raises."""
        self._tracer.recording = False
        exporter = self._tracer.exporter
        return True if exporter is None else exporter.shutdown(timeout)

    def _shutdown_at_exit(self) -> bool:
        """shutdown() for the interpreter-exit hook: a server that cannot be reached
        gets the queued spans dropped rather than retried."""
        self._tracer.recording = False
        exporter = self._tracer.exporter
        return True if exporter is None else exporter.shutdown(EXIT_FLUSH_TIMEOUT, exiting=True)

    def replay(
        self,
        fn: Callable[[], Any],
        *,
        source_trace_id: str | None = None,
        cassette: dict[str, Any] | None = None,
        from_span_id: str | None = None,
        live_tools: Any = (),
        on_divergence: str = "error",
    ) -> Any:
        """Runs fn() again with the recorded trace standing in for every step before from_span_id
        (None: every step, a full replay). Returns a ReplayResult; raises only ReplaySetupError,
        before fn runs. See docs/REPLAY.md."""
        return self._tracer.replay(
            fn,
            {"source_trace_id": source_trace_id, "cassette": cassette, "from_span_id": from_span_id,
             "live_tools": live_tools, "on_divergence": on_divergence},
            self._cassette_fetch,
        )

    async def areplay(
        self,
        fn: Callable[[], Any],
        *,
        source_trace_id: str | None = None,
        cassette: dict[str, Any] | None = None,
        from_span_id: str | None = None,
        live_tools: Any = (),
        on_divergence: str = "error",
    ) -> Any:
        """replay() for an async function: `await r8.areplay(agent, cassette=...)`."""
        return await self._tracer.areplay(
            fn,
            {"source_trace_id": source_trace_id, "cassette": cassette, "from_span_id": from_span_id,
             "live_tools": live_tools, "on_divergence": on_divergence},
            self._cassette_fetch,
        )

    def find_break(
        self,
        run: Callable[[], Any],
        *,
        source_trace_id: str | None = None,
        cassette: dict[str, Any] | None = None,
        candidates: list[str] | None = None,
        expect: Any = None,
        live_tools: Any = None,
        strategy: str = "linear",
        max_attempts: int = 8,
    ) -> Any:
        """Finds where a failed run broke: replays it with run(), the fixed agent, from one
        candidate step after another, from the latest before the failure back toward the start
        (or by bisecting), and stops at the first replay that succeeds and passes `expect`
        (reincarn8.testing's outcome matchers). Tools run live only when live_tools allows them;
        at most max_attempts replays. Returns a FindBreakResult; raises only ReplaySetupError,
        before any replay. See docs/REPLAY.md."""
        from ._find_break import find_break

        return find_break(self._tracer, self._cassette_fetch, run, {
            "source_trace_id": source_trace_id, "cassette": cassette, "candidates": candidates, "expect": expect,
            "live_tools": live_tools, "strategy": strategy, "max_attempts": max_attempts,
        })

    async def afind_break(
        self,
        run: Callable[[], Any],
        *,
        source_trace_id: str | None = None,
        cassette: dict[str, Any] | None = None,
        candidates: list[str] | None = None,
        expect: Any = None,
        live_tools: Any = None,
        strategy: str = "linear",
        max_attempts: int = 8,
    ) -> Any:
        """find_break() for an async agent: `await r8.afind_break(agent, source_trace_id=...)`.
        Async checks (satisfies with an async predicate) are awaited."""
        from ._find_break import afind_break

        return await afind_break(self._tracer, self._cassette_fetch, run, {
            "source_trace_id": source_trace_id, "cassette": cassette, "candidates": candidates, "expect": expect,
            "live_tools": live_tools, "strategy": strategy, "max_attempts": max_attempts,
        })

    def record(self, fn: Callable[[], Any]) -> Any:
        """Runs fn() and keeps the trace it starts as a cassette, with or without a server.
        Returns a RecordResult(cassette, trace_id, outcome)."""
        return self._tracer.record(fn)

    async def arecord(self, fn: Callable[[], Any]) -> Any:
        """record() for an async function."""
        return await self._tracer.arecord(fn)

    def score(
        self, trace_id: str, name: str, good: bool, *, value: float | None = None, note: str | None = None
    ) -> bool:
        """Says whether a recorded run was good, as a check of your own found: a run that ended without an error
        can still be wrong. The viewer shows it, lists the bad runs and counts them over time.

        Sends the run's spans first, so call it once the run has ended. name is what was checked, such as
        "right-amount"; a score of the same name takes the earlier one's place. value is a number behind it, such
        as a judge's 0.82, and note is why. The client's mask is applied to the note. True once the server has it,
        False when it has not (which goes to logger) or when nothing is recorded. Never raises. It waits for the
        answer: in async code, `await asyncio.to_thread(r8.score, ...)`. See docs/SCORES.md."""
        return self._tracer.score(trace_id, name, good, value, note)

    def stats(self) -> Stats:
        exporter = self._tracer.exporter
        return Stats(0, 0, 0) if exporter is None else exporter.stats()
