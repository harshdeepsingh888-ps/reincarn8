"""A served llm call that failed in the recording raises the provider SDK's own error class.

Frameworks and user code branch on the SDK's classes: Pydantic AI turns openai.APIStatusError into ModelHTTPError,
Agno retries on errors built from them, `except openai.RateLimitError` picks a fallback. A replay that raised a
plain RecordedCallError could take another path than the live run did. So for an openai or anthropic llm span,
the recorded error is rebuilt as an instance of a class that is both the SDK's (chosen by the recorded type name,
else by the recorded HTTP status, as the SDK's own status table does) and RecordedCallError, named exactly as
recorded, with the recorded message. The recording has no response body, headers or request id: body is None and
the headers are empty. When anything is missing (the SDK is not imported, the name is no SDK API error and there
is no status, the class cannot be built), the recorded error is raised as before.

Read against openai 3.76 / anthropic 2.25 (which use httpx2) and openai 2.54 / anthropic 0.73 (httpx). No SDK is
imported here: the SDK the wrapped client comes from is already in sys.modules."""

from __future__ import annotations

import inspect
import sys
from typing import Any

from ._replay_session import RecordedCallError
from ._serialize import http_status

#: The URL of the stand-in request a rebuilt error carries: no request was sent.
SERVED_URL = "https://replay.reincarn8.invalid/"


def _sdk(provider: Any) -> tuple[Any, Any] | None:
    """(the SDK's package, its _exceptions module) for a provider whose SDK is imported."""
    if provider not in ("openai", "anthropic"):
        return None
    package, exceptions = sys.modules.get(provider), sys.modules.get(f"{provider}._exceptions")
    if package is None or exceptions is None:
        return None
    return package, exceptions


def _api_class(exceptions: Any, value: Any) -> type | None:
    """value when it is one of the SDK's API status or connection error classes."""
    if not isinstance(value, type):
        return None
    bases = tuple(getattr(exceptions, name, None) for name in ("APIStatusError", "APIConnectionError"))
    bases = tuple(base for base in bases if isinstance(base, type))
    return value if bases and issubclass(value, bases) else None


def _class_status(cls: type) -> int | None:
    """The status a status error class stands for (openai's and anthropic's subclasses set status_code)."""
    return http_status(getattr(cls, "status_code", None))


def _by_status(exceptions: Any, status: int) -> type | None:
    """The SDK's class for an HTTP status, as its client maps it: the most general class of the SDK's own that
    stands for that status; else InternalServerError for 5xx; else APIStatusError."""
    status_error = getattr(exceptions, "APIStatusError", None)
    if not isinstance(status_error, type):
        return None
    found: list[type] = []
    for value in vars(exceptions).values():
        if (
            isinstance(value, type)
            and issubclass(value, status_error)
            and value.__module__ == exceptions.__name__
            and http_status(value.__dict__.get("status_code")) == status
        ):
            found.append(value)
    if found:
        return min(found, key=lambda cls: len(cls.__mro__))
    server = getattr(exceptions, "InternalServerError", None)
    if status >= 500 and isinstance(server, type) and issubclass(server, status_error):
        return server
    return status_error


def _choose(package: Any, exceptions: Any, name: Any, status: int | None) -> type | None:
    if isinstance(name, str) and name.isidentifier():
        for module in (package, exceptions):
            cls = _api_class(exceptions, getattr(module, name, None))
            if cls is not None:
                return cls
    return _by_status(exceptions, status) if status is not None else None


def _http(exceptions: Any) -> Any:
    """The HTTP library the SDK's errors are built from: httpx2 in recent releases, httpx before."""
    return getattr(exceptions, "httpx2", None) or getattr(exceptions, "httpx", None)


def _build(cls: type, name: str, exceptions: Any, message: str, status: int | None) -> BaseException | None:
    http = _http(exceptions)
    if http is None:
        return None
    # Named as recorded (a class found by status keeps the recorded name), so the replay records the same type.
    served = type(name, (cls, RecordedCallError), {"__module__": cls.__module__})
    request = http.Request("POST", SERVED_URL)
    status_error = getattr(exceptions, "APIStatusError", None)
    if isinstance(status_error, type) and issubclass(cls, status_error):
        status = status if status is not None else _class_status(cls)
        if status is None:
            return None
        return served(message, response=http.Response(status, request=request), body=None)
    # A connection error: APIConnectionError(*, message, request); APITimeoutError(request), with a fixed message.
    parameters = inspect.signature(cls.__init__).parameters
    if "message" in parameters:
        return served(message=message, request=request)
    return served(request)


def served_provider_error(provider: Any, error: BaseException, recorded: dict[str, Any] | None) -> BaseException:
    """The error a served llm call of provider raises: the SDK's class when it can be rebuilt, else error."""
    if not isinstance(error, RecordedCallError):
        return error
    try:
        sdk = _sdk(provider)
        if sdk is None:
            return error
        package, exceptions = sdk
        recorded = recorded if isinstance(recorded, dict) else {}
        status = http_status(recorded.get("status"))
        cls = _choose(package, exceptions, recorded.get("type"), status)
        if cls is None:
            return error
        message = str(error)
        name = recorded.get("type")
        built = _build(cls, name if isinstance(name, str) and name else cls.__name__, exceptions, message, status)
        if built is None:
            return error
        # The recorded message, whatever the class did with it (APITimeoutError keeps a fixed text), so the
        # replay's span re-records the error as it was.
        built.args = (message,)
        built.message = message  # type: ignore[attr-defined]
        built.recorded_type = error.recorded_type  # type: ignore[attr-defined]
        built.recorded_stack = error.recorded_stack  # type: ignore[attr-defined]
        # The status under both names RecordedCallError has: the recorded one, or for a recording without one,
        # the status the class stands for (RateLimitError: 429); None for a connection error.
        built.status = http_status(getattr(built, "status_code", None))  # type: ignore[attr-defined]
        return built
    except Exception:
        return error


__all__ = ["SERVED_URL", "served_provider_error"]
