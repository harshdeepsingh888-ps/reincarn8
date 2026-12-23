"""config.py reads the root .env as `python -m reincarn8` and `@reincarn8/cli` do: it runs the cases in
fixtures/cli-dotenv-cases.json, which both CLIs' tests run too."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import config
import pytest

CASES: list[dict[str, Any]] = json.loads(
    (Path(__file__).resolve().parents[3] / "fixtures" / "cli-dotenv-cases.json").read_text(encoding="utf-8")
)


def test_the_shared_cases_are_read() -> None:
    assert len(CASES) >= 20


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_root_env_case(case: dict[str, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env_file = tmp_path / ".env"
    if case["dotenv"] is not None:
        env_file.write_bytes(case["dotenv"].encode("utf-8"))
    merged = config.with_root_env(case["env"], env_file)
    assert {key: merged[key] for key in config.ENV_KEYS if key in merged} == case["expect"]

    # base_url() reads os.environ: the same server as the CLIs'.
    for key in config.ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    for key, value in merged.items():
        monkeypatch.setenv(key, value)
    assert config.base_url() == case["baseUrl"]


def test_load_root_env_keeps_the_shells_values(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text("REINCARN8_API_KEY=at_file  # my key\nPORT=4100\nOTHER=x\n", encoding="utf-8")
    monkeypatch.delenv("REINCARN8_API_KEY", raising=False)
    monkeypatch.setenv("PORT", "4200")
    monkeypatch.delenv("OTHER", raising=False)
    config.load_root_env(env_file)
    assert config.api_key() == "at_file"
    assert config.base_url() == "http://127.0.0.1:4200"
    assert "OTHER" not in os.environ
