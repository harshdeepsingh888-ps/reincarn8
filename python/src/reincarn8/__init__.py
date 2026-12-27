"""Reincarn8 for Python: trace agent runs, wrap LLM clients, replay recorded traces.

    from reincarn8 import Reincarn8

    r8 = Reincarn8()  # REINCARN8_API_KEY, REINCARN8_BASE_URL

    with r8.trace("answer", input=question) as span:
        ...
"""

from ._adk import trace_adk_tools
from ._agent_framework import trace_agent_framework_tools
from ._agno import AgnoRunError, agno_tool_hook, raise_agno_error
from ._crewai import trace_crewai_tools, wrap_crewai_llm
from ._exporter import Response, Stats
from ._find_break import FindBreakAttempt, FindBreakFound, FindBreakResult, FindBreakSkipped, FindBreakStep
from ._langchain import trace_langchain_tools
from ._llama_index import trace_llama_index_llm, trace_llama_index_tools
from ._mask import Mask, create_mask
from ._pydantic_ai import trace_pydantic_ai_tools
from ._replay_session import (
    Divergence,
    Outcome,
    RecordedCallError,
    RecordResult,
    ReplayBlockedError,
    ReplayDivergenceError,
    ReplayResult,
    ReplaySetupError,
    ReplayStep,
    is_replayed_error,
)
from ._report import Problem
from ._tracer import Reincarn8, SpanHandle
from ._version import SDK_VERSION
from .claude_agent import ClaudeAgentReplayError, trace_claude_agent
from .llm import wrap_anthropic, wrap_genai, wrap_openai

__version__ = SDK_VERSION

__all__ = [
    "SDK_VERSION",
    "AgnoRunError",
    "ClaudeAgentReplayError",
    "Divergence",
    "FindBreakAttempt",
    "FindBreakFound",
    "FindBreakResult",
    "FindBreakSkipped",
    "FindBreakStep",
    "Mask",
    "Outcome",
    "Problem",
    "RecordResult",
    "RecordedCallError",
    "Reincarn8",
    "ReplayBlockedError",
    "ReplayDivergenceError",
    "ReplayResult",
    "ReplaySetupError",
    "ReplayStep",
    "Response",
    "SpanHandle",
    "Stats",
    "__version__",
    "agno_tool_hook",
    "create_mask",
    "is_replayed_error",
    "raise_agno_error",
    "trace_adk_tools",
    "trace_agent_framework_tools",
    "trace_claude_agent",
    "trace_crewai_tools",
    "trace_langchain_tools",
    "trace_llama_index_llm",
    "trace_llama_index_tools",
    "trace_pydantic_ai_tools",
    "wrap_anthropic",
    "wrap_crewai_llm",
    "wrap_genai",
    "wrap_openai",
]
