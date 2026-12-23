"""The two Python examples share their scripts' configuration: python-openai-agents has a copy of
python-weather-agent's config.py and of the test that checks it, tests/test_root_env.py. A fix to one copy
that never reached the other left the second reading the .env another way, so the copies must stay
byte-identical: change both, or copy one over the other."""

from __future__ import annotations

from pathlib import Path

import pytest

EXAMPLES = Path(__file__).resolve().parents[2] / "examples"
SHARED = ["config.py", "tests/test_root_env.py"]


@pytest.mark.parametrize("name", SHARED)
def test_both_python_examples_have_the_same_copy(name: str) -> None:
    weather = (EXAMPLES / "python-weather-agent" / name).read_bytes()
    agents = (EXAMPLES / "python-openai-agents" / name).read_bytes()
    assert agents == weather, (
        f"examples/python-openai-agents/{name} differs from examples/python-weather-agent/{name}: "
        "copy the changed one over the other"
    )
