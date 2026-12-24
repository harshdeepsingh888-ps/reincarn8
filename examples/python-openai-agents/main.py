"""Runs the OpenAI Agents SDK weather agent once and sends its trace to the Reincarn8 server.

    python main.py

Reads REINCARN8_API_KEY and REINCARN8_BASE_URL (default http://127.0.0.1:4000), from the shell or
the repository's root .env. Prints the trace ID to pass to replay.py.
"""

from __future__ import annotations

import asyncio
import os
import sys

from agents_weather import FakeOpenAI, run_agent
from config import base_url, load_root_env, viewer_url

from reincarn8 import Reincarn8


def interpreter() -> str:
    """The Python running this script, as a command to type: relative when it is under the current
    folder (.venv\\Scripts\\python.exe, .venv/bin/python), so the replay hint runs the same venv."""
    command = sys.executable
    try:
        relative = os.path.relpath(command)
        if not relative.startswith(".."):
            command = relative if os.sep in relative else os.path.join(".", relative)
    except ValueError:  # Windows: another drive
        pass
    return f'"{command}"' if " " in command else command


def run_summary(trace_id: str, exported_spans: int, dropped_spans: int) -> list[str]:
    """What main() prints after a recorded run: the viewer link first, then the replay command. When
    nothing was sent, where it should have gone instead, and no link to a trace the server never got."""
    if exported_spans == 0:
        return [
            f"Trace ID: {trace_id} (0 spans sent, {dropped_spans} dropped)",
            "",
            f"Nothing reached the server at {base_url()}. Is it running (npm start)? Is REINCARN8_BASE_URL right?",
        ]
    return [
        f"Trace ID: {trace_id} ({exported_spans} spans sent, {dropped_spans} dropped)",
        "",
        "Open it in the web UI:",
        f"  {viewer_url()}/traces/{trace_id}",
        "",
        "Or replay it from the failed get_weather call, with the weather API fixed:",
        f"  {interpreter()} replay.py {trace_id}",
    ]


def main() -> int:
    load_root_env()
    # Reads REINCARN8_API_KEY; the server is REINCARN8_BASE_URL, or this repository's own (PORT in .env).
    r8 = Reincarn8(base_url=base_url())
    result = asyncio.run(run_agent(r8, FakeOpenAI().client()))
    # A short script must wait for its spans to be sent before it exits.
    r8.shutdown(10)

    print(f"Answer: {result['answer']}")
    trace_id = result["trace_id"]
    if set(trace_id) == {"0"}:
        print(
            "\nNothing was recorded: REINCARN8_API_KEY is not set. Copy the key the server printed when it\n"
            'first started ("your first API key"), or create one with\n'
            '  npm run keys:create -- --project "python-openai-agents"\n'
            "and put it in the repository's .env as REINCARN8_API_KEY=<key>."
        )
        return 0

    stats = r8.stats()
    for line in run_summary(trace_id, stats.exported_spans, stats.dropped_spans):
        print(line)
    return 0 if stats.dropped_spans == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
