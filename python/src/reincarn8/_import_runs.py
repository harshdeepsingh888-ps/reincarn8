"""`python -m reincarn8 import`: records the runs of a downloaded file (packages/cli/src/import-runs.ts)."""

from __future__ import annotations

import http.client
import json
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from typing import Any

from ._cassette import CASSETTE_TIMEOUT_SECONDS
from ._cli import (
    _LONE_SURROGATE,
    FAILED,
    CliError,
    _js_string,
    _os_reason,
    _server_error,
    after_status,
    parse_json,
    unreachable,
    wrong_key,
)

#: The most of one request: what POST /v1/spans takes, and as much text as the longest line but one of a single
#: large span.
BATCH_SPANS = 1000
BATCH_SIZE = 1_000_000

#: How often a request is sent again when the server is busy or fails, and the waits between: the first, which
#: doubles each time, and the longest.
RETRIES = 5
RETRY_SECONDS = 1.0
LONGEST_WAIT_SECONDS = 60.0


def _read_line(text: str) -> tuple[str, list[Any]] | None:
    try:
        value = parse_json(text)
    except ValueError:
        return None
    if not isinstance(value, dict):
        return None
    project, spans = value.get("project"), value.get("spans")
    return (project, spans) if isinstance(project, str) and isinstance(spans, list) else None


def _lines_of(file: str) -> Iterator[str]:
    """JSON has no raw line break inside a value, so each is a whole one. Only at LF: a value can hold the other
    characters that str.splitlines() splits at."""
    with open(file, encoding="utf-8", errors="replace", newline="\n") as handle:
        yield from handle


def _count(number: int, what: str) -> str:
    return f"{number:,} {what}{'' if number == 1 else 's'}"


def _wait_seconds(retry_after: str | None, tried: int) -> float:
    """How long to wait before the next try: as the server says in seconds, else twice as long each time."""
    try:
        seconds = float(retry_after or "")
    except ValueError:
        seconds = -1.0
    return min(seconds if seconds >= 0 else RETRY_SECONDS * 2**tried, LONGEST_WAIT_SECONDS)


def _post(url: str, api_key: str, body: bytes) -> tuple[int, str, str | None]:
    """The status, the body and the Retry-After header. An HTTP status is an answer; no answer raises."""
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=CASSETTE_TIMEOUT_SECONDS) as response:
            return response.status, response.read().decode("utf-8", "replace"), None
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.read().decode("utf-8", "replace"), error.headers.get("Retry-After")


class _Import:
    def __init__(self, file: str, base_url: str, api_key: str) -> None:
        self.file = file
        self.base_url = base_url
        self.api_key = api_key
        self.runs: set[Any] = set()
        self.steps = 0
        self.had = 0
        self._clear()

    def _clear(self) -> None:
        """An empty batch: lines that go in one request, from the first to the last."""
        self.spans: list[Any] = []
        self.size = 0
        self.first = 0
        self.last = 0

    def add(self, number: int, spans: list[Any], size: int) -> None:
        if self.first and (len(self.spans) + len(spans) > BATCH_SPANS or self.size + size > BATCH_SIZE):
            self.flush()
        self.first = self.first or number
        self.last = number
        self.spans.extend(spans)
        self.size += size

    def flush(self) -> None:
        if self.first:
            accepted, duplicates = self._send()
            self.steps += accepted
            self.had += duplicates
            for span in self.spans:
                trace_id = span.get("traceId") if isinstance(span, dict) else None
                self.runs.add(trace_id if isinstance(trace_id, str) else None)
            self._clear()

    def stopped(self, why: str) -> CliError:
        """What stopped it, and how far it came."""
        far = f" Recorded before it: {_count(self.steps, 'step')}. Run it again to go on." if self.steps else ""
        return CliError(why + far, FAILED)

    def _send(self) -> tuple[int, int]:
        # Not as \uXXXX, which makes some texts six times as long: only a lone surrogate, which UTF-8 cannot hold.
        text = json.dumps({"spans": self.spans}, ensure_ascii=False, separators=(",", ":"))
        body = _LONE_SURROGATE.sub(lambda found: f"\\u{ord(found.group()):04x}", text).encode("utf-8")
        tried = 0
        while True:
            retry_after = None
            try:
                status, answer_text, retry_after = _post(f"{self.base_url}/v1/spans", self.api_key, body)
            except (OSError, ValueError, http.client.HTTPException) as error:
                problem = unreachable(self.base_url, error)
            else:
                try:
                    answer: Any = parse_json(answer_text)
                except ValueError:
                    answer = None
                if 200 <= status < 300:
                    answer = answer if isinstance(answer, dict) else {}
                    return answer.get("accepted", 0), answer.get("duplicates", 0)
                message = _server_error(answer, "message")
                if status == 401:
                    raise wrong_key(message)
                lines = f"line {self.first}" if self.first == self.last else f"lines {self.first} to {self.last}"
                why = after_status(status, message) or "."
                problem = self.stopped(f"{self.file}, {lines}: the server answered {status}{why}")
                if status != 429 and status < 500:
                    raise problem
            if tried == RETRIES:
                raise problem
            time.sleep(_wait_seconds(retry_after, tried))
            tried += 1


def import_runs(file: str, project: str | None, base_url: str, api_key: str) -> str:
    """Records the runs of a file that the viewer's "Download the runs" made, in the key's project. The server keeps
    a span it has, so a file that stopped midway can be sent again from its start."""
    work = _Import(file, base_url, api_key)
    projects: dict[str, None] = {}
    lines = _lines_of(file)
    number = 0
    while True:
        try:
            text = next(lines, None)
        except OSError as error:
            raise CliError(f"Could not read {file}: {_os_reason(error)}", FAILED) from None
        if text is None:
            break
        number += 1
        if not text.strip():
            continue
        line = _read_line(text)
        if line is None:
            work.flush()
            raise work.stopped(f'{file}, line {number}: not a line of a file from "Download the runs".')
        name, spans = line
        projects[name] = None
        if project is None or name == project:
            work.add(number, spans, len(text))
    work.flush()

    if project is not None and project not in projects:
        names = ", ".join(map(_js_string, projects))
        has = f"It has {names}" if names else "It is empty"
        raise CliError(f"{file} has no project {_js_string(project)}. {has}.", FAILED)
    runs = len(work.runs)
    if work.steps == 0:
        if runs == 0:
            return f"{file} has no runs."
        them = "this run" if runs == 1 else f"these {_count(runs, 'run')}"
        return f"Nothing new: the project has {them} already."
    had = f" It had {_count(work.had, 'step')} of them already." if work.had else ""
    return f"Recorded {_count(work.steps, 'step')} in {_count(runs, 'run')}.{had}"
