"""`python -m reincarn8`, run as a user runs it, against a fake server (packages/cli/test/cli.test.ts, in Python).

The commands, flags, exit codes and output match packages/cli. Only the program name in the help and usage lines
(`python -m reincarn8`), the version, and error text quoted from the runtime (a file or JSON error) differ.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from reincarn8 import _cli
from reincarn8._version import SDK_VERSION

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
KEY = "at_test_key"


def cli_span(index: int, parent: str | None, name: str, kind: str, status: str = "ok", model: str | None = None,
             tokens: tuple[int | None, int | None] = (None, None)) -> dict[str, Any]:
    return {"spanId": f"a00000000000000{index}", "parentSpanId": parent, "name": name, "kind": kind, "status": status,
            "model": model, "usage": {"inputTokens": tokens[0], "outputTokens": tokens[1], "costUsd": None}}


ROOT = "a000000000000001"
CASSETTE = {
    "format": "reincarn8.cassette",
    "version": 1,
    "exportedAt": "2026-05-01T09:00:02.000Z",
    "trace": {"traceId": TRACE_ID, "name": "Weather Agent", "status": "ok", "startedAt": "2026-05-01T09:00:00.000Z",
              "endedAt": "2026-05-01T09:00:01.500Z", "durationMs": 1500, "spanCount": 4},
    "spans": [
        cli_span(1, None, "weather-agent", "agent"),
        cli_span(2, ROOT, "chat", "llm", model="gpt-4o-mini", tokens=(120, 30)),
        cli_span(3, ROOT, "get_weather", "tool", status="error"),
        cli_span(4, ROOT, "chat", "llm", model="gpt-4o-mini", tokens=(160, 20)),
    ],
}

#: What the fake server answers for each trace id: a status and a raw body.
ANSWERS = {
    TRACE_ID: (200, json.dumps(CASSETTE)),
    "0000000000000000000000000000dead": (404, '{"error":{"code":"not_found","message":"Trace not found"}}'),
    "00000000000000000000000000000409": (
        409, '{"error":{"code":"trace_incomplete","message":"Trace has no root span yet, so it cannot be replayed."}}'
    ),
    "00000000000000000000000000000502": (502, "<html>Bad Gateway</html>"),
    "00000000000000000000000000000500": (500, '{"error":{"code":"internal","message":"boom"}}'),
    "0000000000000000000000000000bad0": (200, '{"format":"something-else"}'),
    # JSON whose numbers and strings JSON.stringify writes differently from json.dumps.
    "000000000000000000000000000000dd": (200, (
        '{"format":"reincarn8.cassette","version":1,"trace":{"traceId":"000000000000000000000000000000dd",'
        '"name":"M\\u00e9t\\u00e9o \\u2602 \\u0001 \\ud800","status":"ok","durationMs":1500.0,"spanCount":1},'
        '"spans":[{"spanId":"b1","parentSpanId":null,"name":"x","kind":"llm","status":"ok",'
        '"numbers":[1.0,0.00001,1e-7,1e21,12345678901234567890,-0.0,1e400],"empty":{},"none":[]}]}'
    )),
}
#: JSON.stringify(<the body above>, null, 2), as packages/cli writes it (produced by Node).
ODD_FILE = (
    '{\n  "format": "reincarn8.cassette",\n  "version": 1,\n  "trace": {\n'
    '    "traceId": "000000000000000000000000000000dd",\n    "name": "Météo ☂ \\u0001 \\ud800",\n'
    '    "status": "ok",\n    "durationMs": 1500,\n    "spanCount": 1\n  },\n  "spans": [\n    {\n'
    '      "spanId": "b1",\n      "parentSpanId": null,\n      "name": "x",\n      "kind": "llm",\n'
    '      "status": "ok",\n      "numbers": [\n        1,\n        0.00001,\n        1e-7,\n        1e+21,\n'
    '        12345678901234567000,\n        0,\n        null\n      ],\n      "empty": {},\n      "none": []\n'
    '    }\n  ]\n}\n'
)


class Server:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: Any) -> None:
                pass

            def do_GET(self) -> None:
                server.requests.append({"path": self.path, "authorization": self.headers.get("Authorization")})
                if self.headers.get("Authorization") != f"Bearer {KEY}":
                    status, body = 401, '{"error":{"code":"unauthorized","message":"Invalid API key"}}'
                else:
                    parts = self.path.split("/")
                    trace_id = parts[3] if len(parts) == 5 and parts[4] == "cassette" else ""
                    status, body = ANSWERS.get(trace_id, (404, '{"error":{"code":"not_found","message":"no"}}'))
                data = body.encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_address[1]}"
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        # shutdown() only stops serve_forever: server_close() closes the listening socket, which
        # otherwise stays open until a later test's garbage collection reports it (ResourceWarning).
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()


@pytest.fixture(scope="module")
def server() -> Iterator[Server]:
    fake = Server()
    yield fake
    fake.close()


class Run:
    def __init__(self, done: subprocess.CompletedProcess[bytes]) -> None:
        self.code = done.returncode
        self.stdout = done.stdout.decode("utf-8").replace("\r\n", "\n")
        self.stderr = done.stderr.decode("utf-8").replace("\r\n", "\n")


@pytest.fixture
def run(server: Server, tmp_path: Path):
    def run(*args: str, cwd: Path = tmp_path, **env: str | None) -> Run:
        # A None value unsets the variable.
        merged = {**os.environ, "REINCARN8_BASE_URL": server.url, "REINCARN8_API_KEY": KEY,
                  "PYTHONIOENCODING": "utf-8", **env}
        environment = {key: value for key, value in merged.items() if value is not None}
        return Run(subprocess.run([sys.executable, "-m", "reincarn8", *args], cwd=cwd, env=environment,
                                  capture_output=True, timeout=60, check=False))

    return run


def test_help_and_version_exit_0_and_no_command_prints_the_help_and_exits_2(run) -> None:
    help_run = run("--help")
    assert help_run.code == 0
    assert "python -m reincarn8 pull <traceId> [-o <file>]" in help_run.stdout
    assert "REINCARN8_API_KEY" in help_run.stdout
    assert run("-h").stdout == run("help").stdout == help_run.stdout

    version = run("--version")
    assert (version.code, version.stdout) == (0, f"{SDK_VERSION}\n")

    none = run()
    assert none.code == 2 and "Usage:" in none.stdout


def test_pull_saves_the_cassette_under_reincarn8_cassettes(run, server: Server, tmp_path: Path) -> None:
    result = run("pull", TRACE_ID.upper())
    assert result.code == 0, result.stderr
    file = os.path.join(".reincarn8", "cassettes", "weather-agent-4bf92f35.cassette.json")
    assert result.stdout == f"Saved trace {TRACE_ID} (4 spans) to {file}\n"
    data = (tmp_path / file).read_bytes()
    assert json.loads(data) == CASSETTE
    assert data.endswith(b"}\n") and b"\r" not in data, "pretty JSON, LF, a final newline"
    assert data.decode() == json.dumps(CASSETTE, indent=2) + "\n"
    assert server.requests[-1] == {"path": f"/v1/traces/{TRACE_ID}/cassette", "authorization": f"Bearer {KEY}"}


@pytest.mark.parametrize("flag", [["-o", "{f}"], ["--output", "{f}"], ["--output={f}"], ["-o{f}"]])
def test_pull_o_writes_where_it_is_told_creating_the_folders(run, tmp_path: Path, flag: list[str]) -> None:
    file = tmp_path / "nested" / "dir" / "mine.cassette.json"
    result = run("pull", TRACE_ID, *(part.format(f=file) for part in flag))
    assert result.code == 0, result.stderr
    assert json.loads(file.read_text(encoding="utf-8")) == CASSETTE
    assert result.stdout == f"Saved trace {TRACE_ID} (4 spans) to {file}\n"


def test_pull_writes_the_file_as_json_stringify_does(run, tmp_path: Path) -> None:
    result = run("pull", "000000000000000000000000000000dd", "-o", "odd.json")
    assert result.code == 0, result.stderr
    assert (tmp_path / "odd.json").read_bytes() == ODD_FILE.encode("utf-8")
    assert result.stdout == "Saved trace 000000000000000000000000000000dd (1 span) to odd.json\n"


def test_pull_401_404_409_and_other_statuses_fail_with_exit_1_and_say_why(run, server: Server, tmp_path: Path) -> None:
    unauthorized = run("pull", TRACE_ID, REINCARN8_API_KEY="wrong")
    assert unauthorized.code == 1
    assert unauthorized.stderr == (
        "reincarn8: The server refused the API key (401). Check REINCARN8_API_KEY. Invalid API key\n"
    )
    assert "wrong" not in unauthorized.stderr, "the key is never printed"

    missing = run("pull", "0000000000000000000000000000dead")
    assert (missing.code, missing.stderr) == (
        1, "reincarn8: Trace 0000000000000000000000000000dead was not found (404) in this key's project.\n"
    )
    conflict = run("pull", "00000000000000000000000000000409")
    assert (conflict.code, conflict.stderr) == (1, (
        "reincarn8: Trace 00000000000000000000000000000409 cannot be downloaded as a cassette (409 trace_incomplete): "
        "Trace has no root span yet, so it cannot be replayed.\n"
    ))
    failed = run("pull", "00000000000000000000000000000500")
    assert (failed.code, failed.stderr) == (1, f"reincarn8: The server at {server.url} answered 500: boom\n")
    starting = run("pull", "00000000000000000000000000000502")
    assert (starting.code, starting.stderr) == (1, (
        f"reincarn8: The server at {server.url} answered 502: it may still be starting, so try again in a minute.\n"
    ))
    other = run("pull", "0000000000000000000000000000bad0")
    assert (other.code, other.stderr) == (1, (
        "reincarn8: The server's answer is not a cassette: "
        'not a Reincarn8 cassette (its "format" is not "reincarn8.cassette")\n'
    ))
    assert not (tmp_path / ".reincarn8").exists(), "nothing is written on failure"


def test_pull_an_unreachable_server_fails_with_exit_1(run, tmp_path: Path) -> None:
    result = run("pull", TRACE_ID, REINCARN8_BASE_URL="http://127.0.0.1:9/")
    assert result.code == 1
    assert result.stderr.startswith("reincarn8: Could not reach the Reincarn8 server at http://127.0.0.1:9: ")
    assert result.stderr.endswith(". Is it running? (REINCARN8_BASE_URL)\n")


@pytest.mark.parametrize(("args", "message"), [
    (["pull"], "pull takes one trace id: python -m reincarn8 pull <traceId> [-o <file>]"),
    (["pull", TRACE_ID, TRACE_ID], "pull takes one trace id: python -m reincarn8 pull <traceId> [-o <file>]"),
    (["pull", "not-a-trace"], '"not-a-trace" is not a trace id (32 hex characters)'),
    (["pull", TRACE_ID, "--nope"], "Unknown option '--nope'. To specify a positional argument starting with a '-', "
                                   "place it at the end of the command after '--', as in '-- \"--nope\""),
    (["pull", TRACE_ID, "-x"], "Unknown option '-x'. To specify a positional argument starting with a '-', "
                               "place it at the end of the command after '--', as in '-- \"-x\""),
    (["pull", TRACE_ID, "-o"], "Option '-o, --output <value>' argument missing"),
    (["pull", TRACE_ID, "-o", "-x"], "Option '-o' argument is ambiguous.\nDid you forget to specify the option "
                                     "argument for '-o'?\nTo specify an option argument starting with a dash use "
                                     "'--output=-XYZ' or '-o-XYZ'."),
    (["inspect"], "inspect takes one file: python -m reincarn8 inspect <file>"),
    (["inspect", "--x", "a.json"], "Unknown option '--x'. To specify a positional argument starting with a '-', "
                                   "place it at the end of the command after '--', as in '-- \"--x\""),
    (["frobnicate"], 'Unknown command "frobnicate". Run python -m reincarn8 --help.'),
])
def test_wrong_arguments_exit_2(run, args: list[str], message: str) -> None:
    result = run(*args)
    assert (result.code, result.stderr) == (2, f"reincarn8: {message}\n")


def test_a_missing_key_exits_2(run) -> None:
    result = run("pull", TRACE_ID, REINCARN8_API_KEY="  ")
    assert (result.code, result.stderr) == (
        2, "reincarn8: REINCARN8_API_KEY is not set. Create a key with npm run keys:create and set it in the shell or "
           "in .env here.\n"
    )


def test_pull_reads_the_key_and_url_from_the_env_file_here_and_the_shell_wins(
    run, server: Server, tmp_path: Path
) -> None:
    # export prefix, quotes, a comment, CRLF, and a key the CLI must not take.
    (tmp_path / ".env").write_bytes(
        f"# the clone's .env\r\nexport REINCARN8_API_KEY=\"{KEY}\"\r\nREINCARN8_BASE_URL='{server.url}' # local\r\n"
        "DATABASE_URL=postgres://nope\r\n".encode()
    )
    from_file = run("pull", TRACE_ID, "-o", "a.json", REINCARN8_API_KEY=None, REINCARN8_BASE_URL=None)
    assert (from_file.code, from_file.stderr) == (0, "")
    assert (tmp_path / "a.json").exists()

    # The shell's values win over the file's.
    (tmp_path / ".env").write_text("REINCARN8_API_KEY=at_from_file\nREINCARN8_BASE_URL=http://127.0.0.1:9\n")
    shell = run("pull", TRACE_ID, "-o", "b.json")
    assert shell.code == 0, shell.stderr


def test_pull_without_a_base_url_goes_to_127_0_0_1_on_the_env_files_port_else_4000(
    run, server: Server, tmp_path: Path
) -> None:
    port = server.url.rsplit(":", 1)[1]
    (tmp_path / ".env").write_text(f"PORT={port}\nREINCARN8_API_KEY={KEY}\n")
    on_port = run("pull", TRACE_ID, "-o", "a.json", REINCARN8_API_KEY=None, REINCARN8_BASE_URL=None, PORT=None)
    assert on_port.code == 0, on_port.stderr

    (tmp_path / ".env").write_text("PORT=70000\n")
    fallback = run("pull", TRACE_ID, REINCARN8_BASE_URL=None, PORT=None)
    assert fallback.code == 1
    assert fallback.stderr.startswith("reincarn8: Could not reach the Reincarn8 server at http://127.0.0.1:4000"), (
        fallback.stderr
    )


def test_double_dash_ends_the_options(run, tmp_path: Path) -> None:
    result = run("pull", "-o", "x.json", "--", TRACE_ID)
    assert result.code == 0, result.stderr
    assert (tmp_path / "x.json").exists()


def test_inspect_prints_the_tree(run, tmp_path: Path) -> None:
    (tmp_path / "inspect.cassette.json").write_text(json.dumps(CASSETTE), encoding="utf-8")
    result = run("inspect", "inspect.cassette.json")
    assert result.code == 0, result.stderr
    assert result.stdout.splitlines() == [
        f"Trace {TRACE_ID}  Weather Agent  ok  4 spans  1500 ms",
        "`- agent  weather-agent  ok  [a000000000000001]",
        "   |- llm  chat (gpt-4o-mini)  ok  120 in / 30 out tokens  [a000000000000002]",
        "   |- tool  get_weather  error  [a000000000000003]",
        "   `- llm  chat (gpt-4o-mini)  ok  160 in / 20 out tokens  [a000000000000004]",
    ]


def test_inspect_nests_shows_orphans_at_the_top_and_fills_in_what_is_missing(run, tmp_path: Path) -> None:
    cassette = {**CASSETTE, "trace": {"traceId": TRACE_ID, "name": None, "status": None, "durationMs": None,
                                      "spanCount": 1}, "spans": [
        cli_span(1, None, "root", "agent"),
        cli_span(2, ROOT, "child", "tool", tokens=(5, None)),
        cli_span(3, "a000000000000002", "grandchild", "llm", model="", tokens=(None, 7)),
        cli_span(5, "a00000000000000f", "orphan", "agent", status=None),  # its parent is not in the cassette
    ]}
    (tmp_path / "c.json").write_text(json.dumps(cassette), encoding="utf-8")
    assert run("inspect", "c.json").stdout.splitlines() == [
        f"Trace {TRACE_ID}  (no root)  ?  1 span",
        "|- agent  root  ok  [a000000000000001]",
        "|  `- tool  child  ok  5 in / ? out tokens  [a000000000000002]",
        "|     `- llm  grandchild  ok  ? in / 7 out tokens  [a000000000000003]",
        "`- agent  orphan  null  [a000000000000005]",
    ]


def test_inspect_prints_a_lone_surrogate_as_node_does(run, tmp_path: Path) -> None:
    (tmp_path / "odd.json").write_text(ANSWERS["000000000000000000000000000000dd"][1], encoding="utf-8")
    result = run("inspect", "odd.json")
    assert result.stdout.splitlines()[0] == (
        "Trace 000000000000000000000000000000dd  Météo ☂ \x01 \ufffd  ok  1 span  1500 ms"
    )


@pytest.mark.parametrize(("text", "message"), [
    ('{"format":"something-else"}', 'not a Reincarn8 cassette (its "format" is not "reincarn8.cassette")'),
    ('{"format":"reincarn8.cassette"}', "cassette version undefined is not supported; this CLI reads version 1"),
    ('{"format":"reincarn8.cassette","version":{"a":[1,"x  y"]}}',
     'cassette version {"a":[1,"x  y"]} is not supported; this CLI reads version 1'),
    ('{"format":"reincarn8.cassette","version":1}', 'the cassette has no "trace" with a traceId'),
    ('{"format":"reincarn8.cassette","version":1,"trace":{"traceId":"t"}}', 'the cassette has no "spans" list'),
    ('{"format":"reincarn8.cassette","version":1,"trace":{"traceId":"t"},"spans":[{"spanId":"a","name":"b"}]}',
     "span 0 has no spanId, name or kind"),
])
def test_inspect_says_what_is_wrong_with_a_cassette(run, tmp_path: Path, text: str, message: str) -> None:
    (tmp_path / "c.json").write_text(text, encoding="utf-8")
    result = run("inspect", "c.json")
    assert (result.code, result.stderr) == (1, f"reincarn8: c.json: {message}\n")


def test_inspect_fails_with_exit_1_on_a_missing_file_or_bad_json(run, tmp_path: Path) -> None:
    missing = run("inspect", "nope.json")
    # The OS error's reason alone: its str() would name the file a second time.
    assert (missing.code, missing.stderr) == (1, "reincarn8: Could not read nope.json: No such file or directory\n")
    (tmp_path / "bad.json").write_text("{ nope", encoding="utf-8")
    bad = run("inspect", "bad.json")
    assert bad.code == 1 and bad.stderr.startswith("reincarn8: bad.json is not JSON: ")
    (tmp_path / "nan.json").write_text('{"a": NaN}', encoding="utf-8")
    assert run("inspect", "nan.json").stderr.startswith("reincarn8: nan.json is not JSON: ")


#: (JSON text, what JSON.stringify(JSON.parse(text)) gives), produced by Node.
JS_NUMBERS = [
    ("0.00001", "0.00001"), ("0.000001", "0.000001"), ("1e-7", "1e-7"),
    ("123456789012345678901234", "1.2345678901234569e+23"), ("1e21", "1e+21"), ("1e20", "100000000000000000000"),
    ("12345678901234567890", "12345678901234567000"), ("-0.0", "0"), ("1.5e300", "1.5e+300"), ("0.1", "0.1"),
    ("2.5", "2.5"), ("100", "100"), ("1E2", "100"), ("3.0e-5", "0.00003"), ("1e400", "null"), ("-1e-400", "0"),
    ("9007199254740993", "9007199254740992"), ("1.0", "1"), ("-12.5e-9", "-1.25e-8"), ("5e-324", "5e-324"),
    ("1.7976931348623157e308", "1.7976931348623157e+308"), ("0.1234567890123456789", "0.12345678901234568"),
]


@pytest.mark.parametrize(("text", "expected"), JS_NUMBERS)
def test_numbers_are_written_as_javascript_writes_them(text: str, expected: str) -> None:
    assert _cli.js_stringify(_cli.parse_json(text)) == expected


def test_slug() -> None:
    assert _cli.slug("Weather agent!") == "weather-agent"
    assert _cli.slug(None) == _cli.slug("!!!") == "trace"
    assert _cli.slug("a" * 59 + "-b") == "a" * 59
    assert _cli.slug("  Météo: 2 days  ") == "m-t-o-2-days"


def old_render_tree(cassette: dict[str, Any]) -> list[str]:
    """render_tree as it was, recursive: kept to check the iterative one against."""
    trace, spans = cassette["trace"], cassette["spans"]
    ids = {span["spanId"] for span in spans}
    children: dict[str | None, list[dict[str, Any]]] = {}
    for span in spans:
        parent = span.get("parentSpanId")
        key = parent if isinstance(parent, str) and parent in ids else None
        children.setdefault(key, []).append(span)
    duration_ms = trace.get("durationMs", _cli.UNDEFINED)
    duration = "" if duration_ms is None else f"  {_cli.js_text(duration_ms)} ms"
    name = trace.get("name")
    status = trace.get("status")
    count = trace.get("spanCount", _cli.UNDEFINED)
    lines = [
        f"Trace {trace['traceId']}  {'(no root)' if name is None else _cli.js_text(name)}  "
        f"{'?' if status is None else _cli.js_text(status)}  {_cli.js_text(count)} span{'' if count == 1 else 's'}"
        f"{duration}"
    ]

    def visit(span: dict[str, Any], prefix: str, last: bool) -> None:
        model = span.get("model")
        shown_model = f" ({model})" if isinstance(model, str) and model != "" else ""
        lines.append(
            f"{prefix}{'`- ' if last else '|- '}{span['kind']}  {span['name']}{shown_model}  "
            f"{_cli.js_text(span.get('status', _cli.UNDEFINED))}{_cli._tokens(span)}  [{span['spanId']}]"
        )
        kids = children.get(span["spanId"], [])
        for index, child in enumerate(kids):
            visit(child, f"{prefix}{'   ' if last else '|  '}", index == len(kids) - 1)

    roots = children.get(None, [])
    for index, root in enumerate(roots):
        visit(root, "", index == len(roots) - 1)
    return lines


@pytest.mark.parametrize("seed", range(100))
def test_the_tree_is_drawn_as_the_recursive_version_drew_it(seed: int) -> None:
    import random

    rng = random.Random(seed)
    spans: list[dict[str, Any]] = []
    for index in range(1 + rng.randrange(40)):
        roll = rng.random()
        parent = None if index == 0 or roll < 0.1 else "f" * 16 if roll < 0.2 else rng.choice(spans)["spanId"]
        spans.append(cli_span(
            index, parent, rng.choice(["chat", "search", "plan"]), rng.choice(["llm", "tool", "agent", "function"]),
            rng.choice(["ok", "error"]), rng.choice([None, "", "gpt-4o"]),
            (rng.choice([None, 12]), rng.choice([None, 3])),
        ))
        spans[-1]["spanId"] = f"{index:016x}"
    cassette = {**CASSETTE, "spans": spans}
    assert _cli.render_tree(cassette) == old_render_tree(cassette), f"seed {seed}"


def test_the_tree_ends_when_spans_share_an_id() -> None:
    # read_cassette rejects a shared id (see fixtures/cli-inspect-cases.json); render_tree is safe on its own: B has
    # A's id and A as its parent, so it is its own child, and each id's children are drawn once.
    spans = [cli_span(1, None, "a", "agent"), cli_span(1, ROOT, "b", "tool")]
    assert _cli.render_tree({**CASSETTE, "spans": spans})[1:] == [
        "`- agent  a  ok  [a000000000000001]",
        "   `- tool  b  ok  [a000000000000001]",
    ]


HELP_CASES = json.loads((Path(__file__).parents[2] / "fixtures" / "cli-help-cases.json").read_text("utf-8"))


@pytest.mark.parametrize("case", HELP_CASES, ids=[case["name"] for case in HELP_CASES])
def test_the_help_is_printed_where_the_shared_cases_say(run, case: dict[str, Any]) -> None:
    # Both CLIs check these cases (packages/cli/test reads the same file): which arguments print the help, the same
    # text as --help alone, and the exit code.
    result = run(*case["argv"])
    assert result.code == case["code"], result.stderr
    if case["help"]:
        assert (result.stdout, result.stderr) == (run("--help").stdout, "")
    else:
        assert result.stdout == ""


INSPECT_CASES = json.loads((Path(__file__).parents[2] / "fixtures" / "cli-inspect-cases.json").read_text("utf-8"))


@pytest.mark.parametrize("case", INSPECT_CASES, ids=[case["name"] for case in INSPECT_CASES])
def test_inspect_prints_what_the_shared_cases_say(run, tmp_path: Path, case: dict[str, Any]) -> None:
    # Both CLIs check these cases (packages/cli/test reads the same file): the tree, its depth cap, and the
    # sentences for spans that share an id or never reach a root.
    (tmp_path / "cassette.json").write_text(json.dumps(case["cassette"]), encoding="utf-8")
    result = run("inspect", "cassette.json")
    assert (result.code, result.stdout, result.stderr) == (
        case["code"], case.get("stdout", ""), case.get("stderr", "")
    )


@pytest.mark.parametrize(("depth", "kinds"), [(2000, ("agent", "function")), (5000, ("function",))],
                         ids=["2000-deep agent and function chain", "5000-deep"])
def test_inspect_draws_a_deep_tree(run, tmp_path: Path, depth: int, kinds: tuple[str, ...]) -> None:
    # The recursive version stopped at Python's recursion limit (about 1,000 levels): a real 2,000-deep chain of
    # agent and function spans printed "maximum recursion depth exceeded".
    spans = [cli_span(0, None, "agent", "agent")]
    spans[0]["spanId"] = f"{0:016x}"
    for index in range(1, depth):
        spans.append(cli_span(index, f"{index - 1:016x}", f"level{index}", kinds[index % len(kinds)]))
        spans[-1]["spanId"] = f"{index:016x}"
    (tmp_path / "deep.json").write_text(json.dumps({**CASSETTE, "spans": spans}), encoding="utf-8")
    result = run("inspect", "deep.json")
    lines = result.stdout.splitlines()
    assert result.code == 0 and len(lines) == depth + 1
    last = depth - 1
    # Past MAX_DRAWN_DEPTH (32) levels, a line keeps 32 levels of drawing and says its depth.
    assert lines[-1] == " " * 96 + f"`- [depth {last}] {kinds[last % len(kinds)]}  level{last}  ok  [{last:016x}]"
    assert max(len(line) for line in lines) < 160  # 96 of drawing, then the span's text and its "  [<id>]"


@pytest.mark.parametrize("seed", range(50))
def test_pull_streams_the_file_as_js_stringify_writes_it(seed: int) -> None:
    import io
    import random

    rng = random.Random(seed)
    scalars = [None, True, False, 0, -0.0, 1e-7, 2**60, 1.5, "", "\u00e9", "\U0001F327", "\udc00", 'q"\\\n', "x" * 50]

    def value(depth: int) -> Any:
        roll = rng.random()
        if depth > 6 or roll < 0.4:
            return rng.choice(scalars)
        if roll < 0.7:
            return [value(depth + 1) for _ in range(rng.randrange(4))]
        return {rng.choice(["a", "\u00e9", "k\"", "\udc00", str(n)]): value(depth + 1) for n in range(rng.randrange(4))}

    for _ in range(20):
        item = value(0)
        out = io.StringIO()
        _cli.write_js_json(out, item)
        assert out.getvalue() == _cli.js_stringify(item)


def test_pull_streams_a_large_file_in_pieces_with_the_same_text() -> None:
    import io

    class Writes(io.StringIO):
        count = 0

        def write(self, text: str) -> int:
            self.count += 1
            return super().write(text)

    item = {"spans": [{"spanId": f"{n:016x}", "input": {"text": "\u00e9t\u00e9 " * 400}} for n in range(1500)]}
    out = Writes()
    _cli.write_js_json(out, item)
    assert out.count >= 3 and out.getvalue() == _cli.js_stringify(item)
