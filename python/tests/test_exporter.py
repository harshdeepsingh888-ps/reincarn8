from __future__ import annotations

import gzip

import pytest

from helpers import FakeTransport, make_trace
from reincarn8 import SDK_VERSION, Response
from reincarn8._exporter import STARTING_BUDGET_SECONDS, Exporter, ExporterConfig, Stats, parse_retry_after
from reincarn8._json import dumps


def config(**overrides) -> ExporterConfig:
    values = dict(
        endpoint="http://x/v1/spans", api_key="k", max_queue_size=100, max_batch_size=10,
        max_batch_bytes=4 * 1024 * 1024, flush_interval=3600.0,
    )
    values.update(overrides)
    return ExporterConfig(**values)


def span(name: str, size: int = 10) -> dict:
    return {"name": name, "pad": "x" * size}


def test_headers_and_gzip_above_16_kib() -> None:
    transport = FakeTransport()
    exporter = Exporter(config(), lambda *a: None, transport)
    exporter.enqueue(span("small"))
    assert exporter.flush(5)
    exporter.enqueue(span("big", 20_000))
    assert exporter.flush(5)
    first, second = transport.requests
    assert first["headers"]["Authorization"] == "Bearer k"
    assert first["headers"]["User-Agent"] == f"reincarn8-sdk-python/{SDK_VERSION}"
    assert "Content-Encoding" not in first["headers"]
    assert first["text"] == '{"spans":[{"name":"small","pad":"xxxxxxxxxx"}]}'
    assert second["headers"]["Content-Encoding"] == "gzip"
    assert gzip.decompress(second["body"]).startswith(b'{"spans":[{"name":"big"')


def test_batches_by_count_and_bytes() -> None:
    transport = FakeTransport()
    exporter = Exporter(config(max_batch_size=3, max_batch_bytes=1024), lambda *a: None, transport)
    for index in range(7):
        exporter.enqueue(span(str(index), 400))
    assert exporter.flush(5)
    assert [len(r["text"]) < 1024 + 500 for r in transport.requests]
    assert sum(r["text"].count('"name"') for r in transport.requests) == 7
    assert exporter.stats().exported_spans == 7


def test_retries_honour_retry_after_then_succeed() -> None:
    sleeps = []
    transport = FakeTransport(
        lambda n: Response(429, {"Retry-After": "7"}, "") if n == 1 else Response(503, {}, "")
        if n == 2 else Response(200, {}, "")
    )
    exporter = Exporter(config(), lambda *a: None, transport, sleep=sleeps.append, jitter=lambda: 0.0)
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert sleeps == [7.0, 1.0]
    assert exporter.stats().exported_spans == 1


def test_a_burst_over_the_servers_rate_limit_loses_no_span() -> None:
    # The server's ingest limit: a bucket of 3 that refills one a second, and a
    # 429 with Retry-After for the wait, as Reincarn8 answers it.
    clock = {"now": 0.0, "tokens": 3.0, "at": 0.0}

    def answer(_n: int) -> Response:
        clock["tokens"] = min(3.0, clock["tokens"] + (clock["now"] - clock["at"]))
        clock["at"] = clock["now"]
        if clock["tokens"] >= 1:
            clock["tokens"] -= 1
            return Response(200, {}, "{}")
        body = '{"error":{"code":"RATE_LIMITED","message":"This API key sent more than 3 span exports ' \
            '(POST /v1/spans and /otlp/v1/traces together) a minute; retry in 1 s"}}'
        return Response(429, {"Retry-After": "1"}, body)

    def sleep(seconds: float) -> None:
        clock["now"] += seconds

    problems = []
    transport = FakeTransport(answer)
    exporter = Exporter(config(max_batch_size=1), lambda t, m, e=None: problems.append(m), transport,
                        sleep=sleep, jitter=lambda: 0.0)
    for index in range(6):
        exporter.enqueue(span(str(index)))
    assert exporter.flush(5)
    assert problems == []
    assert exporter.stats().exported_spans == 6
    assert exporter.stats().dropped_spans == 0
    assert sum(1 for r in transport.requests if '"name"' in r["text"]) == 9  # 6 sent, 3 of them twice
    assert clock["now"] == 3.0


def test_gives_up_after_three_attempts() -> None:
    problems = []
    transport = FakeTransport(lambda n: Response(500, {}, ""))
    exporter = Exporter(config(), lambda t, m, e=None: problems.append(t), transport, sleep=lambda s: None)
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert len(transport.requests) == 3
    assert problems == ["export_failed"]
    assert exporter.stats().dropped_spans == 1


@pytest.mark.parametrize("status", [502, 503, 504])
def test_while_the_server_starts_the_batch_is_kept_and_sent_once_it_answers_with_one_report(status: int) -> None:
    problems = []
    sleeps = []
    transport = FakeTransport(lambda n: Response(status if n <= 8 else 200, {}, "<html>starting</html>"))
    exporter = Exporter(config(), lambda t, m, e=None: problems.append((t, m)), transport, sleep=sleeps.append)
    exporter.enqueue(span("kept"))
    assert exporter.shutdown(5)
    assert len(transport.requests) == 9
    assert exporter.stats() == Stats(queued_spans=0, exported_spans=1, dropped_spans=0)
    assert max(sleeps) <= 5  # a host may only wake for requests that come close together
    assert [t for t, _m in problems] == ["server_unavailable"]
    assert problems[0][1].startswith(f"The server answered HTTP {status}, so it may still be starting. ")
    assert problems[0][1].endswith("for up to 60 s")


def test_a_server_that_does_not_start_within_a_minute_the_batch_is_dropped_and_the_next_one_is_tried_once() -> None:
    problems = []
    sleeps = []
    transport = FakeTransport(lambda n: Response(502, {}, ""))
    exporter = Exporter(config(), lambda t, m, e=None: problems.append((t, m)), transport, sleep=sleeps.append)
    exporter.enqueue(span("lost"))
    assert exporter.flush(5)
    # A little over is rounding: where the clock stands still during a request, the sleeps add up to all of it.
    assert STARTING_BUDGET_SECONDS - 1 < sum(sleeps) < STARTING_BUDGET_SECONDS + 0.001
    tries = len(transport.requests)
    assert [t for t, _m in problems] == ["server_unavailable", "export_failed"]
    assert f"after {tries} attempts (HTTP 502)" in problems[1][1]

    exporter.enqueue(span("next"))
    assert exporter.flush(5)
    assert len(transport.requests) == tries + 1
    assert [t for t, _m in problems] == ["server_unavailable", "export_failed", "export_failed"]


def test_once_a_host_has_said_502_other_failures_count_as_starting_too() -> None:
    answers = [502, None, 500, None, None, 200]

    def transport(url, headers, body):
        status = answers.pop(0)
        if status is None:
            raise TimeoutError("timed out")
        return Response(status, {}, "")

    exporter = Exporter(config(), lambda *a: None, transport, sleep=lambda _s: None)
    exporter.enqueue(span("kept"))
    assert exporter.flush(5)
    assert answers == [] and exporter.stats().exported_spans == 1


def test_a_retry_after_past_the_minute_is_cut_to_it() -> None:
    sleeps = []
    transport = FakeTransport(lambda n: Response(503, {"Retry-After": "25"}, ""))
    exporter = Exporter(config(), lambda *a: None, transport, sleep=sleeps.append)
    exporter.enqueue(span("lost"))
    assert exporter.flush(5)
    assert sleeps[:2] == [25.0, 25.0] and 9 < sleeps[2] <= 10
    assert len(transport.requests) == 4


@pytest.mark.parametrize("answer, hinted", [(502, True), ("timeout", True), (500, False), ("refused", False)])
def test_at_exit_a_server_that_is_starting_is_tried_once_and_the_message_says_to_call_shutdown(answer, hinted) -> None:
    problems = []

    def transport(url, headers, body):
        if answer == "timeout":
            raise TimeoutError("timed out")
        if answer == "refused":
            raise ConnectionRefusedError("refused")
        return Response(answer, {}, "")

    exporter = Exporter(config(), lambda t, m, e=None: problems.append((t, m)), transport, sleep=lambda _s: None)
    exporter.enqueue(span("lost"))
    assert exporter.shutdown(5, exiting=True)
    assert [t for t, _m in problems] == ["export_failed"]
    assert ("Call shutdown() at the end of your program" in problems[0][1]) is hinted


def test_at_exit_a_request_still_without_an_answer_is_reported_not_lost_in_silence() -> None:
    import threading

    problems = []
    answer = threading.Event()

    def held(url, headers, body):
        answer.wait(5)
        return Response(200, {}, "")

    exporter = Exporter(config(), lambda t, m, e=None: problems.append((t, m)), held)
    exporter.enqueue(span("a"))
    exporter.enqueue(span("b"))
    try:
        assert not exporter.shutdown(0.05, exiting=True)
    finally:
        answer.set()
    assert [t for t, _m in problems] == ["export_failed"]
    assert problems[0][1].startswith("The process exited before http://x/v1/spans answered: 2 span(s) were not sent. ")


def test_network_errors_are_retried() -> None:
    calls = []

    def transport(url, headers, body):
        calls.append(1)
        if len(calls) < 3:
            raise ConnectionError("refused")
        return Response(200, {}, "")

    exporter = Exporter(config(), lambda *a: None, transport, sleep=lambda s: None)
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert exporter.stats().exported_spans == 1


def test_401_stops_all_sending() -> None:
    problems = []
    transport = FakeTransport(lambda n: Response(401, {}, ""))
    exporter = Exporter(config(), lambda t, m, e=None: problems.append(t), transport)
    exporter.enqueue(span("a"))
    exporter.enqueue(span("b"))
    assert exporter.flush(5)
    exporter.enqueue(span("c"))
    assert exporter.flush(5)
    assert len(transport.requests) == 1
    assert problems == ["unauthorized"]
    assert exporter.stats().dropped_spans == 3


def test_413_splits_the_batch_until_one_span_is_dropped() -> None:
    problems = []

    def respond(n: int) -> Response:
        return Response(200, {}, "")

    sent = []

    def transport(url, headers, body):
        text = body.decode()
        sent.append(text.count('"name"'))
        return Response(413, {}, "") if "huge" in text else Response(200, {}, "")

    exporter = Exporter(config(), lambda t, m, e=None: problems.append(t), transport)
    for name in ("a", "b", "huge", "d"):
        exporter.enqueue(span(name))
    assert exporter.flush(5)
    assert sent[0] == 4
    assert exporter.stats().exported_spans == 3 and exporter.stats().dropped_spans == 1
    assert problems == ["span_too_large"]


def test_rejected_batches_are_dropped() -> None:
    problems = []
    exporter = Exporter(
        config(), lambda t, m, e=None: problems.append(m), FakeTransport(lambda n: Response(400, {}, "bad"))
    )
    exporter.enqueue(span("a"))
    assert exporter.flush(5)
    assert "HTTP 400: bad" in problems[0]


def test_queue_full_drops_the_oldest_spans_and_reports_once_per_episode() -> None:
    problems = []
    transport = FakeTransport()
    exporter = Exporter(config(max_queue_size=2), lambda t, m, e=None: problems.append((t, m)), transport)
    start_thread = exporter._ensure_thread
    exporter._ensure_thread = lambda: None  # keep spans queued
    for name in "abcd":
        exporter.enqueue(span(name))
    assert exporter.stats().queued_spans == 2 and exporter.stats().dropped_spans == 2
    assert [t for t, _m in problems] == ["queue_full"]
    assert "oldest" in problems[0][1]
    # The dropped spans count as settled, so flush() still returns.
    exporter._ensure_thread = start_thread
    assert exporter.flush(5)
    assert [s["name"] for s in transport.spans] == ["c", "d"]
    # The queue emptied: the next overflow is a new episode, reported again.
    exporter._ensure_thread = lambda: None
    for name in "efg":
        exporter.enqueue(span(name))
    assert [t for t, _m in problems] == ["queue_full", "queue_full"]


def test_at_exit_each_batch_is_tried_once_and_the_rest_dropped() -> None:
    problems = []
    attempts = []

    def refuse(url, headers, body):
        attempts.append(body)
        raise ConnectionRefusedError("refused")

    exporter = Exporter(
        config(max_batch_size=10), lambda t, m, e=None: problems.append((t, m)), refuse,
        sleep=lambda _s: (_ for _ in ()).throw(AssertionError("no retry wait at exit")),
    )
    exporter._ensure_thread = lambda: None
    for index in range(35):
        exporter.enqueue(span(str(index)))
    exporter._ensure_thread = Exporter._ensure_thread.__get__(exporter)
    assert exporter.shutdown(5, exiting=True)
    assert len(attempts) == 1
    assert exporter.stats().dropped_spans == 35 and exporter.stats().queued_spans == 0
    assert [t for t, _m in problems] == ["export_failed"]
    assert "as the process exited" in problems[0][1] and "35 span(s)" in problems[0][1]


def test_the_exit_hook_ends_a_retry_wait_early() -> None:
    import threading
    import time

    attempts = []
    waiting = threading.Event()

    def refuse(url, headers, body):
        attempts.append(time.monotonic())
        if len(attempts) == 1:
            waiting.set()
        raise ConnectionRefusedError("refused")

    exporter = Exporter(config(), lambda *a: None, refuse, jitter=lambda: 1.0)
    exporter.enqueue(span("a"))
    exporter.flush(0)
    assert waiting.wait(5)
    started = time.monotonic()
    assert exporter.shutdown(5, exiting=True)
    # Without the wake-up this waited out a 1 s backoff, then a 2 s one.
    assert time.monotonic() - started < 0.5
    assert len(attempts) == 2
    assert exporter.stats().dropped_spans == 1


def test_a_plain_shutdown_still_retries() -> None:
    sleeps = []
    transport = FakeTransport(lambda n: Response(503, {}, "") if n < 3 else Response(200, {}, ""))
    exporter = Exporter(config(), lambda *a: None, transport, sleep=sleeps.append, jitter=lambda: 0.0)
    exporter.enqueue(span("a"))
    assert exporter.shutdown(5)
    assert len(sleeps) == 2 and exporter.stats().exported_spans == 1


def test_flush_interval_sends_without_flush() -> None:
    transport = FakeTransport()
    exporter = Exporter(config(flush_interval=0.05), lambda *a: None, transport)
    exporter.enqueue(span("a"))
    import time

    deadline = time.monotonic() + 5
    while not transport.requests and time.monotonic() < deadline:
        time.sleep(0.01)
    assert transport.requests


def test_parse_retry_after() -> None:
    assert parse_retry_after("3", 0) == 3.0
    assert parse_retry_after("120", 0) == 30.0
    assert parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT", 1445412470.0) == 10.0
    assert parse_retry_after("soon", 0) is None
    assert parse_retry_after(None, 0) is None


def test_spans_after_shutdown_are_dropped() -> None:
    r8, _transport = make_trace()
    r8.shutdown(5)
    exporter = r8.tracer.exporter
    exporter.enqueue(span("late"))
    assert exporter.stats().dropped_spans == 1


def test_once_a_batch_uses_up_its_retries_the_rest_of_that_send_is_dropped_untried_with_one_report() -> None:
    # A server that does not answer: 40 spans in batches of 10 used to cost 4 batches x 3 attempts.
    problems = []
    attempts = []
    sleeps = []

    def stall(url, headers, body):
        attempts.append(body)
        raise TimeoutError("timed out")

    exporter = Exporter(
        config(max_batch_size=10), lambda t, m, e=None: problems.append((t, m)), stall, sleep=sleeps.append
    )
    exporter._ensure_thread = lambda: None  # queue them all before the send starts
    for index in range(40):
        exporter.enqueue(span(str(index)))
    exporter._ensure_thread = Exporter._ensure_thread.__get__(exporter)
    assert exporter.flush(5)
    assert len(attempts) == 3 and len(sleeps) == 2  # one batch's attempts and retry waits, no more
    assert exporter.stats() == Stats(queued_spans=0, exported_spans=0, dropped_spans=40)
    assert [t for t, _m in problems] == ["export_failed"]
    message = problems[0][1]
    assert "Could not send 10 span(s)" in message and "after 3 attempts (no response within 10 s)" in message
    assert "the 30 more span(s) of this send were dropped without being tried" in message


def test_after_a_failed_send_the_next_one_tries_again() -> None:
    problems = []
    up = {"value": False}
    transport = FakeTransport()

    def server(url, headers, body):
        if not up["value"]:
            raise ConnectionRefusedError("refused")
        return transport(url, headers, body)

    exporter = Exporter(
        config(max_batch_size=10), lambda t, m, e=None: problems.append(t), server, sleep=lambda _s: None
    )
    exporter._ensure_thread = lambda: None  # queue them all before the send starts, so they are one send
    for index in range(25):
        exporter.enqueue(span(f"a{index}"))
    exporter._ensure_thread = Exporter._ensure_thread.__get__(exporter)
    assert exporter.flush(5)
    assert exporter.stats().dropped_spans == 25 and problems == ["export_failed"]

    up["value"] = True
    for index in range(25):
        exporter.enqueue(span(f"b{index}"))
    assert exporter.flush(5)
    assert exporter.stats().exported_spans == 25
    assert [s["name"] for s in transport.spans] == [f"b{index}" for index in range(25)]


def test_the_queue_is_bounded_in_bytes_too_dropping_the_oldest() -> None:
    problems = []
    transport = FakeTransport()
    one = len(dumps(span("0", 1000)).encode("utf-8"))
    exporter = Exporter(
        config(max_queue_size=1000, max_queue_bytes=3 * one), lambda t, m, e=None: problems.append((t, m)), transport
    )
    exporter._ensure_thread = lambda: None  # keep spans queued
    for index in range(5):
        exporter.enqueue(span(str(index), 1000))
    assert exporter.stats() == Stats(queued_spans=3, exported_spans=0, dropped_spans=2)
    assert exporter._queued_bytes == 3 * one
    assert [t for t, _m in problems] == ["queue_full"] and f"{3 * one} bytes" in problems[0][1]
    # A span larger than the whole bound is still queued, alone: the newest is always kept.
    exporter.enqueue(span("big", 10 * one))
    assert exporter.stats().queued_spans == 1
    exporter._ensure_thread = Exporter._ensure_thread.__get__(exporter)
    assert exporter.flush(5)
    assert [s["name"] for s in transport.spans] == ["big"]
    assert exporter._queued_bytes == 0


def test_max_queue_bytes_is_an_option_with_a_64_mib_default() -> None:
    r8, _ = make_trace()
    assert r8._tracer.exporter._config.max_queue_bytes == 64 * 1024 * 1024
    r8, _ = make_trace(max_queue_bytes=5000)
    assert r8._tracer.exporter._config.max_queue_bytes == 5000


def test_after_a_send_gave_up_the_next_one_tries_once_and_full_retries_resume_when_the_server_answers() -> None:
    problems = []
    attempts = []
    state = {"up": False, "fail_next": 0}
    transport = FakeTransport()

    exporter: Exporter

    def server(url, headers, body):
        attempts.append(body)
        if len(attempts) == 1:
            # Spans that arrive while the first send runs: after its snapshot, so the next send takes them.
            for index in range(15):
                exporter.enqueue(span(f"late{index}"))
        if not state["up"]:
            raise TimeoutError("timed out")
        if state["fail_next"]:
            state["fail_next"] -= 1
            return Response(503, {}, "")
        return transport(url, headers, body)

    exporter = Exporter(
        config(max_batch_size=10), lambda t, m, e=None: problems.append((t, m)), server, sleep=lambda _s: None
    )
    exporter._ensure_thread = lambda: None
    for index in range(40):
        exporter.enqueue(span(str(index)))
    exporter._ensure_thread = Exporter._ensure_thread.__get__(exporter)
    assert exporter.flush(5)  # the first send: one batch's 3 attempts, the other 30 spans untried
    assert exporter.flush(5)  # the late spans: one attempt, then given up at once
    assert len(attempts) == 3 + 1
    assert exporter.stats() == Stats(queued_spans=0, exported_spans=0, dropped_spans=55)
    assert [t for t, _m in problems] == ["export_failed", "export_failed"]
    assert "after 3 attempts" in problems[0][1] and "the 30 more span(s)" in problems[0][1]
    assert "in one attempt, as the send before it also failed" in problems[1][1]
    assert "the 5 more span(s)" in problems[1][1]

    # The server is back: the first batch's single attempt succeeds, and the next batch gets its retries again.
    state["up"] = True
    exporter._ensure_thread = lambda: None
    for index in range(20):
        exporter.enqueue(span(f"back{index}"))
    exporter._ensure_thread = Exporter._ensure_thread.__get__(exporter)
    first_attempt = len(attempts)

    def fail_second_batch_once(url, headers, body):
        if len(attempts) == first_attempt + 1:  # the second batch's first try
            state["fail_next"] = 1
        return server(url, headers, body)

    exporter._transport = fail_second_batch_once
    assert exporter.flush(5)
    assert len(attempts) - first_attempt == 1 + 2  # one try for batch 1; batch 2 retried after a 503
    assert exporter.stats().exported_spans == 20 and len(problems) == 2
    assert [s["name"] for s in transport.spans] == [f"back{index}" for index in range(20)]
