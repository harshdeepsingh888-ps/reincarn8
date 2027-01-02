"""r8.score: whether a recorded run was good, sent to the server (packages/sdk/src/score.ts)."""

from __future__ import annotations

import urllib.parse
from typing import Any

from ._exporter import STARTING_BUDGET_SECONDS, Exporter
from ._json import dumps
from ._mask import Mask
from ._report import Report


def send_score(
    base_url: str, trace_id: Any, score: dict[str, Any], *, exporter: Exporter, report: Report, mask: Mask | None
) -> bool:
    """Sends one score to POST /v1/traces/:traceId/scores, as patiently as a batch of spans. Sent twice it is still
    one score, so an answer that got lost does no harm. True once the server has it; what went wrong is reported,
    never raised."""

    def failed(problem: str, error: Any = None) -> bool:
        report("score_failed", f"Could not score run {trace_id}: {problem}", error)
        return False

    try:
        sent = {key: value for key, value in score.items() if value is not None}
        if mask is not None and isinstance(sent.get("note"), str):
            sent["note"] = mask(sent["note"], ("note",))
        url = f"{base_url}/v1/traces/{urllib.parse.quote(str(trace_id), safe='')}/scores"
        body = dumps(sent).encode("utf-8")
    except Exception as error:
        return failed("the score cannot be written as JSON", error)

    outcome = exporter.post(
        url,
        body,
        lambda problem: report(
            "server_unavailable",
            f"The server answered {problem}, so it may still be starting. Scoring the run is tried again for up to "
            f"{STARTING_BUDGET_SECONDS:g} s",
        ),
    )
    if outcome.kind == "ok":
        return True
    if outcome.kind == "unauthorized":
        return failed("the server rejected the API key (401); check REINCARN8_API_KEY")
    if outcome.kind == "too_large":
        return failed("the server rejected it as too large (413)")
    if outcome.status == 404:
        return failed(
            "the server has no such run (404). Score it once it has ended, with a key of its own project, on a "
            "server that has scores"
        )
    if outcome.kind == "rejected":
        return failed(outcome.detail)
    return failed(f"{outcome.detail}, after {outcome.attempts} attempts")
