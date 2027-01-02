"""`python -m reincarn8 import` against a fake server (packages/cli/test/import-runs.test.ts, in Python)."""

from __future__ import annotations

import json
import re
import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from reincarn8 import _cli, _import_runs

KEY = "at_test_key"

Answer = tuple[int, Any, dict[str, str]]


class Server:
    """Records a span once, as the real one does, after the answers it is given to send first."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.answers: list[Answer] = []
        self.stored: set[str] = set()
        #: The scores it has of each run, by name; None for a server from before there were any.
        self.scores: dict[str, dict[str, Any]] | None = {"t1": {}, "t2": {}}
        self.asked: list[str] = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                pass

            def do_GET(self) -> None:
                self.answer(*server.answer(self.path, self.headers.get("Authorization"), b""))

            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers["Content-Length"]))
                self.answer(*server.answer(self.path, self.headers.get("Authorization"), body))

            def answer(self, status: int, body: Any, headers: dict[str, str]) -> None:
                data = json.dumps(body).encode("utf-8")
                self.send_response(status)
                for name, value in {"Content-Type": "application/json", "Content-Length": str(len(data)),
                                    **headers}.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(data)

        self.http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_address[1]}"
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()

    def answer(self, path: str, authorization: str | None, body: bytes) -> Answer:
        if authorization != f"Bearer {KEY}":
            return 401, {"error": {"code": "UNAUTHORIZED", "message": "Invalid API key"}}, {}
        run = re.fullmatch(r"/v1/traces/(.+)/scores", path)
        if run:
            self.asked.append(f"{'POST' if body else 'GET'} {run[1]}")
            return self.scores_of(run[1], body)
        batch = json.loads(body.decode("utf-8"))
        self.sent.append(batch)
        if self.answers:
            return self.answers.pop(0)
        fresh = {span["spanId"] for span in batch["spans"]} - self.stored
        self.stored |= fresh
        return 200, {"accepted": len(fresh), "duplicates": len(batch["spans"]) - len(fresh)}, {}

    def scores_of(self, run: str, body: bytes) -> Answer:
        if self.scores is None or run not in self.scores:
            what = f"Trace not found: {run}" if self.scores is not None else f"No route for GET /v1/traces/{run}/scores"
            return 404, {"error": {"code": "NOT_FOUND", "message": what}}, {}
        if body:
            score = json.loads(body.decode("utf-8"))
            if score["name"] == "refused":
                wrong = {"code": "VALIDATION_ERROR", "message": "good is required: true or false"}
                return 400, {"error": wrong}, {}
            self.scores[run][score["name"]] = score
        return 200, {"scores": list(self.scores[run].values())}, {}

    def close(self) -> None:
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()


@pytest.fixture
def server() -> Iterator[Server]:
    fake = Server()
    yield fake
    fake.close()


@pytest.fixture(autouse=True)
def waits(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The waits between tries, which are not waited."""
    waited: list[float] = []
    monkeypatch.setattr(_import_runs.time, "sleep", waited.append)
    return waited


@pytest.fixture
def file_of(tmp_path: Path) -> Callable[[str], str]:
    def file_of(text: str) -> str:
        file = tmp_path / f"runs-{len(list(tmp_path.iterdir()))}.jsonl"
        file.write_bytes(text.encode("utf-8"))
        return str(file)

    return file_of


@pytest.fixture
def run(server: Server) -> Callable[..., str]:
    def run(file: str, project: str | None = None, api_key: str = KEY, base_url: str = server.url) -> str:
        return _import_runs.import_runs(file, project, base_url, api_key)

    return run


#: So much in each span that no two lines go in one request, with a character str.splitlines() would split at.
LONG = "é\u2028" + "x" * 600_000


def line(project: str, trace_id: str, span_ids: list[str], text: str = LONG) -> str:
    spans = [{"traceId": trace_id, "spanId": span_id, "input": text} for span_id in span_ids]
    return json.dumps({"project": project, "spans": spans}, ensure_ascii=False) + "\n"


RUNS = line("bot", "t1", ["a", "b"]) + line("bot", "t1", ["c"]) + line("quiz", "t2", ["d"])


def refused(run: Callable[..., str], *args: Any, **kwargs: Any) -> str:
    with pytest.raises(_cli.CliError) as stopped:
        run(*args, **kwargs)
    assert stopped.value.exit_code == _cli.FAILED
    return str(stopped.value)


def test_every_line_is_recorded_as_it_is_and_a_second_time_adds_nothing(run, server: Server, file_of) -> None:
    file = file_of(RUNS)
    assert run(file) == "Recorded 4 steps in 2 runs."
    assert server.sent == [{"spans": json.loads(text)["spans"]} for text in RUNS.rstrip("\n").split("\n")]
    assert run(file) == "Nothing new: the project has these 2 runs already."
    server.stored.discard("d")
    assert run(file) == "Recorded 1 step in 2 runs. It had 3 steps of them already."
    server.stored.clear()
    assert run(file_of(RUNS.rstrip("\n").replace("\n", "\r\n"))) == "Recorded 4 steps in 2 runs."  # as an editor may
    assert re.search(r"runs-\d+\.jsonl has no runs\.$", run(file_of("")))


def test_a_lone_surrogate_and_other_scripts_are_sent_whole(run, server: Server, file_of) -> None:
    text = "नमस्ते 🙂"
    escaped = line("bot", "t1", ["a"], text).replace("🙂", "🙂\\ud800")
    assert run(file_of(escaped)) == "Recorded 1 step in 1 run."
    assert server.sent[0]["spans"][0]["input"] == f"{text}\ud800"


def test_short_lines_go_together_up_to_what_the_server_takes_at_once(run, server: Server, file_of) -> None:
    lines = "".join(line("bot", f"t{n}", [f"{n}-{index}" for index in range(300)], "?") for n in range(7))
    assert run(file_of(lines)) == "Recorded 2,100 steps in 7 runs."
    assert [len(batch["spans"]) for batch in server.sent] == [900, 900, 300]

    server.answers = [(400, {"error": {"code": "VALIDATION_ERROR", "message": "Batch rejected"}}, {})]
    assert refused(run, file_of(lines)).endswith("lines 1 to 3: the server answered 400: Batch rejected")


def test_project_takes_the_runs_of_one_and_says_which_there_are_when_it_is_not_one(run, server, file_of) -> None:
    file = file_of(RUNS)
    assert run(file, project="quiz") == "Recorded 1 step in 1 run."
    assert refused(run, file, project="Quiz").endswith('has no project "Quiz". It has "bot", "quiz".')
    assert refused(run, file_of(""), project="quiz").endswith('has no project "quiz". It is empty.')
    assert len(server.sent) == 1


def test_a_line_is_sent_again_while_the_server_is_busy_or_fails_but_not_for_ever(
    run, server: Server, file_of, waits: list[float]
) -> None:
    failed: Answer = (503, {"error": {"code": "INTERNAL_ERROR", "message": "Not now"}}, {})
    server.answers = [(429, {}, {"Retry-After": "7"}), failed, (429, {}, {"Retry-After": "900"})]
    assert run(file_of(RUNS)) == "Recorded 4 steps in 2 runs."
    assert len(server.sent) == 6
    assert waits == [7, 2, 60]

    server.sent.clear()
    waits.clear()
    server.stored.clear()
    server.answers = [failed] * 6
    assert refused(run, file_of(RUNS)).endswith("line 1: the server answered 503: Not now")
    assert len(server.sent) == 6
    assert waits == [1, 2, 4, 8, 16]

    unreachable = refused(run, file_of(RUNS), base_url="http://127.0.0.1:9")
    assert unreachable.startswith("Could not reach the Reincarn8 server at http://127.0.0.1:9: ")


def test_a_line_the_server_refuses_stops_it_with_the_reason_and_how_far_it_came(run, server: Server, file_of) -> None:
    full = {"error": {"code": "STORAGE_FULL", "message": "This workspace keeps 100 MB of runs, the most it can."}}
    server.answers = [(200, {"accepted": 2, "duplicates": 0}, {}), (403, full, {})]
    assert refused(run, file_of(RUNS)).endswith(
        "line 2: the server answered 403: This workspace keeps 100 MB of runs, the most it can. Recorded before it: "
        "2 steps. Run it again to go on."
    )
    assert len(server.sent) == 2
    assert "refused the API key (401)" in refused(run, file_of(RUNS), api_key="at_other")


@pytest.mark.parametrize("text", ["{}\n", "not json\n", '{\n  "format": "reincarn8.cassette"\n}\n', '{"spans":[]}\n',
                                  "[]\n", '{"project":"bot","spans":{}}\n',
                                  '{"project":"bot","spans":[],"scores":{}}\n'])
def test_another_file_is_refused_before_anything_of_it_is_sent(run, server: Server, file_of, text: str) -> None:
    assert refused(run, file_of(text)).endswith('line 1: not a line of a file from "Download the runs".')
    assert server.sent == []


def test_a_file_that_cannot_be_read_says_why(run, tmp_path: Path) -> None:
    nowhere = str(tmp_path / "nowhere.jsonl")
    assert refused(run, nowhere) == f"Could not read {nowhere}: No such file or directory"
    assert refused(run, str(tmp_path)).startswith(f"Could not read {tmp_path}: ")


BAD = {"name": "right city", "good": False, "value": 0.2, "note": "Lyon, not Paris", "by": None,
       "at": "2026-12-28T10:00:00.000Z"}
REVIEW = {"name": "review", "good": True, "value": None, "note": None, "by": "Asha", "at": "2026-12-29T10:00:00.000Z"}


def scored(text: str, *given: dict[str, Any]) -> str:
    return json.dumps({**json.loads(text), "scores": given}, ensure_ascii=False) + "\n"


def sent_as(score: dict[str, Any]) -> dict[str, Any]:
    return {field: score[field] for field in ("name", "good", "value", "note")}


def test_a_run_gets_its_scores_but_for_those_it_has(run, server: Server, file_of) -> None:
    file = file_of(line("bot", "t1", ["a", "b"]) + scored(line("bot", "t1", ["c"]), REVIEW, BAD)
                   + scored(line("quiz", "t2", ["d"]), BAD))
    assert run(file) == "Recorded 4 steps in 2 runs, with 3 scores."
    assert server.scores is not None
    assert list(server.scores["t1"].values()) == [sent_as(REVIEW), sent_as(BAD)]
    assert server.asked == ["GET t1", "POST t1", "POST t1", "GET t2", "POST t2"]
    assert run(file) == "Nothing new: the project has these 2 runs already."

    since = {"name": "review", "good": False, "value": None, "note": "No, it is wrong"}
    server.scores = {"t1": {"review": since}, "t2": {}}
    assert run(file) == "Recorded 2 scores. The project had the 2 runs already."
    assert server.scores["t1"]["review"] is since  # what was said since stays
    alone = file_of(scored(line("quiz", "t2", ["d"]), BAD))
    assert run(alone, project="quiz") == "Nothing new: the project has this run already."


def test_a_server_without_scores_gets_the_runs_all_the_same_and_so_does_one_that_deleted_a_run_again(
    run, server: Server, file_of
) -> None:
    file = file_of(scored(line("bot", "t1", ["a"]), BAD) + scored(line("quiz", "t2", ["d"]), BAD))
    server.scores = None
    without = "Without their scores: this server is from before there were any."
    assert run(file) == f"Recorded 2 steps in 2 runs. {without}"
    assert server.asked == ["GET t1"]
    assert run(file) == f"Nothing new: the project has these 2 runs already. {without}"

    server.stored.clear()
    server.scores = {"t2": {}}
    assert run(file) == "Recorded 2 steps in 2 runs, with 1 score."


def test_a_score_the_server_refuses_stops_it_with_its_line_and_how_far_it_came(run, server: Server, file_of) -> None:
    file = file_of(line("bot", "t1", ["a"]) + scored(line("quiz", "t2", ["d"]), BAD, {**BAD, "name": "refused"}))
    assert refused(run, file).endswith("line 2: the server answered 400: good is required: true or false "
                                       "Recorded before it: 2 steps and 1 score. Run it again to go on.")


def test_the_command_line(
    server: Server, file_of, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    env = {"REINCARN8_BASE_URL": server.url, "REINCARN8_API_KEY": KEY}
    assert _cli.main(["import", file_of(RUNS), "--project", "quiz"], env) == 0
    assert capsys.readouterr().out == "Recorded 1 step in 1 run.\n"
    assert _cli.main(["import", "--help"], env) == 0
    assert capsys.readouterr().out == _cli.HELP

    for args, message in (
        ([], "import takes one file: python -m reincarn8 import <file> [--project <name>]"),
        (["a", "--project"], "Option '--project <value>' argument missing"),
        (["a", "--project", "-x"], "Option '--project' argument is ambiguous.\nDid you forget to specify the option "
                                   "argument for '--project'?\nTo specify an option argument starting with a dash use "
                                   "'--project=-XYZ'."),
    ):
        assert _cli.main(["import", *args], env) == 2
        assert capsys.readouterr().err == f"reincarn8: {message}\n"
    assert _cli.main(["import", "a"], {}) == 2
    assert capsys.readouterr().err.startswith("reincarn8: REINCARN8_API_KEY is not set.")
