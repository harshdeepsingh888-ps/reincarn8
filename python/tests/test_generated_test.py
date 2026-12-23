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

SAMPLES = Path(__file__).resolve().parents[2] / "packages/web/src/lib/__fixtures__/make-test"
SAMPLE = SAMPLES / "test_hostile.py.txt"
REPLAY = SAMPLES / "replay.py.txt"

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

    # It makes a Reincarn8 that sends nothing and passes it on: cassette_test needs one.
    assert any(
        isinstance(node, ast.ImportFrom)
        and node.module == "reincarn8"
        and [alias.name for alias in node.names] == ["Reincarn8"]
        for node in tree.body
    )
    made = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "Reincarn8"
    ]
    assert [ast.unparse(node) for node in made] == ["Reincarn8(enabled=False)"]
    fixture_calls = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "reincarn8_cassette"
    ]
    assert len(fixture_calls) == 1
    assert {kw.arg: ast.unparse(kw.value) for kw in fixture_calls[0].keywords}["reincarn8"] == "r8"


def test_the_generated_replay_code_is_valid_python() -> None:
    """The failed-run panel's Python replay code: r8.replay(fn, source_trace_id=, from_span_id=), as python/README."""
    tree = ast.parse(REPLAY.read_text("utf-8"), filename=REPLAY.name)
    calls = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "replay"
    ]
    assert len(calls) == 1
    call = calls[0]
    assert [ast.unparse(arg) for arg in call.args] == ["run_agent"]
    keywords = {kw.arg: kw.value.value for kw in call.keywords if isinstance(kw.value, ast.Constant)}
    assert keywords == {
        "source_trace_id": "0123456789abcdef0123456789abcdef",
        "from_span_id": "0123456789abcdef",
    }
    # The keywords r8.replay takes.
    import inspect

    from reincarn8 import Reincarn8

    assert set(keywords) <= set(inspect.signature(Reincarn8.replay).parameters)
