"""Cassettes and reports are written whole or not at all (reincarn8._atomic.write_atomic), as in the TS SDK."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, ClassVar

import pytest

from reincarn8 import _cli, testing
from reincarn8._atomic import write_atomic


def test_a_write_that_fails_part_way_leaves_the_old_file_and_no_temporary_file(tmp_path: Path) -> None:
    target = tmp_path / "weather.cassette.json"
    target.write_bytes(b'{"good": true}\n')

    def produce(handle: Any) -> None:
        handle.write('{"half": ')
        raise OSError(28, "No space left on device")

    with pytest.raises(OSError, match="No space left"):
        write_atomic(target, produce)
    assert target.read_bytes() == b'{"good": true}\n'
    assert os.listdir(tmp_path) == ["weather.cassette.json"]


def test_an_interrupt_part_way_leaves_the_old_file(tmp_path: Path) -> None:
    target = tmp_path / "weather.cassette.json"
    target.write_bytes(b"the good one\n")

    def produce(handle: Any) -> None:
        handle.write("{")
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        write_atomic(target, produce)
    assert target.read_bytes() == b"the good one\n"
    assert os.listdir(tmp_path) == ["weather.cassette.json"]


def test_a_failed_first_write_leaves_nothing(tmp_path: Path) -> None:
    def produce(handle: Any) -> None:
        handle.write("{")
        raise ValueError("killed")

    with pytest.raises(ValueError):
        write_atomic(tmp_path / "new.json", produce)
    assert os.listdir(tmp_path) == []


def test_a_write_that_succeeds_leaves_exactly_the_target(tmp_path: Path) -> None:
    target = tmp_path / "weather.cassette.json"
    target.write_bytes(b"old\n")

    def produce(handle: Any) -> None:
        handle.write("{\n")
        handle.write('  "new": "\U0001f327"\n')
        handle.write("}\n")

    write_atomic(target, produce)
    assert target.read_bytes() == '{\n  "new": "\U0001f327"\n}\n'.encode()
    assert os.listdir(tmp_path) == ["weather.cassette.json"]


def test_pull_failing_part_way_leaves_the_old_cassette(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The CLI's pull goes through write_atomic: a write_js_json that fails mid-way keeps the cassette there."""
    target = tmp_path / "mine.cassette.json"
    target.write_bytes(b"the old cassette\n")

    def failing(handle: Any, value: Any, indent: str = "  ") -> None:
        handle.write("{")
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(_cli, "write_js_json", failing)
    cassette = {
        "format": "reincarn8.cassette",
        "version": 1,
        "exportedAt": "2026-05-01T09:00:02.000Z",
        "trace": {"traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "name": "Weather", "status": "ok"},
        "spans": [
            {"spanId": "a000000000000001", "parentSpanId": None, "name": "agent", "kind": "agent", "status": "ok"},
        ],
    }
    with pytest.raises(_cli.CliError, match=r"Could not write .*mine\.cassette\.json: No space left on device"):
        _cli.pull(
            ["4bf92f3577b34da6a3ce929d0e0e4736", "-o", str(target)],
            {"REINCARN8_API_KEY": "at_test", "REINCARN8_BASE_URL": "http://127.0.0.1:1"},
            lambda url, headers: (200, json.dumps(cassette)),
        )
    assert target.read_bytes() == b"the old cassette\n"
    assert os.listdir(tmp_path) == ["mine.cassette.json"]


def test_reports_and_cassettes_go_through_write_atomic() -> None:
    """testing.py has no other way to write a file."""
    source = Path(testing.__file__).read_text(encoding="utf-8")
    assert "write_text(" not in source
    assert "open(" not in source.replace("write_atomic(", "")
    assert source.count("write_atomic(") == 2


def test_cassettes_and_reports_are_written_with_lf_on_every_os(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The same recording is the same bytes wherever it is made: no CR, on Windows too (as in the TS SDK)."""

    class Recorded:
        cassette: ClassVar[dict[str, Any]] = {
            "format": "reincarn8.cassette",
            "version": 1,
            "spans": [{"name": "line\nbreak"}],
        }

    cassette = tmp_path / "cassettes" / "weather.json"
    testing._write_cassette(cassette, Recorded())  # type: ignore[arg-type]
    assert b"\r" not in cassette.read_bytes()
    assert json.loads(cassette.read_text(encoding="utf-8")) == Recorded.cassette

    reports = tmp_path / "reports"
    monkeypatch.setenv("REINCARN8_REPORT_DIR", str(reports))
    testing._write_report("Weather: passes", {"name": "Weather: passes", "status": "passed", "divergences": []})
    (report,) = reports.iterdir()
    assert report.name == "Weather_passes-e5ee17d5.json"
    assert b"\r" not in report.read_bytes()
    assert os.listdir(reports) == [report.name]


def test_the_file_is_flushed_to_disk_before_the_rename(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """fsync before os.replace: a crash after the rename cannot leave an empty or partial file."""
    events: list[str] = []
    real_fsync, real_replace = os.fsync, os.replace
    monkeypatch.setattr(os, "fsync", lambda fd: (events.append("fsync"), real_fsync(fd))[1])
    monkeypatch.setattr(os, "replace", lambda src, dst: (events.append("replace"), real_replace(src, dst))[1])
    write_atomic(tmp_path / "a.json", lambda handle: handle.write("{}\n"))
    assert events == ["fsync", "replace"]
    assert (tmp_path / "a.json").read_bytes() == b"{}\n"
