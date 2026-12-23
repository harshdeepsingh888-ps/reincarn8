"""Writing a file whole or not at all, for cassettes and reports."""

from __future__ import annotations

import contextlib
import os
from collections.abc import Callable
from typing import IO


def write_atomic(path: str | os.PathLike[str], produce: Callable[[IO[str]], None]) -> None:
    """Writes `path` whole or not at all: `produce` writes its text to `.<name>.<pid>.tmp` in the same folder,
    which is flushed to disk (fsync, so a crash after the rename cannot leave an empty or partial `path`) and
    which os.replace then renames over `path` (in one step, on Windows too). If anything fails part-way (a full
    disk, an exception from `produce`, Ctrl-C), the temporary file is removed and `path`, if it was there, is left
    as it was; the exception propagates. The same rule as the TypeScript SDK's and CLI's. The text is UTF-8 with
    LF line endings on every OS, as there."""
    target = os.fspath(path)
    directory, name = os.path.split(os.path.abspath(target))
    temp = os.path.join(directory, f".{name}.{os.getpid()}.tmp")
    try:
        with open(temp, "w", encoding="utf-8", newline="\n") as handle:
            produce(handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.remove(temp)
        raise
