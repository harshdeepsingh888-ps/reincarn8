"""The "disabled: no API key" message says when ./.env holds the key, which the CLI reads and the SDK doesn't. The SDK
never loads the file and never shows the value (packages/sdk/test/dotenv.test.ts checks the same in TypeScript)."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import pytest

from reincarn8 import Reincarn8
from reincarn8._dotenv import dotenv_has_api_key
from reincarn8._replay_messages import dotenv_key_hint

NO_KEY = "Reincarn8 is disabled: no API key. Pass api_key or set REINCARN8_API_KEY. Nothing is recorded"
HINTED = f"{NO_KEY}. {dotenv_key_hint()}"
# Long and distinctive, so it can't appear in a message by chance.
SECRET = "at_dotenv_value_9f3c1e7b5a2d4c6e8f0a1b3c5d7e9f1a3b5c7d9e_never_shown"

REPO = Path(__file__).resolve().parents[2]
CASES: list[dict[str, Any]] = [
    case
    for case in json.loads((REPO / "fixtures" / "cli-dotenv-cases.json").read_text(encoding="utf-8"))
    if case["dotenv"] is not None and "REINCARN8_API_KEY" not in case["env"]
]


@pytest.fixture
def folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("REINCARN8_API_KEY", raising=False)
    return tmp_path


def messages(folder: Path, dotenv: str | None, **options: Any) -> list[tuple[str, str]]:
    env_file = folder / ".env"
    if env_file.exists():
        env_file.unlink()
    if dotenv is not None:
        env_file.write_bytes(dotenv.encode("utf-8", "surrogatepass"))
    problems: list[Any] = []
    Reincarn8(logger=problems.append, **options)
    return [(p.type, p.message) for p in problems]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_the_clis_dotenv_cases_are_read_the_same_for_the_key(case: dict[str, Any], folder: Path) -> None:
    (folder / ".env").write_bytes(case["dotenv"].encode("utf-8"))
    assert dotenv_has_api_key() is (case["expect"].get("REINCARN8_API_KEY", "") != "")


def test_a_key_in_dotenv_adds_the_hint(folder: Path) -> None:
    assert messages(folder, f"# the CLI reads this\nREINCARN8_API_KEY={SECRET}\n") == [("disabled", HINTED)]
    assert HINTED == (
        "Reincarn8 is disabled: no API key. Pass api_key or set REINCARN8_API_KEY. Nothing is recorded."
        " REINCARN8_API_KEY is in ./.env, but the SDK reads only the environment: load the file first"
        " (node --env-file=.env, or python-dotenv's load_dotenv()), or pass apiKey/api_key."
    )


@pytest.mark.parametrize(
    "line",
    [f"REINCARN8_API_KEY={SECRET}", f'export REINCARN8_API_KEY="{SECRET}"', f"REINCARN8_API_KEY='{SECRET}' # mine"],
)
def test_the_value_is_never_in_the_message_and_the_file_is_not_loaded(folder: Path, line: str) -> None:
    [(_, message)] = messages(folder, f"{line}\n")
    assert SECRET not in message
    assert "at_dotenv" not in message
    assert "REINCARN8_API_KEY" not in os.environ


@pytest.mark.parametrize(
    "dotenv",
    [
        "REINCARN8_API_KEY=\n",
        'REINCARN8_API_KEY=""\n',
        f"# REINCARN8_API_KEY={SECRET}\n",
        "PORT=4300\n",
        "\x00\ud800=\n",
        None,
    ],
)
def test_an_empty_or_commented_key_or_no_file_gives_the_plain_message(folder: Path, dotenv: str | None) -> None:
    assert messages(folder, dotenv) == [("disabled", NO_KEY)]


def test_an_unreadable_dotenv_adds_nothing_and_raises_nothing(folder: Path) -> None:
    (folder / ".env").mkdir()
    assert dotenv_has_api_key() is False
    problems: list[Any] = []
    Reincarn8(logger=problems.append)
    assert [(p.type, p.message) for p in problems] == [("disabled", NO_KEY)]


def test_a_key_in_the_environment_enables_the_sdk_with_no_message(
    folder: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (folder / ".env").write_text(f"REINCARN8_API_KEY={SECRET}\n", encoding="utf-8")
    monkeypatch.setenv("REINCARN8_API_KEY", "at_env")
    problems: list[Any] = []
    r8 = Reincarn8(logger=problems.append)
    assert problems == []
    r8.shutdown(0.1)


def test_enabled_false_never_looks_at_dotenv(folder: Path) -> None:
    assert messages(folder, f"REINCARN8_API_KEY={SECRET}\n", enabled=False) == []
