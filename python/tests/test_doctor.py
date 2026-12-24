"""`python -m reincarn8 doctor`: each check's ok, warn and FAIL, the key withheld from a plain-http server elsewhere,
the key never printed, and the shared text in fixtures/contract/doctor.json. A fake fetch stands in for the server:
no test touches the network."""

from __future__ import annotations

import io
import json
import platform
import socket
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any

import pytest

from reincarn8 import _cli
from reincarn8 import _doctor_messages as m
from reincarn8._doctor import doctor
from reincarn8._replay_messages import dotenv_key_hint
from reincarn8._version import SDK_VERSION
from reincarn8.testing import record_mode

REPO = Path(__file__).resolve().parents[2]
CONTRACT = json.loads((REPO / "fixtures" / "contract" / "doctor.json").read_text(encoding="utf-8"))

# Long and distinctive: no line may hold it, or any 4 characters of it in a row.
KEY = "kq7Zx9Wv3Tm2Pj8Lc5Nd4Hg6Rb1Yf0"
LOCAL = "http://127.0.0.1:4000"


class FakeServer:
    """Answers by path: (status, body), or an exception to raise. Records each request's URL and headers."""

    def __init__(self, routes: dict[str, Any] | None = None) -> None:
        self.routes = {"/health": (200, '{"status":"ok"}'), m.KEY_CHECK_PATH: (200, '{"estimating":true}'),
                       **(routes or {})}
        self.requests: list[tuple[str, dict[str, str]]] = []

    def __call__(self, url: str, headers: dict[str, str]) -> tuple[int, str]:
        self.requests.append((url, dict(headers)))
        path = "/" + url.split("://", 1)[1].split("/", 1)[1]
        answer = self.routes[path]
        if isinstance(answer, BaseException):
            raise answer
        return answer


def run(tmp_path: Path, env: dict[str, str] | None = None, dotenv: str | None = None,
        server: FakeServer | None = None, args: tuple[str, ...] = ()) -> tuple[dict[str, tuple[str, str]], list[str],
                                                                           int, FakeServer]:
    """doctor's checks by name (status, detail), its lines, its exit code, and the fake server."""
    if dotenv is not None:
        (tmp_path / ".env").write_text(dotenv, encoding="utf-8")
    server = server or FakeServer()
    lines, code = doctor(list(args), {"REINCARN8_API_KEY": KEY} if env is None else env, str(tmp_path), server)
    checks = {}
    for line in lines:
        status, rest = line[:4].strip(), line[6:]
        check, sep, detail = rest.partition(": ")
        if sep and status in (m.OK, m.WARN, m.FAIL) and line[4:6] == "  ":
            checks[check] = (status, detail)
    return checks, lines, code, server


# -- the shared text -------------------------------------------------------------------------------------------


@pytest.mark.parametrize("case", CONTRACT["cases"], ids=[case["name"] for case in CONTRACT["cases"]])
def test_the_contract_cases(case: dict[str, Any]) -> None:
    assert getattr(m, case["builder"])(*case["args"]) == case["expected"]


def test_the_contract_names_every_builder_and_check_and_is_ascii() -> None:
    builders = {name for name in vars(m) if name.endswith(("_detail", "_line", "_more", "_summary", "_commands",
                                                           "_error", "_reason")) or name == "quoted"}
    assert builders == {case["builder"] for case in CONTRACT["cases"]}
    assert CONTRACT["checks"] == [m.SERVER_URL, m.REACHABLE, m.API_KEY, m.KEY_ACCEPTED, m.TRANSPORT, m.RECORD_MODE,
                                  m.VERSIONS]
    assert CONTRACT["keyCheckPath"] == m.KEY_CHECK_PATH
    assert json.dumps(CONTRACT, ensure_ascii=False).isascii()


def test_the_invalid_record_mode_line_is_record_modes_wording_with_json_quotes_and_the_value_as_typed() -> None:
    with pytest.raises(ValueError) as raised:
        record_mode({"REINCARN8_RECORD": "sometimes"})
    assert str(raised.value).replace("'sometimes'", '"sometimes"') == m.record_invalid_detail("sometimes")
    assert m.record_invalid_detail("Bogus") == 'REINCARN8_RECORD must be one of none, missing, all, not "Bogus"'
    assert m.doctor_usage_error("--bogus") == 'doctor takes no arguments but --allow-insecure, not "--bogus"'


def test_the_key_hint_is_the_sdks() -> None:
    assert m.key_only_in_dotenv_detail().endswith(dotenv_key_hint())


# -- everything fine -----------------------------------------------------------------------------------------------


def test_a_working_setup_is_all_ok_in_order_and_exits_0(tmp_path: Path) -> None:
    checks, lines, code, server = run(tmp_path)
    assert code == 0
    assert list(checks) == CONTRACT["checks"]
    assert {status for status, _ in checks.values()} == {m.OK}
    assert lines[0] == m.doctor_line(m.OK, m.SERVER_URL, m.server_url_detail(LOCAL, "default"))
    assert checks[m.KEY_ACCEPTED] == (m.OK, m.key_accepted_detail())
    versions = m.versions_detail("reincarn8", SDK_VERSION, "Python", platform.python_version())
    assert checks[m.VERSIONS] == (m.OK, versions)
    assert lines[-1] == "Every check passed."
    assert [url for url, _ in server.requests] == [f"{LOCAL}/health", f"{LOCAL}/v1/pricing"]
    assert "Authorization" not in server.requests[0][1], "the health check doesn't carry the key"
    assert server.requests[1][1]["Authorization"] == f"Bearer {KEY}"


# -- 1. the server URL ---------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("env", "dotenv", "url", "source"),
    [
        ({}, None, LOCAL, "default"),
        ({"REINCARN8_BASE_URL": "https://r8.example.test/"}, None, "https://r8.example.test", "env-url"),
        ({}, "REINCARN8_BASE_URL=http://127.0.0.1:5000\n", "http://127.0.0.1:5000", "dotenv-url"),
        ({"PORT": "4300"}, None, "http://127.0.0.1:4300", "env-port"),
        ({}, "PORT=4400\n", "http://127.0.0.1:4400", "dotenv-port"),
        # The environment wins over ./.env, key by key, and an empty REINCARN8_BASE_URL falls through to PORT.
        ({"REINCARN8_BASE_URL": "http://127.0.0.1:5100"}, "REINCARN8_BASE_URL=http://127.0.0.1:5000\n",
         "http://127.0.0.1:5100", "env-url"),
        ({"REINCARN8_BASE_URL": ""}, "REINCARN8_BASE_URL=http://127.0.0.1:5000\nPORT=4400\n",
         "http://127.0.0.1:4400", "dotenv-port"),
        ({"PORT": "abc"}, "PORT=4400\n", LOCAL, "default"),
    ],
)
def test_the_server_url_is_pulls_and_says_where_it_came_from(
    tmp_path: Path, env: dict[str, str], dotenv: str | None, url: str, source: str
) -> None:
    checks, _, _, server = run(tmp_path, {"REINCARN8_API_KEY": KEY, **env}, dotenv)
    assert checks[m.SERVER_URL] == (m.OK, m.server_url_detail(url, source))
    assert server.requests[0][0] == f"{url}/health"
    # pull's own rule agrees.
    merged = _cli.with_dot_env({"REINCARN8_API_KEY": KEY, **env}, str(tmp_path))
    assert _cli.server_url(merged) == url


@pytest.mark.parametrize(
    ("url", "shown"),
    [
        ("https://me:hunter22@r8.test:8443/", "https://r8.test:8443"),
        ("http://me:hunter22@127.0.0.1:4210", "http://127.0.0.1:4210"),
        ("http://me@127.0.0.1:4210", "http://127.0.0.1:4210"),
    ],
)
def test_a_user_or_password_in_the_url_fails_once_and_nothing_is_sent(tmp_path: Path, url: str, shown: str) -> None:
    checks, lines, code, server = run(tmp_path, {"REINCARN8_API_KEY": KEY, "REINCARN8_BASE_URL": url})
    assert code == 1
    assert checks[m.SERVER_URL] == (m.FAIL, m.server_url_credentials_detail(shown, "env-url"))
    assert checks[m.REACHABLE] == (m.WARN, m.skipped_bad_url_detail())
    assert checks[m.KEY_ACCEPTED] == (m.WARN, m.skipped_bad_url_detail())
    assert server.requests == [], "nothing is sent to a URL with a user:password@"
    assert [status for status, _ in checks.values()].count(m.FAIL) == 1
    assert lines[-1] == m.doctor_summary(1, 2)
    assert list(checks) == CONTRACT["checks"]
    assert not any("hunter22" in line for line in lines)
    assert lines[0].startswith("FAIL  server URL: ") and "me@" not in lines[0] and "me:" not in lines[0]


# -- 2. reachable --------------------------------------------------------------------------------------------------


REFUSED, TIMEOUT = m.no_answer_reason("refused"), m.no_answer_reason("timeout")
NO_ANSWERS = [
    (ConnectionRefusedError(111, "Connection refused"), REFUSED),
    (urllib.error.URLError(ConnectionRefusedError(10061, "No connection could be made")), REFUSED),
    (TimeoutError("timed out"), TIMEOUT),
    (urllib.error.URLError(TimeoutError("timed out")), TIMEOUT),
    (urllib.error.URLError(socket.gaierror(-2, "Name or service not known")),
     m.no_answer_reason("not_found", "127.0.0.1")),
    (urllib.error.URLError(OSError("something else")), m.no_answer_reason("other", "something else")),
    (ValueError("unknown url type"), m.no_answer_reason("other", "unknown url type")),
]


@pytest.mark.parametrize(
    ("error", "reason"), NO_ANSWERS, ids=[f"{type(e).__name__}-{i}" for i, (e, _) in enumerate(NO_ANSWERS)]
)
def test_no_answer_fails_prints_the_start_commands_and_skips_the_key_check(
    tmp_path: Path, error: Exception, reason: str
) -> None:
    checks, lines, code, server = run(tmp_path, server=FakeServer({"/health": error}))
    assert code == 1
    assert checks[m.REACHABLE] == (m.FAIL, m.unreachable_detail(LOCAL, reason))
    start = lines.index(m.doctor_line(m.FAIL, m.REACHABLE, m.unreachable_detail(LOCAL, reason)))
    assert lines[start + 1:start + 1 + len(m.start_commands())] == [m.doctor_more(line) for line in m.start_commands()]
    assert checks[m.KEY_ACCEPTED] == (m.WARN, m.key_skipped_unreachable_detail())
    assert len(server.requests) == 1, "the key isn't sent to a server that didn't answer"


def test_the_start_commands_are_the_readmes() -> None:
    readme = (REPO / "README.md").read_text(encoding="utf-8")
    quickstart = readme.split("## Quickstart: the first 10 minutes", 1)[1].split("\n## ", 1)[0]
    for command in ("docker compose up -d --wait", "npm start", "npm install", "npm run build", "npm run db:migrate"):
        assert f"   {command}\n" in quickstart, command
    assert "  docker compose up -d --wait" in m.start_commands() and "  npm start" in m.start_commands()


def test_a_health_status_other_than_200_fails(tmp_path: Path) -> None:
    checks, _, code, _ = run(tmp_path, server=FakeServer({"/health": (404, "Not Found")}))
    assert (code, checks[m.REACHABLE]) == (1, (m.FAIL, m.health_status_detail(LOCAL, 404)))
    assert checks[m.KEY_ACCEPTED] == (m.WARN, m.key_skipped_unreachable_detail())


def test_a_version_in_the_health_answer_is_shown(tmp_path: Path) -> None:
    checks, _, _, _ = run(tmp_path, server=FakeServer({"/health": (200, '{"status":"ok","version":"0.2.0"}')}))
    assert checks[m.REACHABLE] == (m.OK, m.reachable_detail(LOCAL, "0.2.0"))


# -- 3. the API key ------------------------------------------------------------------------------------------------


def test_a_key_only_in_dotenv_warns_with_the_sdk_hint_and_is_still_checked(tmp_path: Path) -> None:
    checks, _, code, server = run(tmp_path, {}, f"REINCARN8_API_KEY={KEY}\n")
    assert code == 0
    assert checks[m.API_KEY] == (m.WARN, m.key_only_in_dotenv_detail())
    assert checks[m.KEY_ACCEPTED] == (m.OK, m.key_accepted_detail())
    assert server.requests[1][1]["Authorization"] == f"Bearer {KEY}"


@pytest.mark.parametrize(
    ("env", "dotenv"),
    [
        ({}, None),
        ({}, "REINCARN8_API_KEY=\n"),
    ],
)
def test_no_key_fails_and_skips_the_key_check(tmp_path: Path, env: dict[str, str], dotenv: str | None) -> None:
    checks, _, code, server = run(tmp_path, env, dotenv)
    assert code == 1
    assert checks[m.API_KEY] == (m.FAIL, m.key_missing_detail())
    assert checks[m.KEY_ACCEPTED] == (m.WARN, m.key_skipped_missing_detail())
    assert len(server.requests) == 1


@pytest.mark.parametrize(
    ("value", "dotenv", "hides"),
    [
        ("", None, False),
        (" ", "REINCARN8_API_KEY=\n", False),
        # An empty key in the environment wins over ./.env, as it does for pull: say so.
        ("", f"REINCARN8_API_KEY={KEY}\n", True),
    ],
)
def test_an_empty_key_in_the_environment_says_so_and_whether_it_hides_dotenvs(
    tmp_path: Path, value: str, dotenv: str | None, hides: bool
) -> None:
    checks, _, code, server = run(tmp_path, {"REINCARN8_API_KEY": value}, dotenv)
    assert code == 1
    assert checks[m.API_KEY] == (m.FAIL, m.key_empty_detail(hides))
    assert checks[m.KEY_ACCEPTED] == (m.WARN, m.key_skipped_missing_detail())
    assert len(server.requests) == 1


# -- 4. key accepted -----------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("answer", "expected"),
    [
        ((401, '{"error":{"code":"UNAUTHORIZED","message":"Missing, malformed, unknown or revoked API key"}}'),
         m.key_refused_detail(401, "Missing, malformed, unknown or revoked API key")),
        ((403, ""), m.key_refused_detail(403, None)),
        ((500, '{"error":{"message":"Internal error"}}'), m.key_check_status_detail(500, "Internal error")),
        (TimeoutError("timed out"), m.key_check_unreachable_detail(m.no_answer_reason("timeout"))),
        (ConnectionRefusedError(), m.key_check_unreachable_detail(m.no_answer_reason("refused"))),
    ],
)
def test_a_refused_key_or_a_failed_check_fails_with_the_servers_message(
    tmp_path: Path, answer: Any, expected: str
) -> None:
    checks, _, code, _ = run(tmp_path, server=FakeServer({m.KEY_CHECK_PATH: answer}))
    assert (code, checks[m.KEY_ACCEPTED]) == (1, (m.FAIL, expected))


# -- 5. the transport, and the key withheld ------------------------------------------------------------------------


@pytest.mark.parametrize("url", ["http://localhost:4000", "http://[::1]:4000", "http://127.0.0.1:4000"])
def test_plain_http_to_this_machine_is_ok_and_the_key_is_sent(tmp_path: Path, url: str) -> None:
    checks, _, _, server = run(tmp_path, {"REINCARN8_API_KEY": KEY, "REINCARN8_BASE_URL": url})
    assert checks[m.TRANSPORT] == (m.OK, m.transport_loopback_detail())
    assert checks[m.KEY_ACCEPTED] == (m.OK, m.key_accepted_detail())
    assert len(server.requests) == 2


def test_https_elsewhere_is_ok_and_the_key_is_sent(tmp_path: Path) -> None:
    checks, _, _, server = run(tmp_path, {"REINCARN8_API_KEY": KEY, "REINCARN8_BASE_URL": "https://r8.example.test"})
    assert checks[m.TRANSPORT] == (m.OK, m.transport_https_detail())
    assert server.requests[1][1]["Authorization"] == f"Bearer {KEY}"


def test_plain_http_elsewhere_warns_and_withholds_the_key_unless_allowed(tmp_path: Path) -> None:
    env = {"REINCARN8_API_KEY": KEY, "REINCARN8_BASE_URL": "http://10.0.0.5:4000"}
    checks, lines, code, server = run(tmp_path, env)
    assert code == 0
    assert checks[m.KEY_ACCEPTED] == (m.WARN, m.key_withheld_detail())
    assert checks[m.TRANSPORT] == (m.WARN, m.transport_insecure_detail("10.0.0.5"))
    assert [url for url, _ in server.requests] == ["http://10.0.0.5:4000/health"]
    assert all("Authorization" not in headers for _, headers in server.requests), "the key was not sent"
    assert lines[-1] == m.doctor_summary(0, 2)

    checks, _, _, server = run(tmp_path, env, args=("--allow-insecure",))
    assert checks[m.KEY_ACCEPTED] == (m.OK, m.key_accepted_detail())
    assert checks[m.TRANSPORT] == (m.WARN, m.transport_insecure_detail("10.0.0.5"))
    assert server.requests[1][1]["Authorization"] == f"Bearer {KEY}"


# -- 6. the record mode --------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (None, (m.OK, m.record_unset_detail())),
        ("", (m.OK, m.record_unset_detail())),
        ("none", (m.OK, m.record_none_detail())),
        ("missing", (m.WARN, m.record_records_detail("missing"))),
        (" ALL ", (m.WARN, m.record_records_detail("all"))),
        (" Bogus ", (m.FAIL, m.record_invalid_detail("Bogus"))),
    ],
)
def test_the_record_mode(tmp_path: Path, value: str | None, expected: tuple[str, str]) -> None:
    env = {"REINCARN8_API_KEY": KEY, **({} if value is None else {"REINCARN8_RECORD": value})}
    checks, _, code, _ = run(tmp_path, env)
    assert checks[m.RECORD_MODE] == expected
    assert code == (1 if expected[0] == m.FAIL else 0)


def test_record_mode_is_read_from_the_environment_only(tmp_path: Path) -> None:
    checks, _, _, _ = run(tmp_path, dotenv="REINCARN8_RECORD=all\n")
    assert checks[m.RECORD_MODE] == (m.OK, m.record_unset_detail())


# -- the key is never printed --------------------------------------------------------------------------------------


def slices(text: str, size: int = 4) -> set[str]:
    return {text[i:i + size] for i in range(len(text) - size + 1)}


@pytest.mark.parametrize(
    ("env", "dotenv", "server"),
    [
        (None, None, None),
        ({}, f"REINCARN8_API_KEY={KEY}\n", None),
        ({"REINCARN8_API_KEY": KEY, "REINCARN8_BASE_URL": "http://10.0.0.5:4000"}, None, None),
        (None, None, FakeServer({"/health": OSError(f"refused, key {KEY}")})),
        (None, None, FakeServer({"/health": urllib.error.URLError(OSError(f"odd failure with {KEY}"))})),
        # A server that echoes the key in its message: the line still doesn't show it.
        (None, None, FakeServer({m.KEY_CHECK_PATH: (401, json.dumps({"error": {"message": f"bad key {KEY}"}}))})),
        (None, None, FakeServer({m.KEY_CHECK_PATH: OSError(f"failed sending {KEY}")})),
    ],
)
def test_no_part_of_the_key_is_ever_printed(tmp_path: Path, env: Any, dotenv: Any, server: Any) -> None:
    _, lines, _, _ = run(tmp_path, env, dotenv, server)
    output = "\n".join(lines)
    assert KEY not in output
    assert [piece for piece in slices(KEY) if piece in output] == []


def test_the_output_is_ascii(tmp_path: Path) -> None:
    _, lines, _, _ = run(tmp_path, server=FakeServer({"/health": OSError("refus\u00e9 \u2013 \u65e0")}))
    assert all(line.isascii() for line in lines)


# -- the command ---------------------------------------------------------------------------------------------------


def call(argv: list[str], env: dict[str, str], server: FakeServer, cwd: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.chdir(cwd)
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = _cli.main(argv, env, server)
    return code, out.getvalue(), err.getvalue()


def test_main_runs_doctor_and_exits_with_its_code(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    code, out, err = call(["doctor"], {"REINCARN8_API_KEY": KEY}, FakeServer(), tmp_path, monkeypatch)
    assert (code, err) == (0, "")
    assert out.splitlines()[0].startswith("ok    server URL: ")
    assert out.endswith("Every check passed.\n")
    code, out, _ = call(["doctor"], {}, FakeServer(), tmp_path, monkeypatch)
    assert code == 1 and "FAIL  API key: " in out
    assert KEY not in out


def test_doctor_with_another_argument_is_a_usage_error(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    code, out, err = call(["doctor", "--allow-insecure", "--verbose"], {}, FakeServer(), tmp_path, monkeypatch)
    assert (code, out) == (2, "")
    assert err == 'reincarn8: doctor takes no arguments but --allow-insecure, not "--verbose"\n'


def test_the_help_lists_doctor_and_doctor_help_prints_it(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    code, out, _ = call(["--help"], {}, FakeServer(), tmp_path, monkeypatch)
    assert code == 0
    assert "  python -m reincarn8 doctor [--allow-insecure]\n" in out
    assert out == _cli.full_help()
    head, tail = _cli.HELP.split("Exit codes:")
    assert out.startswith(head) and out.endswith("Exit codes:" + tail)
    assert call(["doctor", "-h"], {}, FakeServer(), tmp_path, monkeypatch)[1] == out


# -- the real fetch, against servers on this machine ---------------------------------------------------------------


@pytest.fixture
def redirecting():
    """Two servers on this machine: the first answers every request with a 302 to the second, which records the
    Authorization header of anything that reaches it."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    seen: list[str | None] = []

    class Catch(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            seen.append(self.headers.get("Authorization"))
            self.send_response(200)
            self.send_header("Content-Length", "15")
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}')

    catch = HTTPServer(("127.0.0.1", 0), Catch)

    class Redirect(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            if self.path == "/health":
                Catch.do_GET(self)  # type: ignore[arg-type]
                seen.pop()
                return
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{catch.server_port}{self.path}")
            self.send_header("Content-Length", "0")
            self.end_headers()

    redirect = HTTPServer(("127.0.0.1", 0), Redirect)
    for server in (catch, redirect):
        threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{redirect.server_port}", seen
    for server in (catch, redirect):
        server.shutdown()
        server.server_close()


def test_the_real_fetch_reports_a_redirect_and_never_follows_it_with_the_key(tmp_path: Path, redirecting) -> None:
    from reincarn8._doctor import urllib_fetch

    url, seen = redirecting
    assert urllib_fetch(f"{url}/v1/pricing", {"Authorization": f"Bearer {KEY}"})[0] == 302
    lines, code = doctor([], {"REINCARN8_API_KEY": KEY, "REINCARN8_BASE_URL": url}, str(tmp_path), urllib_fetch)
    assert code == 1
    assert m.doctor_line(m.FAIL, m.KEY_ACCEPTED, m.key_check_status_detail(302, None)) in lines
    assert seen == [], "the key never reached the redirect's target"


def test_a_password_in_the_url_is_never_printed_or_sent_with_the_real_fetch(tmp_path: Path) -> None:
    from reincarn8._doctor import urllib_fetch

    calls: list[str] = []

    def fetch(url: str, headers: dict[str, str]) -> tuple[int, str]:
        calls.append(url)
        return urllib_fetch(url, headers)

    env = {"REINCARN8_API_KEY": KEY, "REINCARN8_BASE_URL": "https://me:pw123@r8host.invalid/"}
    lines, code = doctor([], env, str(tmp_path), fetch)
    assert (code, calls) == (1, [])
    assert "pw123" not in "\n".join(lines)


def test_a_key_with_non_ascii_characters_is_masked_before_the_ascii_pass(tmp_path: Path) -> None:
    key = "kq7ZxéWv3Tm2中Pj8Lc5"
    server = FakeServer({m.KEY_CHECK_PATH: (401, json.dumps({"error": {"message": f"bad key {key}"}}))})
    lines, _ = doctor([], {"REINCARN8_API_KEY": key}, str(tmp_path), server)
    output = "\n".join(lines)
    assert "[REINCARN8_API_KEY]" in output
    ascii_key = key.encode("ascii", "replace").decode()
    assert [piece for piece in slices(ascii_key) if piece in output] == []
