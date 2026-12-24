"""`python -m reincarn8 doctor`: what's wrong with this setup, one line per check. The text is _doctor_messages.py's
(the shared contract); this module runs the checks.

The API key is read to check it, and sent only to GET /v1/pricing, never over plain http to another machine unless
--allow-insecure is given. No line holds any part of it.
"""

from __future__ import annotations

import json
import os
import platform
import socket
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping, Sequence

from . import _doctor_messages as m
from ._dotenv import parse_dotenv
from ._version import SDK_VERSION

#: How long doctor waits for each answer.
TIMEOUT_SECONDS = float(m.TIMEOUT_SECONDS)

Fetch = Callable[[str, dict[str, str]], tuple[int, str]]

LOOPBACK = ("127.0.0.1", "::1", "localhost")


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """Report a redirect as the answer instead of following it: urllib would send the Authorization header on to the
    new location, whatever its host or scheme, past the transport check."""

    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


_OPENER = urllib.request.build_opener(_NoRedirects)


def urllib_fetch(url: str, headers: dict[str, str]) -> tuple[int, str]:
    """GET url, waiting TIMEOUT_SECONDS, without following redirects: (status, body). An HTTP status, a 3xx included,
    is an answer; no answer raises."""
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with _OPENER.open(request, timeout=TIMEOUT_SECONDS) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        try:
            body = error.read().decode("utf-8", "replace")
        except Exception:
            body = ""
        return error.code, body


def _ascii(text: str) -> str:
    """The text as a Windows console prints it everywhere: anything outside ASCII becomes ?."""
    return text.encode("ascii", "replace").decode("ascii")


def _read_dotenv(cwd: str) -> dict[str, str]:
    try:
        with open(os.path.join(cwd, ".env"), encoding="utf-8", errors="replace") as handle:
            return parse_dotenv(handle.read())
    except (OSError, ValueError):
        return {}


def _text(env: Mapping[str, str], key: str) -> str:
    return (env.get(key) or "").strip()


def server_url(environ: Mapping[str, str], dotenv: Mapping[str, str]) -> tuple[str, str]:
    """The URL pull would use, and where it came from (a _doctor_messages.url_source key). The CLI's rule: the
    environment's value of a key wins over ./.env's; REINCARN8_BASE_URL wins over PORT; else port 4000."""
    from ._cli import _PORT, DEFAULT_PORT

    for key, kind in (("REINCARN8_BASE_URL", "url"), ("PORT", "port")):
        for where, values in (("env", environ), ("dotenv", dotenv)):
            if key not in values:
                continue
            value = _text(values, key)
            if kind == "url":
                if value:
                    return value.rstrip("/"), f"{where}-url"
            elif _PORT.match(value) and 0 < int(value) < 65536:
                return f"http://127.0.0.1:{int(value)}", f"{where}-port"
            break  # set here, even if empty or not a port: the CLI takes this one and doesn't look further
    return f"http://127.0.0.1:{DEFAULT_PORT}", "default"


def _shown_url(url: str) -> str:
    """The URL without any user:password@ in it, so a credential in REINCARN8_BASE_URL isn't printed."""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    if parts.username is None and parts.password is None:
        return url
    host = parts.hostname or ""
    netloc = f"[{host}]" if ":" in host else host
    if parts.port is not None:
        netloc += f":{parts.port}"
    return urllib.parse.urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def _password(url: str) -> str:
    try:
        return urllib.parse.urlsplit(url).password or ""
    except ValueError:
        return ""


def _reason(error: BaseException, url: str) -> str:
    """Why a request got no answer, in the shared wording: refused, a timeout and an unknown host read the same in
    every language; anything else is the error's own text (masked and made ASCII with every line)."""
    cause = getattr(error, "reason", None)  # urllib's URLError wraps the socket's error
    for candidate in (cause, error):
        if isinstance(candidate, ConnectionRefusedError):
            return m.no_answer_reason("refused")
        if isinstance(candidate, TimeoutError):  # socket.timeout is TimeoutError since Python 3.10
            return m.no_answer_reason("timeout")
        if isinstance(candidate, socket.gaierror):
            # The host as urllib looked it up: the netloc without its port, so a user:password@ shows (masked) there.
            try:
                parts = urllib.parse.urlsplit(url)
                host = parts.netloc[: -len(f":{parts.port}")] if parts.port is not None else parts.netloc
            except ValueError:
                host = ""
            return m.no_answer_reason("not_found", host)
    return m.no_answer_reason("other", str(cause if cause is not None else error) or type(error).__name__)


def _server_message(text: str) -> str | None:
    try:
        body = json.loads(text)
    except ValueError:
        return None
    error = body.get("error") if isinstance(body, dict) else None
    message = error.get("message") if isinstance(error, dict) else None
    return message if isinstance(message, str) and message else None


def _version(text: str) -> str | None:
    try:
        body = json.loads(text)
    except ValueError:
        return None
    version = body.get("version") if isinstance(body, dict) else None
    return version if isinstance(version, str) and version else None


def doctor(
    args: Sequence[str],
    environ: Mapping[str, str],
    cwd: str,
    fetch: Fetch | None = None,
) -> tuple[list[str], int]:
    """The lines to print and the exit code: 0 when nothing failed (warnings allowed), 1 when a check failed.
    Raises ValueError for arguments it doesn't take (the caller exits 2)."""
    allow_insecure = False
    for arg in args:
        if arg == "--allow-insecure":
            allow_insecure = True
        else:
            raise ValueError(_ascii(m.doctor_usage_error(arg)))
    fetch = fetch or urllib_fetch
    dotenv = _read_dotenv(cwd)
    lines: list[str] = []
    counts = {m.OK: 0, m.WARN: 0, m.FAIL: 0}

    def say(status: str, check: str, detail: str, more: Sequence[str] = ()) -> None:
        counts[status] += 1
        lines.append(m.doctor_line(status, check, detail))
        lines.extend(m.doctor_more(line) for line in more)

    # 1. The server URL.
    url, source = server_url(environ, dotenv)
    shown = _shown_url(url)
    # A user:password@ can't be used by the CLI or the SDKs (Node's fetch refuses such a URL outright), so nothing is
    # sent to it: the server URL check fails, and the two checks that would send skip.
    bad_url = shown != url
    if bad_url:
        say(m.FAIL, m.SERVER_URL, m.server_url_credentials_detail(shown, source))
    else:
        say(m.OK, m.SERVER_URL, m.server_url_detail(shown, source))

    # 2. Whether it answers.
    reachable = False
    if bad_url:
        say(m.WARN, m.REACHABLE, m.skipped_bad_url_detail())
    else:
        try:
            status, text = fetch(f"{url}/health", {"Accept": "application/json"})
        except Exception as error:  # refused, a timeout, a bad URL: all mean no answer
            say(m.FAIL, m.REACHABLE, m.unreachable_detail(shown, _reason(error, url)), m.start_commands())
        else:
            if status == 200:
                reachable = True
                say(m.OK, m.REACHABLE, m.reachable_detail(shown, _version(text)))
            else:
                say(m.FAIL, m.REACHABLE, m.health_status_detail(shown, status))

    # 3. The API key: the environment's, else ./.env's (which the CLI reads, and the SDKs don't).
    key = _text(environ, "REINCARN8_API_KEY")
    if key:
        say(m.OK, m.API_KEY, m.key_in_environment_detail())
    else:
        in_dotenv = _text(dotenv, "REINCARN8_API_KEY")
        if "REINCARN8_API_KEY" in environ:
            # Set but empty (or blank): it wins over ./.env, as it does for pull, so the key there isn't used.
            key = ""
            say(m.FAIL, m.API_KEY, m.key_empty_detail(bool(in_dotenv)))
        elif in_dotenv:
            key = in_dotenv
            say(m.WARN, m.API_KEY, m.key_only_in_dotenv_detail())
        else:
            say(m.FAIL, m.API_KEY, m.key_missing_detail())

    # 5 is worked out first: it decides whether 4 may send the key.
    try:
        parts = urllib.parse.urlsplit(url)
        scheme, host = parts.scheme.lower(), (parts.hostname or "").lower()
    except ValueError:
        scheme, host = "", ""
    insecure = scheme != "https" and host not in LOOPBACK

    # 4. Whether the server accepts the key.
    if bad_url:
        say(m.WARN, m.KEY_ACCEPTED, m.skipped_bad_url_detail())
    elif not reachable:
        say(m.WARN, m.KEY_ACCEPTED, m.key_skipped_unreachable_detail())
    elif not key:
        say(m.WARN, m.KEY_ACCEPTED, m.key_skipped_missing_detail())
    elif insecure and not allow_insecure:
        say(m.WARN, m.KEY_ACCEPTED, m.key_withheld_detail())
    else:
        try:
            status, text = fetch(
                f"{url}{m.KEY_CHECK_PATH}", {"Authorization": f"Bearer {key}", "Accept": "application/json"}
            )
        except Exception as error:
            say(m.FAIL, m.KEY_ACCEPTED, m.key_check_unreachable_detail(_reason(error, url)))
        else:
            message = _server_message(text)
            if status == 200:
                say(m.OK, m.KEY_ACCEPTED, m.key_accepted_detail())
            elif status in (401, 403):
                say(m.FAIL, m.KEY_ACCEPTED, m.key_refused_detail(status, message))
            else:
                say(m.FAIL, m.KEY_ACCEPTED, m.key_check_status_detail(status, message))
        text = ""

    # 5. The transport.
    if scheme == "https":
        say(m.OK, m.TRANSPORT, m.transport_https_detail())
    elif not insecure:
        say(m.OK, m.TRANSPORT, m.transport_loopback_detail())
    else:
        say(m.WARN, m.TRANSPORT, m.transport_insecure_detail(host or shown))

    # 6. The record mode, as cassette tests read it: from the environment only.
    raw = environ.get("REINCARN8_RECORD")
    if raw is None or raw.strip() == "":
        say(m.OK, m.RECORD_MODE, m.record_unset_detail())
    else:
        from .testing import record_mode

        try:
            mode = record_mode({"REINCARN8_RECORD": raw})
        except ValueError:
            say(m.FAIL, m.RECORD_MODE, m.record_invalid_detail(raw.strip()))
        else:
            if mode == "none":
                say(m.OK, m.RECORD_MODE, m.record_none_detail())
            else:
                say(m.WARN, m.RECORD_MODE, m.record_records_detail(mode))

    # 7. The versions.
    say(m.OK, m.VERSIONS, m.versions_detail("reincarn8", SDK_VERSION, "Python", platform.python_version()))

    lines.append(m.doctor_summary(counts[m.FAIL], counts[m.WARN]))
    # No builder takes the key, but a server's message or an error's reason is not trusted to leave it, or the URL's
    # password, out (urllib's own errors quote the URL). Both are replaced wherever they appear, before the ASCII
    # pass could change them.
    secrets = [(key, "[REINCARN8_API_KEY]"), (_password(url), "[password]")]
    safe = []
    for line in lines:
        for secret, mask in secrets:
            if secret:
                line = line.replace(secret, mask)
        safe.append(_ascii(line))
    return safe, (1 if counts[m.FAIL] else 0)
