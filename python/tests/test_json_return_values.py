"""docs/REPLAY.md, "JSON return values and provider fidelity": what a served call returns in Python, for each value
the section names. Each case records a tool returning the value, replays it, and checks the served value."""

from __future__ import annotations

import dataclasses
import datetime as dt
import decimal
import enum
import pathlib
import uuid
from typing import Any

import pydantic
import pytest

from helpers import make_trace


class Color(enum.Enum):
    RED = "red"


class Level(enum.IntEnum):
    HIGH = 3


@dataclasses.dataclass
class Point:
    x: int
    y: int


class Forecast(pydantic.BaseModel):
    day: dt.date
    rain_mm: int


class Plain:
    def __init__(self) -> None:
        self.city = "Oslo"
        self._cache = {"hidden": True}


class Opaque:
    __slots__ = ("city",)

    def __init__(self) -> None:
        self.city = "Oslo"

    def __str__(self) -> str:
        return "Opaque(Oslo)"


CASES: list[tuple[str, Any, Any]] = [
    ("datetime", dt.datetime(2026, 5, 1, 9, 0, 0, 123456, tzinfo=dt.timezone(dt.timedelta(hours=2))),
     "2026-05-01T07:00:00.123Z"),
    ("date", dt.date(2026, 5, 1), "2026-05-01"),
    ("time", dt.time(9, 30), "09:30:00"),
    ("tuple", (1, "a"), [1, "a"]),
    ("set", {3}, [3]),
    ("frozenset", frozenset({"x"}), ["x"]),
    ("bytes", b"hi", "[Binary 2 bytes sha256:8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4]"),
    ("Decimal", decimal.Decimal("1.10"), "1.10"),
    ("UUID", uuid.UUID(int=1), "00000000-0000-0000-0000-000000000001"),
    ("PurePath", pathlib.PurePosixPath("a/b"), "a/b"),
    ("Enum", Color.RED, "red"),
    ("IntEnum", Level.HIGH, 3),
    ("dataclass", Point(1, 2), {"x": 1, "y": 2}),
    ("pydantic model", Forecast(day=dt.date(2026, 5, 1), rain_mm=4), {"day": "2026-05-01", "rain_mm": 4}),
    ("object", Plain(), {"city": "Oslo"}),
    ("no conversion", Opaque(), "Opaque(Oslo)"),
    ("exception", ValueError("boom"), {"name": "ValueError", "message": "boom"}),
    ("int past 2**53", 2**60, float(2**60)),
    ("nan", float("nan"), None),
    ("dict with int keys", {1: "a"}, {"1": "a"}),
]


@pytest.mark.parametrize(("value", "served"), [case[1:] for case in CASES], ids=[case[0] for case in CASES])
def test_json_return_values_a_served_call_returns_the_documented_value(value: Any, served: Any) -> None:
    r8, _ = make_trace()

    @r8.span(kind="tool")
    def lookup() -> Any:
        return value

    @r8.trace("agent")
    def agent() -> Any:
        return lookup()

    recorded = r8.record(agent)
    replayed = r8.replay(agent, cassette=recorded.cassette)
    assert replayed.calls["cached"] == 1
    assert replayed.outcome.value == served
    assert type(replayed.outcome.value) is type(served)
