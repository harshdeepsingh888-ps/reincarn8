"""The pytest file the web UI's "Make this a test" panel generates, for a hostile trace name.

The web tests commit the sample (packages/web/src/lib/__fixtures__/make-test) and check that it is still what the
panel generates. This checks that Python reads it: it parses, it imports only what reincarn8.testing exports, it
uses the plugin's fixture, and its string literals decode to the text the panel was given.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

import reincarn8.testing

SAMPLE = Path(__file__).resolve().parents[2] / "packages/web/src/lib/__fixtures__/make-test/test_hostile.py.txt"

pytestmark = pytest.mark.skipif(not SAMPLE.exists(), reason="the web package's samples are not beside this checkout")


def test_the_generated_pytest_file_is_valid_python() -> None:
    tree = ast.parse(SAMPLE.read_text("utf-8"), filename=SAMPLE.name)

    imported = [
        alias.name
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom) and node.module == "reincarn8.testing"
        for alias in node.names
    ]
    assert imported == ["output_matches", "tool_called"]
    assert set(imported) <= set(reincarn8.testing.__all__)

    tests = [node for node in tree.body if isinstance(node, ast.FunctionDef)]
    assert [test.name for test in tests] == ["test_say_hi_tick_x_q_end_01234567"]
    assert [arg.arg for arg in tests[0].args.args] == ["reincarn8_cassette"]
    assert hasattr(reincarn8.testing, "reincarn8_cassette")

    calls: dict[str, list[object]] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            calls.setdefault(node.func.id, []).extend(arg.value for arg in node.args if isinstance(arg, ast.Constant))
    assert calls["output_matches"] == ["It's \"7°C\" ${not} `code`\\"]
    assert sorted(calls["tool_called"]) == sorted(['get "weather"', "send`email`"])
