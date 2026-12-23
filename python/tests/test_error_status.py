"""A failed API call's HTTP status is recorded on the span error and set again on the error a replay raises, so a
retry policy decides as it did live: a served 400 is not retried, a served 429 still is."""

from __future__ import annotations

import copy
from typing import Any

import pytest

from helpers import make_trace
from reincarn8 import RecordedCallError
from reincarn8._cassette import validate_cassette
from reincarn8._serialize import describe_error

NON_RETRYABLE = {400, 401, 402, 403, 404, 405, 406, 407, 409, 413}


class APIStatusError(Exception):
    """What openai's and anthropic's APIStatusError carry: status_code."""

    def __init__(self, status_code: int) -> None:
        super().__init__(f"{status_code} from the API")
        self.status_code = status_code


def with_retries(fn: Any, retries: int = 6) -> Any:
    """A retry policy that, like LangChain's and the provider clients', reads the error's HTTP status."""
    for attempt in range(retries + 1):
        try:
            return fn()
        except Exception as error:
            if getattr(error, "status_code", None) in NON_RETRYABLE or attempt == retries:
                raise
    raise AssertionError("unreachable")


def make_agent(r8: Any, status: int) -> tuple[Any, list[int]]:
    attempts: list[int] = []

    @r8.wrap(name="chat", kind="llm")
    def chat(prompt: str) -> str:
        attempts.append(1)
        if len(attempts) == 1:
            raise APIStatusError(status)
        return f"answer to {prompt}"

    @r8.trace("agent")
    def agent() -> Any:
        try:
            return with_retries(lambda: chat("question"))
        except Exception as error:
            return {"failed": getattr(error, "status_code", "no status")}

    return agent, attempts


def chat_spans(cassette: dict[str, Any]) -> list[dict[str, Any]]:
    return [span for span in cassette["spans"] if span["name"] == "chat"]


@pytest.mark.parametrize(
    ("error", "status"),
    [
        (APIStatusError(400), 400),
        (type("E", (Exception,), {"status": 503})(), 503),
        # google-genai's APIError: code is the HTTP status, status the text one.
        (type("APIError", (Exception,), {"code": 429, "status": "RESOURCE_EXHAUSTED"})(), 429),
    ],
)
def test_describe_error_keeps_the_status(error: Exception, status: int) -> None:
    assert describe_error(error)["status"] == status


@pytest.mark.parametrize("attribute", ["status_code", "status", "code"])
@pytest.mark.parametrize("status", [99, 600, 400.5, "400", True, None, -32600])
def test_describe_error_drops_anything_but_an_http_status(attribute: str, status: Any) -> None:
    error = Exception("x")
    setattr(error, attribute, status)
    assert "status" not in describe_error(error)
    assert "status" not in describe_error(Exception("plain"))


def test_a_recorded_400_replays_with_its_status_and_is_not_retried() -> None:
    r8, _ = make_trace()
    agent, attempts = make_agent(r8, 400)
    rec = r8.record(agent)
    assert rec.outcome.value == {"failed": 400}
    [failed] = chat_spans(rec.cassette)
    assert failed["error"]["status"] == 400

    attempts.clear()
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.ok, result.outcome.error
    assert result.outcome.value == {"failed": 400}
    assert attempts == []
    assert result.divergences == []


def test_a_recorded_429_is_still_retried_when_served() -> None:
    r8, _ = make_trace()
    agent, attempts = make_agent(r8, 429)
    rec = r8.record(agent)
    assert rec.outcome.value == "answer to question"
    assert [span.get("error", {}).get("status") for span in chat_spans(rec.cassette)] == [429, None]

    attempts.clear()
    result = r8.replay(agent, cassette=rec.cassette)
    assert result.outcome.value == "answer to question"
    assert attempts == []
    assert result.divergences == []


def test_the_replayed_error_carries_status_code_and_status() -> None:
    from reincarn8._replay_session import replayed_error

    error = replayed_error({"type": "BadRequestError", "message": "bad", "status": 400})
    assert isinstance(error, RecordedCallError)
    assert (error.status_code, error.status) == (400, 400)
    old = replayed_error({"type": "BadRequestError", "message": "bad"})
    assert (old.status_code, old.status) == (None, None)


def test_a_cassette_without_a_status_replays_as_before() -> None:
    r8, _ = make_trace()
    agent, attempts = make_agent(r8, 400)
    rec = r8.record(agent)
    old = copy.deepcopy(rec.cassette)
    for span in old["spans"]:
        if span.get("error"):
            span["error"].pop("status", None)
    attempts.clear()
    result = r8.replay(agent, cassette=old, on_divergence="live")
    # Without its status the served error is retried, and the retry has no recorded counterpart.
    assert result.divergences
    assert attempts


@pytest.mark.parametrize(("status", "kept"), [(400, True), (599, True), (99, False), (600, False), ("400", False),
                                              (400.0, False), (True, False), (None, False)])
def test_the_cassette_parser_keeps_only_an_http_status(status: Any, kept: bool) -> None:
    r8, _ = make_trace()
    agent, _ = make_agent(r8, 400)
    raw = copy.deepcopy(r8.record(agent).cassette)
    for span in raw["spans"]:
        if span.get("error"):
            span["error"]["status"] = status
    [failed] = chat_spans(validate_cassette(raw))
    assert ("status" in failed["error"]) is kept
