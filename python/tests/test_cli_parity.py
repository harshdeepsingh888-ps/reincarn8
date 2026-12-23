"""`python -m reincarn8` and packages/cli stay the same command line.

- The .env loader runs the cases fixtures/cli-dotenv-cases.json holds, which packages/cli/test/env.test.ts runs on
  the TypeScript CLI's withDotEnv and serverUrl.
- The help is packages/cli/src/cli.ts's HELP, with only the program name in the usage lines changed.
- Every flag, command and environment variable of the CLI is in python/README.md's "Command line" section.

All three read files as text: no build, no Node.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

from reincarn8 import _cli

REPO = Path(__file__).resolve().parents[2]
CASES: list[dict[str, Any]] = json.loads((REPO / "fixtures" / "cli-dotenv-cases.json").read_text(encoding="utf-8"))
CLI_TS = (REPO / "packages" / "cli" / "src" / "cli.ts").read_text(encoding="utf-8")


def test_the_shared_cases_are_read() -> None:
    assert len(CASES) >= 20


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_dotenv_case(case: dict[str, Any], tmp_path: Path) -> None:
    if case["dotenv"] is not None:
        (tmp_path / ".env").write_bytes(case["dotenv"].encode("utf-8"))
    merged = _cli.with_dot_env(case["env"], str(tmp_path))
    assert {key: merged[key] for key in _cli.DOTENV_KEYS if key in merged} == case["expect"]
    assert _cli.server_url(merged) == case["baseUrl"]


def test_a_malformed_or_unreadable_env_adds_nothing(tmp_path: Path) -> None:
    (tmp_path / ".env").write_bytes(b'=no key\n"unterminated\nREINCARN8_API_KEY\n\x00\n\xff\xfe\n')
    assert _cli.with_dot_env({"PORT": "1"}, str(tmp_path)) == {"PORT": "1"}
    folder = tmp_path / "folder"
    (folder / ".env").mkdir(parents=True)
    assert _cli.with_dot_env({}, str(folder)) == {}


def ts_help() -> str:
    found = re.search(r"const HELP = `([^`]*)`;", CLI_TS)
    assert found is not None, "packages/cli/src/cli.ts has no HELP template"
    return found.group(1)


def test_the_help_is_the_typescript_clis_with_this_program_name() -> None:
    assert "${" not in ts_help(), "the TypeScript help interpolates: compare it another way"
    expected = ts_help().replace("\n  reincarn8 ", f"\n  {_cli.PROG} ")
    assert expected == _cli.HELP


def cli_words() -> list[str]:
    """The help's flags and environment variables, the long forms of the options, and the command words."""
    source = Path(_cli.__file__).read_text(encoding="utf-8")
    words = set(re.findall(r"(?<![\w-])(--?[a-z][\w-]*)", _cli.HELP))
    words |= set(re.findall(r"\b(REINCARN8_\w+|PORT)\b", _cli.HELP))
    for long, short in re.findall(r'parse_args\(args, \{"(\w+)": "(\w)"\}\)', source):
        words |= {f"--{long}", f"-{short}"}
    for group in re.findall(r"if command (?:in \(([^)]*)\)|== (\"[^\"]+\"))", source):
        words |= set(re.findall(r'"([^"]+)"', "".join(group)))
    return sorted(words)


def test_every_flag_command_and_variable_is_in_the_readme() -> None:
    words = cli_words()
    for expected in ("--output", "-o", "--version", "-v", "-h", "help", "pull", "inspect", "PORT", "REINCARN8_API_KEY"):
        assert expected in words, f"{expected} was not read from _cli.py: {words}"
    readme = (REPO / "python" / "README.md").read_text(encoding="utf-8")
    section = readme.split("\n## Command line\n", 1)[1].split("\n## ", 1)[0]
    missing = [word for word in words if not re.search(rf"(?<![\w-]){re.escape(word)}(?![\w-])", section)]
    assert missing == [], f"in the CLI, but not in python/README.md's Command line section: {missing}"
