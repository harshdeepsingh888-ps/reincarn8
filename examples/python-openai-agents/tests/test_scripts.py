"""What main.py and replay.py print: the replay command, and each replayed step's time."""

from __future__ import annotations

import os
import sys
from types import SimpleNamespace

import config
import main
import pytest
import replay


def step(mode: str, duration_ms: float | None) -> SimpleNamespace:
    return SimpleNamespace(mode=mode, duration_ms=duration_ms)


def test_a_served_step_shows_the_time_serving_took() -> None:
    # Serving is not free: the provider's response object is built from the recording.
    assert replay.describe(step("cached", 41.4)) == "served from recording (41 ms, $0)"
    assert replay.describe(step("cached", None)) == "served from recording ($0)"
    assert replay.describe(step("live", 20.6)) == "ran live (21 ms)"


def test_the_replay_hint_names_the_python_running_main(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    venv_python = tmp_path / ".venv" / "bin" / "python"
    monkeypatch.setattr(sys, "executable", str(venv_python))
    monkeypatch.chdir(tmp_path)
    assert main.interpreter() == os.path.join(".venv", "bin", "python")

    elsewhere = tmp_path / "other"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    assert main.interpreter() == str(venv_python)


def test_a_python_beside_main_is_named_as_a_path(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "executable", str(tmp_path / "python"))
    monkeypatch.chdir(tmp_path)
    assert main.interpreter() == os.path.join(".", "python")


def test_a_path_with_spaces_is_quoted(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    spaced = tmp_path / "my envs" / "python"
    elsewhere = tmp_path / "other"
    elsewhere.mkdir()
    monkeypatch.setattr(sys, "executable", str(spaced))
    monkeypatch.chdir(elsewhere)
    assert main.interpreter() == f'"{spaced}"'


def test_the_api_is_called_at_127_0_0_1_and_the_viewer_opened_at_localhost(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("REINCARN8_BASE_URL", raising=False)
    monkeypatch.delenv("PORT", raising=False)
    assert config.base_url() == "http://127.0.0.1:4000"
    assert config.viewer_url() == "http://localhost:4000"

    monkeypatch.setenv("REINCARN8_BASE_URL", "http://127.0.0.1:4100/")
    assert config.viewer_url() == "http://localhost:4100"


@pytest.mark.parametrize(
    "url", ["https://traces.example.com", "http://127.0.0.10:4000", "http://127.0.0.1.nip.io", "https://traces.example.com/at"]
)
def test_another_servers_address_is_used_as_it_is(url: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("REINCARN8_BASE_URL", f"{url}/")
    assert config.base_url() == config.viewer_url() == url


@pytest.mark.parametrize("port", ["", "abc", "0", "70000", "41.5", "٤١٠٠"])
def test_without_a_base_url_the_server_is_the_repositorys_on_its_port(
    port: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("REINCARN8_BASE_URL", raising=False)
    monkeypatch.setenv("PORT", "4100")
    assert config.base_url() == "http://127.0.0.1:4100"
    assert config.viewer_url() == "http://localhost:4100"
    monkeypatch.setenv("REINCARN8_BASE_URL", "http://127.0.0.1:5000")
    assert config.base_url() == "http://127.0.0.1:5000"
    monkeypatch.delenv("REINCARN8_BASE_URL")
    monkeypatch.setenv("PORT", port)
    assert config.base_url() == "http://127.0.0.1:4000"


def test_nothing_sent_says_where_it_should_have_gone_and_links_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("REINCARN8_BASE_URL", raising=False)
    monkeypatch.setenv("PORT", "4100")
    trace = "e1d55672316a44ac0881f7b9636d65bb"
    assert main.run_summary(trace, 0, 5) == [
        f"Trace ID: {trace} (0 spans sent, 5 dropped)",
        "",
        "Nothing reached the server at http://127.0.0.1:4100. Is it running (npm start)? "
        "Is REINCARN8_BASE_URL right?",
    ]


class Sent(Exception):
    """Stops a script once it has made its Reincarn8, so a test sees where it would send."""


@pytest.mark.parametrize("script", ["main", "replay"])
def test_both_scripts_send_to_the_server_on_the_root_envs_port(script: str, monkeypatch: pytest.MonkeyPatch) -> None:
    # Reincarn8() alone would send to 4000: the SDK reads REINCARN8_BASE_URL, not PORT.
    monkeypatch.delenv("REINCARN8_BASE_URL", raising=False)
    monkeypatch.setenv("PORT", "4100")
    monkeypatch.setenv("REINCARN8_API_KEY", "at_test")
    module = main if script == "main" else replay
    monkeypatch.setattr(module, "load_root_env", lambda: None)
    seen: list[str | None] = []

    def made(**options: object) -> None:
        seen.append(options.get("base_url"))
        raise Sent

    monkeypatch.setattr(module, "Reincarn8", made)
    with pytest.raises(Sent):
        main.main() if script == "main" else replay.main(["e1d55672316a44ac0881f7b9636d65bb"])
    assert seen == ["http://127.0.0.1:4100"]


def test_the_viewer_link_comes_first_then_the_replay_command(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("REINCARN8_BASE_URL", raising=False)
    monkeypatch.delenv("PORT", raising=False)
    monkeypatch.setattr(main, "interpreter", lambda: "python")
    trace = "e1d55672316a44ac0881f7b9636d65bb"
    assert main.run_summary(trace, 4, 0) == [
        f"Trace ID: {trace} (4 spans sent, 0 dropped)",
        "",
        "Open it in the web UI:",
        f"  http://localhost:4000/traces/{trace}",
        "",
        "Or replay it from the failed get_weather call, with the weather API fixed:",
        f"  python replay.py {trace}",
    ]
