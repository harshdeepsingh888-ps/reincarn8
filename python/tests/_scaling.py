"""Whether work grows linearly, measured so a busy machine does not fail it (the Python twin of
packages/*/test/helpers/scaling.ts): an absolute time bound fails on a loaded PC or a noisy CI runner, and a loose
one stops catching the quadratic it is there for.

Times ``run`` at n and at factor × n alternately, ``rounds`` times each, and keeps the best of each size, so load
that comes and goes hits both alike. At the default factor 4, linear work gives a ratio near 4 to 6 and quadratic
near 16, and a check fails above MAX_SCALING_RATIO.

Each run is timed in the process's CPU time (time.process_time), with the garbage collector off during the run,
after a gc.collect(): other processes on a busy machine, and collections that happen to land in one run, then don't
change the ratio. The work measured here is pure CPU. On Windows, process_time only moves in 15.6 ms ticks, too
coarse for runs of a few tens of ms, so there the wall clock (time.perf_counter) is used, with the collector off all
the same.

A ratio over the limit is measured again, up to ``attempts`` times in all, and the check passes if any attempt is
within it: noise that slows every large run of one attempt rarely lasts through three, while a real quadratic is over
the limit every time. The text gives every attempt's timings.

The strict absolute bounds stay, under REINCARN8_PERF=1, for a quiet machine. They compare the same clock's time,
CPU time outside Windows, which on a quiet machine is the same as the time taken.
"""

from __future__ import annotations

import gc
import os
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

#: At the default factor 4: t(4n) / t(n) above this is not linear.
MAX_SCALING_RATIO = 8.0

#: REINCARN8_PERF=1: also hold the absolute bounds (in CPU time outside Windows: the same on a quiet machine).
STRICT_PERF = os.environ.get("REINCARN8_PERF") == "1"

#: The process's CPU time, but the wall clock on Windows, where process_time only moves in 15.6 ms ticks.
_clock = time.perf_counter if sys.platform == "win32" else time.process_time


@dataclass(frozen=True)
class Scaling:
    small: float
    """Best CPU time at n, in ms, in the attempt that decided (wall time on Windows)."""
    large: float
    """Best CPU time at factor × n, in ms, in the attempt that decided (wall time on Windows)."""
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
        gc.collect()
        enabled = gc.isenabled()
        gc.disable()
        try:
            started = _clock()
            run(given)
            return (_clock() - started) * 1000
        finally:
            if enabled:
                gc.enable()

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
