"""Whether work grows linearly, measured so a busy machine does not fail it (the Python twin of
packages/*/test/helpers/scaling.ts): an absolute time bound fails on a loaded PC or a noisy CI runner, and a loose
one stops catching the quadratic it is there for.

Times ``run`` at n and at factor × n alternately, ``rounds`` times each, and keeps the best of each size, so load
that comes and goes hits both alike. At the default factor 4, linear work gives a ratio near 4 to 6 and quadratic
near 16, and a check fails above MAX_SCALING_RATIO.

A ratio over the limit is measured again, up to ``attempts`` times in all, and the check passes if any attempt is
within it: a shared runner's noise (a GC or a neighbour slowing every large run of one attempt) rarely lasts through
three, while a real quadratic is over the limit every time. The text gives every attempt's timings. The strict
absolute bounds stay, under REINCARN8_PERF=1, for a quiet machine.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

#: At the default factor 4: t(4n) / t(n) above this is not linear.
MAX_SCALING_RATIO = 8.0

#: REINCARN8_PERF=1: also hold the absolute bounds, on a quiet machine.
STRICT_PERF = os.environ.get("REINCARN8_PERF") == "1"


@dataclass(frozen=True)
class Scaling:
    small: float
    """Best time at n, in ms, in the attempt that decided."""
    large: float
    """Best time at factor × n, in ms, in the attempt that decided."""
    ratio: float
    limit: float
    """The ratio this check allows."""
    linear: bool
    """Whether an attempt's ratio is within the limit."""
    attempts: int
    """The attempts made: 1 when the first was within the limit."""
    text: str
    """For an assertion message: every attempt's timings."""


def scaling(
    n: int,
    run: Callable[[Any], object],
    *,
    setup: Callable[[int], Any] | None = None,
    factor: int = 4,
    limit: float = MAX_SCALING_RATIO,
    rounds: int = 5,
    attempts: int = 3,
) -> Scaling:
    """``run(setup(size))`` is timed, and ``setup(size)`` (untimed) builds its input afresh for every run, so work
    that changes its input can be timed again; without ``setup``, ``run(size)`` is timed."""

    def timed(size: int) -> float:
        given = setup(size) if setup is not None else size
        started = time.perf_counter()
        run(given)
        return (time.perf_counter() - started) * 1000

    # Warm up first: a cold first run at n would raise t(n) and hide a quadratic.
    timed(n)
    lines: list[str] = []
    small = large = ratio = float("nan")
    for attempt in range(1, attempts + 1):
        small = large = float("inf")
        for _ in range(rounds):
            small = min(small, timed(n))
            large = min(large, timed(factor * n))
        ratio = large / small
        lines.append(f"t({n}) {small:.1f} ms, t({factor * n}) {large:.1f} ms, ratio {ratio:.2f}")
        if ratio <= limit:
            return Scaling(small, large, ratio, limit, True, attempt, _describe(lines, limit, rounds))
    return Scaling(small, large, ratio, limit, False, attempts, _describe(lines, limit, rounds))


def _describe(lines: list[str], limit: float, rounds: int) -> str:
    return f"{'; then '.join(lines)} (at most {limit:g}; best of {rounds} at each size)"
