"""A served llm call that failed in the recording raises the provider SDK's own error class, which is also a
RecordedCallError, named as recorded, with the recorded message and status; the replay's span re-records the error
as the recording had it. Without the SDK, or a class to build, the recorded error is raised as before.

The first tests use stand-ins for an SDK's _exceptions module (openai's and anthropic's constructor signatures), so
they run without openai or anthropic; the rest record and replay real clients over a mock transport."""

from __future__ import annotations

import sys
import types
from typing import Any

import httpx
import pytest

from helpers import make_trace
from reincarn8 import RecordedCallError
from reincarn8._replay_session import replayed_error
from reincarn8._served_errors import served_provider_error

# -- a stand-in SDK -------------------------------------------------------------------------------------------------


def stand_in_sdk() -> tuple[types.ModuleType, types.ModuleType]:
    """A package and its _exceptions module, with openai's error constructors."""
    exceptions = types.ModuleType("fakesdk._exceptions")
    exceptions.httpx = httpx  # type: ignore[attr-defined]

    class FakeError(Exception):
        pass

    class APIError(FakeError):
        def __init__(self, message: str, request: httpx.Request, *, body: object | None) -> None:
            super().__init__(message)
            self.request = request
            self.message = message
            self.body = body

    class APIStatusError(APIError):
        def __init__(self, message: str, *, response: httpx.Response, body: object | None) -> None:
            super().__init__(message, response.request, body=body)
            self.response = response
            self.status_code = response.status_code

    class APIConnectionError(APIError):
        def __init__(self, *, message: str = "Connection error.", request: httpx.Request) -> None:
            super().__init__(message, request, body=None)

    class APITimeoutError(APIConnectionError):
        def __init__(self, request: httpx.Request) -> None:
            super().__init__(message="Request timed out.", request=request)

    class RateLimitError(APIStatusError):
        status_code = 429

    class InternalServerError(APIStatusError):
        pass

    class OverloadedError(InternalServerError):
        status_code = 529

    class Helper:
        """Not an error class: a name that must not be picked."""

    for cls in (FakeError, APIError, APIStatusError, APIConnectionError, APITimeoutError, RateLimitError,
                InternalServerError, OverloadedError, Helper):
        cls.__module__ = exceptions.__name__
        setattr(exceptions, cls.__name__, cls)
    package = types.ModuleType("fakesdk")
    for name in ("APIError", "APIStatusError", "APIConnectionError", "APITimeoutError", "RateLimitError",
                 "InternalServerError", "Helper"):
        setattr(package, name, getattr(exceptions, name))
    # OverloadedError only in _exceptions, as in anthropic 0.73.
    return package, exceptions


@pytest.fixture()
def sdk(monkeypatch: pytest.MonkeyPatch) -> types.ModuleType:
    package, exceptions = stand_in_sdk()
    monkeypatch.setitem(sys.modules, "openai", package)
    monkeypatch.setitem(sys.modules, "openai._exceptions", exceptions)
    return exceptions


def serve(recorded: dict[str, Any], provider: str = "openai") -> BaseException:
    return served_provider_error(provider, replayed_error(recorded), recorded)


@pytest.mark.parametrize(
    ("recorded", "name", "status"),
    [
        ({"type": "RateLimitError", "message": "Error code: 429 - slow down", "status": 429}, "RateLimitError", 429),
        # By name, from _exceptions when the package does not export it.
        ({"type": "OverloadedError", "message": "529 overloaded", "status": 529}, "OverloadedError", 529),
        # A recording without a status: the class's own.
        ({"type": "RateLimitError", "message": "slow down"}, "RateLimitError", 429),
        ({"type": "InternalServerError", "message": "boom", "status": 503}, "InternalServerError", 503),
    ],
)
def test_a_status_error_is_rebuilt_as_the_sdk_class(sdk: Any, recorded: dict[str, Any], name: str,
                                                    status: int) -> None:
    error = serve(recorded)
    assert isinstance(error, getattr(sdk, name)) and isinstance(error, sdk.APIError)
    assert isinstance(error, RecordedCallError)
    assert type(error).__name__ == name and str(error) == recorded["message"]
    assert error.message == recorded["message"]  # type: ignore[attr-defined]
    assert error.status_code == status and error.status == status  # type: ignore[attr-defined]
    assert error.response.status_code == status and error.body is None  # type: ignore[attr-defined]
    assert error.recorded_type == name


@pytest.mark.parametrize(
    ("status", "name"),
    [(429, "RateLimitError"), (529, "OverloadedError"), (503, "InternalServerError"), (418, "APIStatusError")],
)
def test_an_unknown_name_with_a_status_takes_the_sdk_s_class_for_the_status(sdk: Any, status: int,
                                                                            name: str) -> None:
    error = serve({"type": "WrappedError", "message": "failed", "status": status})
    assert isinstance(error, getattr(sdk, name)) and isinstance(error, RecordedCallError)
    # Named as recorded: the replay records the type the recording had.
    assert type(error).__name__ == "WrappedError" and str(error) == "failed"
    assert error.status_code == status  # type: ignore[attr-defined]


@pytest.mark.parametrize("name", ["APIConnectionError", "APITimeoutError"])
def test_a_connection_error_keeps_the_recorded_message(sdk: Any, name: str) -> None:
    error = serve({"type": name, "message": "Connection refused by the proxy"})
    assert isinstance(error, getattr(sdk, name)) and isinstance(error, RecordedCallError)
    # APITimeoutError has a fixed message of its own; the recorded one wins.
    assert str(error) == "Connection refused by the proxy" and error.args == ("Connection refused by the proxy",)
    assert error.status_code is None and error.status is None  # type: ignore[attr-defined]


@pytest.mark.parametrize(
    "recorded",
    [
        {"type": "Helper", "message": "not an error class"},
        {"type": "FakeError", "message": "the SDK's base, no API error"},
        {"type": "InternalServerError", "message": "no status, and the class has none"},
        {"type": "WrappedError", "message": "no status"},
        {"message": "no type"},
    ],
)
def test_without_a_class_to_build_the_recorded_error_is_raised(sdk: Any, recorded: dict[str, Any]) -> None:
    error = serve(recorded)
    assert not isinstance(error, sdk.APIError) and isinstance(error, RecordedCallError)


def test_another_provider_or_no_sdk_keeps_the_recorded_error(sdk: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    recorded = {"type": "RateLimitError", "message": "slow down", "status": 429}
    assert not isinstance(serve(recorded, provider="mistral"), sdk.APIError)
    monkeypatch.delitem(sys.modules, "openai._exceptions")
    assert type(serve(recorded)).__bases__ == (RecordedCallError,)


def test_an_error_that_is_not_recorded_is_returned_as_is(sdk: Any) -> None:
    refused = RuntimeError("replay refused")
    assert served_provider_error("openai", refused, {"type": "RateLimitError", "status": 429}) is refused


def test_recorded_call_error_s_new_arguments_are_optional() -> None:
    error = RecordedCallError("boom")
    assert (error.recorded_type, error.recorded_stack, error.status_code, str(error)) == ("Error", None, None, "boom")


# -- real clients ----------------------------------------------------------------------------------------------------

OPENAI_ASK: dict[str, Any] = {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}]}
ANTHROPIC_ASK: dict[str, Any] = {"model": "claude-sonnet-4-5", "max_tokens": 64,
                                 "messages": [{"role": "user", "content": "hi"}]}


def fail_with(mock: Any, status: int | None, body: dict[str, Any] | None = None) -> None:
    """Queues a failed reply: an HTTP error status, or (status None) a connection that fails."""
    if status is None:
        def refuse() -> Any:
            raise mock.http.ConnectError("Connection refused")

        mock.replies.append(refuse)
    else:
        mock.json(body or {"error": {"message": "failed", "type": "error"}}, status=status)


def record_and_replay_failure(provider: str, status: int | None) -> tuple[BaseException, BaseException, dict, dict]:
    """Records a call that fails live, then replays it fully offline: (live error, served error, the recorded llm
    span, the replay's llm span)."""
    sdk = pytest.importorskip(provider)
    from llm_helpers import MockLlm
    from reincarn8 import wrap_anthropic, wrap_openai

    wrap = wrap_openai if provider == "openai" else wrap_anthropic
    ask = OPENAI_ASK if provider == "openai" else ANTHROPIC_ASK

    def call(client: Any) -> Any:
        if provider == "openai":
            return client.chat.completions.create(**ask)
        return client.messages.create(**ask)

    r8, transport = make_trace()
    recording = MockLlm(provider)
    fail_with(recording, status)
    client = wrap(recording.client(), reincarn8=r8)
    rec = r8.record(r8.trace("agent")(lambda: call(client)))
    assert not rec.outcome.ok and isinstance(rec.outcome.error, sdk.APIError)

    offline = MockLlm(provider)
    client = wrap(offline.client(), reincarn8=r8)
    result = r8.replay(r8.trace("agent")(lambda: call(client)), cassette=rec.cassette)
    assert offline.requests == []
    assert not result.outcome.ok
    assert r8.flush(5)
    recorded = next(span for span in rec.cassette["spans"] if span["kind"] == "llm")
    replayed = next(span for span in transport.spans
                    if span["traceId"] == result.trace_id and span["kind"] == "llm")
    return rec.outcome.error, result.outcome.error, recorded, replayed


@pytest.mark.parametrize(
    ("provider", "status"),
    [("openai", 429), ("openai", 500), ("openai", 503), ("openai", 400), ("openai", None),
     ("anthropic", 429), ("anthropic", 529), ("anthropic", 400), ("anthropic", None)],
)
def test_a_served_provider_error_has_the_class_and_text_the_live_one_had(provider: str, status: int | None) -> None:
    live, served, recorded, replayed = record_and_replay_failure(provider, status)
    assert type(served).__name__ == type(live).__name__
    assert all(isinstance(served, base) for base in type(live).__mro__ if base is not object)
    assert isinstance(served, RecordedCallError)
    assert str(served) == str(live)
    assert getattr(served, "status_code", None) == getattr(live, "status_code", None)
    # The replay's span records the error as the recording had it, so a diff shows no change.
    for key in ("type", "message", "status"):
        assert replayed["error"].get(key) == recorded["error"].get(key), key


def test_except_rate_limit_error_catches_a_served_rate_limit() -> None:
    openai = pytest.importorskip("openai")
    _live, served, _recorded, _replayed = record_and_replay_failure("openai", 429)
    with pytest.raises(openai.RateLimitError):
        raise served


# -- is_replayed_error ------------------------------------------------------------------------------------------------


def test_is_replayed_error_is_true_for_a_served_recorded_failure(sdk: Any) -> None:
    from reincarn8 import is_replayed_error

    assert is_replayed_error(replayed_error({"type": "Error", "message": "boom"}))
    # A built-in recorded type: also a ValueError, still replayed.
    builtin = replayed_error({"type": "ValueError", "message": "bad"})
    assert isinstance(builtin, ValueError) and is_replayed_error(builtin)
    # The SDK's own class, rebuilt for a served llm call.
    rebuilt = serve({"type": "RateLimitError", "message": "slow down", "status": 429})
    assert type(rebuilt).__name__ == "RateLimitError" and is_replayed_error(rebuilt)


def test_is_replayed_error_is_true_for_a_real_sdk_class_served_by_a_replay() -> None:
    from reincarn8 import is_replayed_error

    live, served, _recorded, _replayed = record_and_replay_failure("openai", 429)
    assert is_replayed_error(served)
    assert not is_replayed_error(live)


def test_is_replayed_error_is_false_for_the_replay_s_own_errors_and_anything_else() -> None:
    from reincarn8 import (
        Divergence,
        ReplayBlockedError,
        ReplayDivergenceError,
        ReplaySetupError,
        is_replayed_error,
    )

    divergence = Divergence(kind="input_mismatch", name="chat", span_kind="llm", region="before", message="changed")
    for error in (
        ReplayDivergenceError(divergence),
        ReplayBlockedError("send_email"),
        ReplaySetupError("invalid_options", "bad options"),
        ValueError("mine"),
        KeyboardInterrupt(),
    ):
        assert not is_replayed_error(error), type(error).__name__
    # Not an exception: the class itself carries the marker, a plain object can claim it.
    assert not is_replayed_error(RecordedCallError)
    assert not is_replayed_error(types.SimpleNamespace(reincarn8_replayed=True))
    assert not is_replayed_error(None)
    # Only True itself counts.
    claims = ValueError("x")
    claims.reincarn8_replayed = "yes"  # type: ignore[attr-defined]
    assert not is_replayed_error(claims)


def test_is_replayed_error_is_false_when_attribute_lookup_raises() -> None:
    from reincarn8 import is_replayed_error

    class Hostile(Exception):
        def __getattribute__(self, name: str) -> Any:
            raise RuntimeError(f"no {name}")

    class HostileGetattr(Exception):
        def __getattr__(self, name: str) -> Any:
            raise RuntimeError(f"no {name}")

    assert not is_replayed_error(Hostile())
    assert not is_replayed_error(HostileGetattr())
