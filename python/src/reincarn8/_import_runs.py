"""`python -m reincarn8 import`: records the runs of a downloaded file (packages/cli/src/import-runs.ts)."""

from __future__ import annotations

import http.client
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator
from typing import Any, NamedTuple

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


class _Line(NamedTuple):
    project: str
    spans: list[Any]
    #: The scores of the run that the spans are of, on its last line.
    scores: list[Any]


def _read_line(text: str) -> _Line | None:
    try:
        value = parse_json(text)
    except ValueError:
        return None
    if not isinstance(value, dict):
        return None
    project, spans, scores = value.get("project"), value.get("spans"), value.get("scores", [])
    if isinstance(project, str) and isinstance(spans, list) and isinstance(scores, list):
        return _Line(project, spans, scores)
    return None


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


def _request(url: str, api_key: str, body: Any) -> tuple[int, str, str | None]:
    """The status, the body and the Retry-After header. An HTTP status is an answer; no answer raises. With a body it
    is a POST."""
    headers = {"Authorization": f"Bearer {api_key}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        # Not as \uXXXX, which makes some texts six times as long: only a lone surrogate, which UTF-8 cannot hold.
        text = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        data = _LONE_SURROGATE.sub(lambda found: f"\\u{ord(found.group()):04x}", text).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=CASSETTE_TIMEOUT_SECONDS) as response:
            return response.status, response.read().decode("utf-8", "replace"), None
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.read().decode("utf-8", "replace"), error.headers.get("Retry-After")


def _trace_id(span: Any) -> str | None:
    trace_id = span.get("traceId") if isinstance(span, dict) else None
    return trace_id if isinstance(trace_id, str) else None


class _Refused(CliError):
    """An answer that is not the one wanted."""

    def __init__(self, message: str, status: int, said: str | None) -> None:
        super().__init__(message, FAILED)
        self.status = status
        self.said = said


class _Import:
    def __init__(self, file: str, base_url: str, api_key: str) -> None:
        self.file = file
        self.base_url = base_url
        self.api_key = api_key
        self.runs: set[Any] = set()
        self.steps = 0
        self.had = 0
        self.scores = 0
        #: False once the server, from before there were scores, has said so.
        self.takes_scores = True
        self._clear()

    def _clear(self) -> None:
        """An empty batch: lines that go in one request, from the first to the last."""
        self.spans: list[Any] = []
        #: The runs that end in it and have scores: the line, the run's id and the scores.
        self.scored: list[tuple[int, str | None, list[Any]]] = []
        self.size = 0
        self.first = 0
        self.last = 0

    def add(self, number: int, line: _Line, size: int) -> None:
        spans = line.spans
        if self.first and (len(self.spans) + len(spans) > BATCH_SPANS or self.size + size > BATCH_SIZE):
            self.flush()
        self.first = self.first or number
        self.last = number
        self.spans.extend(spans)
        if line.scores:
            self.scored.append((number, _trace_id(spans[0]) if spans else None, line.scores))
        self.size += size

    def flush(self) -> None:
        if self.first:
            lines = f"line {self.first}" if self.first == self.last else f"lines {self.first} to {self.last}"
            answer = self._ask(lines, "/v1/spans", {"spans": self.spans})
            self.steps += answer.get("accepted", 0)
            self.had += answer.get("duplicates", 0)
            self.runs.update(map(_trace_id, self.spans))
            for number, trace_id, scores in self.scored:
                self._score(number, trace_id, scores)
            self._clear()

    def with_progress(self, why: str) -> str:
        """What stopped it, and how far it came."""
        recorded = [_count(number, what) for number, what in ((self.steps, "step"), (self.scores, "score")) if number]
        return f"{why} Recorded before it: {' and '.join(recorded)}. Run it again to go on." if recorded else why

    def _score(self, number: int, trace_id: str | None, scores: list[Any]) -> None:
        """Gives a run the scores it does not have: one it has may be newer than the file's."""
        if not self.takes_scores:
            return
        path = f"/v1/traces/{urllib.parse.quote(str(trace_id), safe='')}/scores"
        try:
            there = self._ask(f"line {number}", path).get("scores", [])
            names = {score["name"] for score in there}
            for score in scores:
                score = score if isinstance(score, dict) else {}
                if score.get("name") not in names:
                    wanted = {field: score.get(field) for field in ("name", "good", "value", "note")}
                    self._ask(f"line {number}", path, wanted)
                    self.scores += 1
        except _Refused as error:
            if error.status != 404:
                raise
            # Else the run is gone again: the server deletes what is older than it keeps.
            self.takes_scores = not (error.said or "").startswith("No route")

    def _ask(self, lines: str, path: str, body: Any = None) -> dict[str, Any]:
        """What the server answers, after as many tries as it takes. `lines` are those it is about."""
        tried = 0
        while True:
            retry_after = None
            try:
                status, answer_text, retry_after = _request(f"{self.base_url}{path}", self.api_key, body)
            except (OSError, ValueError, http.client.HTTPException) as error:
                problem = unreachable(self.base_url, error)
            else:
                try:
                    answer: Any = parse_json(answer_text)
                except ValueError:
                    answer = None
                if 200 <= status < 300:
                    return answer if isinstance(answer, dict) else {}
                message = _server_error(answer, "message")
                if status == 401:
                    raise wrong_key(message)
                why = after_status(status, message) or "."
                text = self.with_progress(f"{self.file}, {lines}: the server answered {status}{why}")
                problem = _Refused(text, status, message)
                if status != 429 and status < 500:
                    raise problem
            if tried == RETRIES:
                raise problem
            time.sleep(_wait_seconds(retry_after, tried))
            tried += 1


def import_runs(file: str, project: str | None, base_url: str, api_key: str) -> str:
    """Records the runs of a file that the viewer's "Download the runs" made, in the key's project, with their
    scores. The server keeps a span or a score it has, so a file that stopped midway can be sent again from its
    start."""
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
            why = f'{file}, line {number}: not a line of a file from "Download the runs".'
            raise CliError(work.with_progress(why), FAILED)
        projects[line.project] = None
        if project is None or line.project == project:
            work.add(number, line, len(text))
    work.flush()

    if project is not None and project not in projects:
        names = ", ".join(map(_js_string, projects))
        has = f"It has {names}" if names else "It is empty"
        raise CliError(f"{file} has no project {_js_string(project)}. {has}.", FAILED)
    runs = _count(len(work.runs), "run")
    too_old = "" if work.takes_scores else " Without their scores: this server is from before there were any."
    if work.steps == 0 and work.scores == 0:
        if not work.runs:
            return f"{file} has no runs."
        them = "this run" if len(work.runs) == 1 else f"these {runs}"
        return f"Nothing new: the project has {them} already.{too_old}"
    if work.steps == 0:
        them = "the run" if len(work.runs) == 1 else f"the {runs}"
        return f"Recorded {_count(work.scores, 'score')}. The project had {them} already."
    scores = f", with {_count(work.scores, 'score')}" if work.scores else ""
    had = f" It had {_count(work.had, 'step')} of them already." if work.had else ""
    return f"Recorded {_count(work.steps, 'step')} in {runs}{scores}.{had}{too_old}"
