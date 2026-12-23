"""The calls a replay serves whole, and which of a trace's spans sit inside one. A port of
packages/sdk/src/replay/served-ancestors.ts."""

from __future__ import annotations

from collections.abc import Iterable

#: Kinds a replay serves from the recording: their insides are not replayed.
SERVED_KINDS = frozenset({"llm", "tool", "retrieval"})


def outermost_served_ancestors(items: Iterable[tuple[str, str | None, str]]) -> dict[str, str | None]:
    """For each item, given as (span id, parent span id, kind), the span id of its outermost llm, tool or retrieval
    ancestor among them, or None: a replay serves that one whole. A parent that is not among them ends the chain.
    Each chain is walked once and remembered, so this is linear; walking every span's ancestors made deep runs
    quadratic."""
    items = list(items)
    by_id = {span_id: (parent, kind) for span_id, parent, kind in items}
    outermost: dict[str, str | None] = {}
    for span_id, parent, _ in items:
        if span_id in outermost:
            continue
        if parent is not None and parent in outermost:
            # The usual case, spans in the order they started: the parent is known, so no walk.
            above = outermost[parent]
            outermost[span_id] = parent if above is None and by_id[parent][1] in SERVED_KINDS else above
            continue
        # Up to an item already known, or the top; then back down.
        path: list[str] = []
        on_path: set[str] = set()
        current: str | None = span_id
        while current is not None and current in by_id and current not in outermost and current not in on_path:
            path.append(current)
            on_path.add(current)
            current = by_id[current][0]
        # What the item above the path holds for its children: its own outermost, else itself if served.
        above: str | None = None
        if current is not None and current in outermost:
            above = outermost[current]
            if above is None and by_id[current][1] in SERVED_KINDS:
                above = current
        for node in reversed(path):
            outermost[node] = above
            if above is None and by_id[node][1] in SERVED_KINDS:
                above = node
    return outermost
