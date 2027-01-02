"""Sends ended spans to POST /v1/spans from a background thread.

A port of packages/sdk/src/exporter.ts: a bounded queue, flushed when a
batch fills or after flush_interval, one request at a time; gzip above
16 KiB; retries with backoff that honours Retry-After, for a minute while the
server starts (a 502, 503 or 504); a 401 stops all sending; a 413 splits the
batch. When the queue is full (max_queue_size spans, or max_queue_bytes of
their JSON), the oldest queued spans make room. When a batch has used up its
retries, the rest of that send is dropped without being tried, and the next
send tries a single request before it retries again: a server that cannot be
reached holds a flush for one batch's retries plus one request, not one
batch's retries per batch. At interpreter exit each batch is tried once, and a
server that cannot be reached gets the rest of the queue dropped, so a down
server never holds the process open. Nothing here raises into the caller.
"""

from __future__ import annotations

import email.utils
import gzip
import random as _random
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from ._json import dumps
from ._report import Report
from ._version import USER_AGENT

GZIP_THRESHOLD_BYTES = 16 * 1024
REQUEST_TIMEOUT_SECONDS = 10.0
#: Attempts per request, the first included; more while the server starts (STARTING_BUDGET_SECONDS).
MAX_ATTEMPTS = 3
BASE_RETRY_DELAY_SECONDS = 1.0
MAX_RETRY_DELAY_SECONDS = 30.0
#: What a host answers while it starts the server: a free one that sleeps when nobody uses it, a restart, a deploy.
#: Someone is there, so a request that gets one of these is tried for STARTING_BUDGET_SECONDS, not MAX_ATTEMPTS times.
STARTING_STATUSES = frozenset({502, 503, 504})
STARTING_BUDGET_SECONDS = 60.0
#: The longest backoff while the server starts: some hosts only wake for requests that come close together.
MAX_STARTING_DELAY_SECONDS = 5.0

_SHUTDOWN_HINT = "Call shutdown() at the end of your program: it waits for a server that is starting"

_BODY_PREFIX = '{"spans":['
_BODY_SUFFIX = "]}"
_EMPTY_BODY_BYTES = len(_BODY_PREFIX) + len(_BODY_SUFFIX)


@dataclass(frozen=True)
class Response:
    status: int
    headers: Mapping[str, str]
    body: str


#: (url, headers, body) -> Response. Raises on a network failure.
Transport = Callable[[str, dict[str, str], bytes], Response]


@dataclass(frozen=True)
class Stats:
    #: Spans waiting to be sent.
    queued_spans: int
    #: Spans the server accepted.
    exported_spans: int
    #: Spans given up on: pushed out of a full queue, rejected by the server, or retries exhausted.
    dropped_spans: int


def urllib_transport(url: str, headers: dict[str, str], body: bytes) -> Response:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            text = response.read().decode("utf-8", "replace")
            return Response(response.status, {k.lower(): v for k, v in response.headers.items()}, text)
    except urllib.error.HTTPError as error:
        try:
            text = error.read().decode("utf-8", "replace")
        except Exception:
            text = ""
        headers = {k.lower(): v for k, v in (error.headers or {}).items()}
        return Response(error.code, headers, text)


def parse_retry_after(value: str | None, now: float) -> float | None:
    """Seconds to wait from a Retry-After header, at most 30, or None."""
    if value is None:
        return None
    text = value.strip()
    if text.isdigit():
        return min(float(text), MAX_RETRY_DELAY_SECONDS)
    try:
        moment = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    if moment is None:
        return None
    return min(max(0.0, moment.timestamp() - now), MAX_RETRY_DELAY_SECONDS)


@dataclass(frozen=True)
class PostOutcome:
    #: "ok", "unauthorized" (401), "too_large" (413), "rejected" (any other 4xx) or "failed" (attempts used up).
    kind: str
    #: What to report: the last problem, or the answer's status and body.
    detail: str
    attempts: int
    #: The answer's status, unless the last attempt had none.
    status: int | None = None
    #: The server may only be starting, so waiting longer could have helped.
    waitable: bool = False


def _backoff(attempt: int, longest: float, jitter: Callable[[], float]) -> float:
    exponential = min(longest, BASE_RETRY_DELAY_SECONDS * 2 ** (attempt - 1))
    return exponential / 2 + jitter() * (exponential / 2)


def post(
    transport: Transport,
    url: str,
    headers: dict[str, str],
    body: bytes,
    attempts: int,
    sleep: Callable[[float], None],
    jitter: Callable[[], float],
    *,
    on_starting: Callable[[str], None],
    exiting: Callable[[], bool] = lambda: False,
) -> PostOutcome:
    """Posts to the server, and tries again what may pass: no answer, a 408, a 429 or a 5xx, with a backoff that
    honours Retry-After. While the server starts (a 502, 503 or 504), for a minute; on_starting is called once,
    when the attempts are used up. Never raises."""
    attempt = 1
    #: Seconds this request has taken: its attempts, and the waits between them.
    spent = 0.0
    #: The server, or its host, said that it is starting.
    starting = False
    while True:
        retry_after: float | None = None
        status: int | None = None
        timed_out = False
        began = time.monotonic()
        try:
            response = transport(url, headers, body)
            status = response.status
            if 200 <= status < 300:
                return PostOutcome("ok", "", attempt, status)
            if status == 401:
                return PostOutcome("unauthorized", "", attempt, status)
            if status == 413:
                return PostOutcome("too_large", "", attempt, status)
            if status not in (408, 429) and status < 500:
                return PostOutcome("rejected", f"HTTP {status}: {response.body[:2000]}", attempt, status)
            header = next((v for k, v in response.headers.items() if k.lower() == "retry-after"), None)
            retry_after = parse_retry_after(header, time.time())
            problem = f"HTTP {status}"
            starting = starting or status in STARTING_STATUSES
        except Exception as error:
            timed_out = isinstance(error, TimeoutError)
            problem = (
                f"no response within {REQUEST_TIMEOUT_SECONDS:g} s" if timed_out else f"{type(error).__name__}: {error}"
            )
        spent += time.monotonic() - began
        failed = PostOutcome("failed", problem, attempt, status, waitable=starting or timed_out)
        if exiting():
            return failed
        delay = (
            retry_after
            if retry_after is not None
            else _backoff(attempt, MAX_STARTING_DELAY_SECONDS if starting else MAX_RETRY_DELAY_SECONDS, jitter)
        )
        if attempt >= attempts:
            left = STARTING_BUDGET_SECONDS - spent
            # attempts is 1 after a send gave up: that one had the time already.
            if not starting or attempts == 1 or left <= 0:
                return failed
            if attempt == attempts:
                on_starting(problem)
            delay = min(delay, left)
        sleep(delay)
        spent += delay
        attempt += 1


@dataclass(frozen=True)
class ExporterConfig:
    endpoint: str
    api_key: str
    max_queue_size: int
    max_batch_size: int
    max_batch_bytes: int
    flush_interval: float
    #: The most bytes of span JSON the queue holds; the oldest spans make room. The newest span is always queued.
    max_queue_bytes: int = 2**53 - 1


class _Queued:
    __slots__ = ("bytes", "json")

    def __init__(self, json: str) -> None:
        self.json = json
        self.bytes = len(json.encode("utf-8"))


class Exporter:
    def __init__(
        self,
        config: ExporterConfig,
        report: Report,
        transport: Transport | None = None,
        sleep: Callable[[float], None] | None = None,
        jitter: Callable[[], float] = _random.random,
    ) -> None:
        self._config = config
        self._report = report
        self._transport = transport or urllib_transport
        #: Set at interpreter exit: ends a retry wait early.
        self._wake = threading.Event()
        self._sleep = sleep or self._wait
        self._jitter = jitter
        self._queue: deque[_Queued] = deque()
        #: The UTF-8 bytes of the queued spans' JSON.
        self._queued_bytes = 0
        #: Set during a drain once a batch has used up its retries: the problem, then how many spans that batch had
        #: and how many more of the drain were dropped without being tried.
        self._gave_up: str | None = None
        self._gave_up_counts = [0, 0]
        self._gave_up_attempts = MAX_ATTEMPTS
        #: Set when a send gave up, cleared by any answer from the server: until then, a batch gets one attempt.
        self._unreachable = False
        #: Whether the last failed request may have failed only because the server is starting.
        self._waitable = False
        self._cond = threading.Condition()
        self._exported = 0
        self._dropped = 0
        #: Spans that entered the queue, and those that left it (sent or dropped).
        self._accepted = 0
        self._settled = 0
        self._busy = False
        self._flush_wanted = False
        self._due: float | None = None
        self._unauthorized = False
        self._closing = False
        self._closed = False
        #: Set by the exit hook: each batch is tried once, then the queue is dropped.
        self._exiting = False
        #: queue_full was reported and the queue has not emptied since.
        self._full_reported = False
        self._thread: threading.Thread | None = None

    # -- the caller's side -------------------------------------------------

    def enqueue(self, span: dict[str, Any]) -> None:
        try:
            json = dumps(span)
        except Exception as error:
            with self._cond:
                self._dropped += 1
            self._report("internal", "Could not encode a span", error)
            return
        with self._cond:
            if self._unauthorized or self._closed:
                self._dropped += 1
                return
            report_full = False
            queued = _Queued(json)
            # The newest spans are the likeliest to matter (the run that just
            # failed), so the oldest queued ones make room.
            while self._queue and (
                len(self._queue) >= self._config.max_queue_size
                or self._queued_bytes + queued.bytes > self._config.max_queue_bytes
            ):
                self._queued_bytes -= self._queue.popleft().bytes
                self._dropped += 1
                self._settled += 1
                # Once per episode: until the queue has emptied again.
                report_full = report_full or not self._full_reported
                self._full_reported = True
            self._queue.append(queued)
            self._queued_bytes += queued.bytes
            self._accepted += 1
            if self._due is None:
                self._due = time.monotonic() + self._config.flush_interval
            self._ensure_thread()
            self._cond.notify_all()
        if report_full:
            self._report(
                "queue_full",
                f"The span queue is full ({self._config.max_queue_size} spans or {self._config.max_queue_bytes} "
                "bytes): the oldest queued spans are dropped to make room. stats().dropped_spans counts them",
            )

    def flush(self, timeout: float | None = None) -> bool:
        """Sends every span queued so far; True once they are all sent or dropped."""
        try:
            with self._cond:
                target = self._accepted
                if self._settled >= target:
                    return True
                self._flush_wanted = True
                self._ensure_thread()
                self._cond.notify_all()
                return self._cond.wait_for(
                    lambda: self._settled >= target or self._unauthorized, timeout
                )
        except Exception as error:
            self._report("internal", "Unexpected error while flushing spans", error)
            return False

    def shutdown(self, timeout: float | None = None, *, exiting: bool = False) -> bool:
        """Flushes, then stops: later spans are dropped.

        exiting, for the interpreter-exit hook: each batch is tried once, and when one
        cannot be sent the rest of the queue is dropped instead of retried.
        """
        with self._cond:
            self._closing = True
            if exiting:
                self._exiting = True
                self._wake.set()
        done = self.flush(timeout)
        with self._cond:
            self._closed = True
            left = self._accepted - self._settled
            self._cond.notify_all()
        if exiting and not done and left > 0:
            # The thread that sends them ends with the process.
            self._report(
                "export_failed",
                f"The process exited before {self._config.endpoint} answered: {left} span(s) were not sent. "
                f"{_SHUTDOWN_HINT}",
            )
        return done

    def post(self, url: str, body: bytes, on_starting: Callable[[str], None]) -> PostOutcome:
        """One request of its own, from the caller's thread, with the exporter's transport and patience."""
        headers = {
            "Authorization": f"Bearer {self._config.api_key}",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        }
        return post(
            self._transport, url, headers, body, MAX_ATTEMPTS, self._sleep, self._jitter, on_starting=on_starting
        )

    def stats(self) -> Stats:
        with self._cond:
            return Stats(len(self._queue), self._exported, self._dropped)

    # -- the background thread ----------------------------------------------

    def _wait(self, seconds: float) -> None:
        """The default retry wait; the exit hook ends it early."""
        self._wake.wait(seconds)

    def _ensure_thread(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._run, name="reincarn8-exporter", daemon=True)
            self._thread.start()

    def _ready(self) -> bool:
        if not self._queue or self._unauthorized:
            return False
        return (
            self._flush_wanted
            or self._closing
            or len(self._queue) >= self._config.max_batch_size
            or (self._due is not None and time.monotonic() >= self._due)
        )

    def _run(self) -> None:
        while True:
            with self._cond:
                while not self._ready():
                    if self._closed and not self._queue:
                        return
                    wait = None
                    if self._queue and self._due is not None:
                        wait = max(0.0, self._due - time.monotonic())
                    self._cond.wait(wait)
                remaining = len(self._queue)
                self._flush_wanted = False
                self._busy = True
            try:
                self._drain(remaining)
            except Exception as error:
                self._report("internal", "Unexpected error while sending spans", error)
            finally:
                with self._cond:
                    self._busy = False
                    self._due = (
                        time.monotonic() + self._config.flush_interval if self._queue else None
                    )
                    self._cond.notify_all()

    def _take_batch(self, max_count: int) -> list[_Queued]:
        with self._cond:
            size = _EMPTY_BODY_BYTES
            batch: list[_Queued] = []
            while len(batch) < max_count and self._queue:
                added = self._queue[0].bytes + (1 if batch else 0)
                if batch and size + added > self._config.max_batch_bytes:
                    break
                size += added
                taken = self._queue.popleft()
                self._queued_bytes -= taken.bytes
                batch.append(taken)
            if not self._queue:
                self._full_reported = False
            return batch

    def _drain(self, remaining: int) -> None:
        self._gave_up = None
        self._gave_up_counts = [0, 0]
        try:
            while remaining > 0 and not self._unauthorized:
                batch = self._take_batch(min(remaining, self._config.max_batch_size))
                if not batch:
                    return
                remaining -= len(batch)
                self._export(batch)
        finally:
            if self._gave_up is not None:
                failed, skipped = self._gave_up_counts
                attempts = self._gave_up_attempts
                tried = (
                    f"after {attempts} attempts"
                    if attempts > 1
                    else "in one attempt, as the send before it also failed"
                )
                more = f"; the {skipped} more span(s) of this send were dropped without being tried" if skipped else ""
                self._report(
                    "export_failed",
                    f"Could not send {failed} span(s) to {self._config.endpoint} {tried} ({self._gave_up}); they "
                    f"were dropped{more}. The next send tries one request before it retries again",
                )
                self._gave_up = None

    def _settle(self, exported: int = 0, dropped: int = 0) -> None:
        with self._cond:
            self._exported += exported
            self._dropped += dropped
            self._settled += exported + dropped
            self._cond.notify_all()

    def _export(self, batch: list[_Queued]) -> None:
        if self._unauthorized:
            self._settle(dropped=len(batch))
            return
        if self._gave_up is not None:
            # An earlier batch of this send used up its retries: the server is down or not answering.
            self._gave_up_counts[1] += len(batch)
            self._settle(dropped=len(batch))
            return
        attempts = 1 if self._unreachable else MAX_ATTEMPTS
        outcome = self._send(batch, attempts)
        kind, detail, tried = outcome.kind, outcome.detail, outcome.attempts
        if kind != "failed":
            self._unreachable = False  # the server answered
        if kind == "ok":
            self._settle(exported=len(batch))
        elif kind == "too_large":
            if len(batch) > 1:
                middle = (len(batch) + 1) // 2
                self._export(batch[:middle])
                self._export(batch[middle:])
                return
            self._settle(dropped=1)
            self._report(
                "span_too_large",
                "The server rejected a span as too large (413) and it was dropped; "
                "lower max_payload_bytes (now limiting each input, output and attributes)",
            )
        elif kind == "unauthorized":
            with self._cond:
                self._unauthorized = True
                lost = len(self._queue)
                self._queue.clear()
                self._queued_bytes = 0
                self._full_reported = False
            self._settle(dropped=len(batch) + lost)
            self._report(
                "unauthorized",
                "The server rejected the API key (401). Reincarn8 stops sending spans; "
                "check REINCARN8_API_KEY",
            )
        elif kind == "rejected":
            self._settle(dropped=len(batch))
            self._report(
                "export_rejected",
                f"The server rejected a batch of {len(batch)} span(s) with {detail}; they were dropped",
            )
        elif self._exiting:
            with self._cond:
                lost = len(self._queue)
                self._queue.clear()
                self._queued_bytes = 0
                self._full_reported = False
            count = len(batch) + lost
            hint = f". {_SHUTDOWN_HINT}" if self._waitable else ""
            self._settle(dropped=count)
            self._report(
                "export_failed",
                f"Could not send spans to {self._config.endpoint} as the process exited ({detail}); "
                f"the {count} span(s) still queued were dropped{hint}",
            )
        else:
            # Reported once, at the end of the drain, with the spans it then skips.
            self._settle(dropped=len(batch))
            self._gave_up = detail
            self._gave_up_counts[0] += len(batch)
            self._gave_up_attempts = tried
            self._unreachable = True

    def _send(self, batch: list[_Queued], attempts: int = MAX_ATTEMPTS) -> PostOutcome:
        text = _BODY_PREFIX + ",".join(span.json for span in batch) + _BODY_SUFFIX
        body = text.encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self._config.api_key}",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        }
        if len(body) > GZIP_THRESHOLD_BYTES:
            body = gzip.compress(body)
            headers["Content-Encoding"] = "gzip"
        outcome = post(
            self._transport, self._config.endpoint, headers, body, attempts, self._sleep, self._jitter,
            exiting=lambda: self._exiting,
            # shutdown() may wait on this for a minute: say why.
            on_starting=lambda problem: self._report(
                "server_unavailable",
                f"The server answered {problem}, so it may still be starting. The spans are kept, and "
                f"sending them is tried again for up to {STARTING_BUDGET_SECONDS:g} s",
            ),
        )
        self._waitable = outcome.waitable
        return outcome
