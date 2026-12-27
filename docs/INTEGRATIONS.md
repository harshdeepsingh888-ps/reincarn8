# Integrations

Does Reincarn8 work with your stack, and how? Each row below links to the
guide with the setup and the full list of caveats.

**Record & replay**:
- **yes:** with OpenAI and Anthropic models (and Gemini, through Google's
  Gen AI clients), the framework's model calls and tools are recorded, and
  a run replays from any step. Models reached through LiteLLM, and Gemini
  inside LangChain, aren't recorded (see the limits);
- **partial:** the same, but one of OpenAI or Anthropic, or the
  framework's default model, isn't recorded (see the limits);
- **inspect-only:** you can view the traces, but not replay them.

The TypeScript helpers come from `@reincarn8/sdk` (Node.js 20 or later).
The Python helpers come from `reincarn8` (Python 3.10 or later). Most
frameworks can also send their own OpenTelemetry traces to the server's
OTLP endpoint, but those traces are inspect-only.

| Framework | Language | How it connects | Record & replay | Notable limits | Guide | Versions checked |
| --- | --- | --- | --- | --- | --- | --- |
| OpenAI / Anthropic clients | TS | `wrapOpenAI(client)`, `wrapAnthropic(client)` | yes | Chat Completions, Responses, `messages` and `beta.messages` only | [SDK README](../packages/sdk/README.md#wrapopenaiclient-options-and-wrapanthropicclient-options) | `openai` 7.74.0 and 7.82.1, `@anthropic-ai/sdk` 1.20.0 and 1.25.0 |
| OpenAI / Anthropic clients | Python | `wrap_openai(client)`, `wrap_anthropic(client)` | yes | Chat Completions, Responses, `messages` and `beta.messages` only | [Python README](../python/README.md#llm-wrappers) | — |
| Google Gen AI client (`@google/genai`) | TS | `wrapGenAI(client)` | yes | `generateContent`, `generateContentStream` and chats only; with automatic function calling, usage covers the last request | [SDK README](../packages/sdk/README.md#wrapgenaiclient-options) | `@google/genai` 3.12.0 (its client, with made-up replies) |
| Google Gen AI client (`google-genai`) | Python | `wrap_genai(client)` | yes | `generate_content` and `generate_content_stream` (sync and `client.aio`) and chats only; with automatic function calling, usage covers the last request; a chat gives a span per round trip, and its tools need `@r8.span(kind="tool")` to be served | [Python README](../python/README.md#gemini-google-genai) | google-genai 3.12.0 (its client, with made-up replies) |
| Vercel AI SDK | TS | `reincarn8Middleware()` in `wrapLanguageModel`, `traceTools({...})`; or OTLP via its telemetry (`registerTelemetry` with `@ai-sdk/otel` on AI SDK 7) | yes | `ai` 6 isn't supported; a tool that streams its result replays only its last value | [AI_SDK.md](AI_SDK.md) | `ai` 7 (supported version) |
| OpenAI Agents SDK | TS | `setDefaultOpenAIClient(wrapOpenAI(...))`, tools built on `traceToolExecute` | yes | Realtime, voice and the Responses WebSocket transport aren't recorded | [SDK README](../packages/sdk/README.md#openai-agents-sdk) | `@openai/agents` 0.25.0, `openai` 7.82.1 (its own `run()`, with a local model) |
| OpenAI Agents SDK | Python | `set_default_openai_client(wrap_openai(AsyncOpenAI()))`, `@r8.wrap(kind="tool")` under `@function_tool` | yes | Only the Responses API is tested; Realtime and voice aren't seen | [Python README](../python/README.md#openai-agents-sdk), [example](../examples/python-openai-agents/README.md) | openai-agents 0.27.0, openai 3.69.0 (example) |
| Claude Agent SDK | TS | `traceClaudeAgent(query(...))` | inspect-only | Calls run inside the CLI, so a replay throws `ClaudeAgentReplayError` | [SDK README](../packages/sdk/README.md#claude-agent-sdk) | — |
| Claude Agent SDK | Python | `trace_claude_agent(query(...))` | inspect-only | Calls run inside the CLI, so they can't be replayed | [Python README](../python/README.md#claude-agent-sdk) | — |
| LangChain / LangGraph | Python | `ChatAnthropic` given wrapped clients as `client` and `async_client`; `ChatOpenAI` given all four of `root_client`, `client`, `root_async_client` and `async_client` ([which and why](../python/README.md#langchain-and-langgraph)); `trace_langchain_tools([...])` | yes | Chat models with no wrapper (Gemini, Bedrock, Ollama) aren't recorded | [Python README](../python/README.md#langchain-and-langgraph) | langchain-core 1.9.6, langchain-openai 1.8.11, langchain-anthropic 1.9.3, langgraph 1.3.6 |
| LangChain.js / LangGraph.js | TS | `ChatAnthropic` with `createClient` returning `wrapAnthropic(...)`, tools built on `traceToolExecute` | partial | `ChatOpenAI` isn't supported yet | [SDK README](../packages/sdk/README.md#langchainjs-and-langgraphjs) | `@langchain/core` 1.5.7, `@langchain/anthropic` 1.6.12, `@langchain/langgraph` 1.8.2 |
| Mastra | TS | `reincarn8Middleware()` on the agent's model, `traceToolExecute`; or OTLP via `OtelExporter` | yes | Use `agent.generate` in replays; no model router strings | [MASTRA.md](MASTRA.md) | `@mastra/core` 1.91.0, `ai` 7.1.18, `@mastra/otel-exporter` 1.7.1 |
| CrewAI | Python | `wrap_crewai_llm(llm)`, `trace_crewai_tools(tools)`; or CrewAI's OTLP export | yes | Set `max_retry_limit=0` in replays; LLMs that only go through LiteLLM are refused | [CREWAI.md](CREWAI.md) | crewai 1.15.54, openai 2.54.0, anthropic 0.73.0 |
| Agno | Python | A model client wrapped by `wrap_openai` / `wrap_anthropic`, `agno_tool_hook()` in `tool_hooks`; or OTLP via OpenInference's `AgnoInstrumentor` | yes | Agno returns failed runs instead of raising: see `raise_agno_error` | [AGNO.md](AGNO.md) | agno 3.3.5, openai 3.76.1, anthropic 2.25.0 |
| Pydantic AI | Python | A wrapped client given to the provider (`OpenAIProvider(openai_client=...)`, `AnthropicProvider(anthropic_client=...)`), `trace_pydantic_ai_tools()` in `capabilities`; or OTLP via `Agent.instrument_all()` | yes | Calls other than `messages`, `chat.completions` and `responses` aren't recorded | [PYDANTIC_AI.md](PYDANTIC_AI.md) | pydantic-ai-slim 2.84.0 (read against), openai 3.76.0, anthropic 2.25.0 |
| LlamaIndex | Python | `OpenAI(async_openai_client=wrap_openai(...))` or `trace_llama_index_llm(llm)` (Anthropic), `trace_llama_index_tools(tools or agent)`; or OTLP via OpenInference's `LlamaIndexInstrumentor` | yes | A served tool doesn't write to the workflow `Context`; Anthropic's `beta.messages.parse` (structured output) isn't recorded | [LLAMA_INDEX.md](LLAMA_INDEX.md) | llama-index-core 0.14.26, llama-index-llms-openai 0.9.1, llama-index-llms-anthropic 0.13.2 (read against; real-package tests skipped unless installed) |
| Microsoft Agent Framework | Python | `OpenAIChatClient` / `OpenAIChatCompletionClient` (`async_client=`) or `AnthropicClient` (`anthropic_client=`) given a wrapped client, `trace_agent_framework_tools(tools or agent)`; or its own OTLP export | yes | Background responses (`background=True`) aren't recorded; a served tool doesn't write to the session | [AGENT_FRAMEWORK.md](AGENT_FRAMEWORK.md) | agent-framework-core 1.29.0, agent-framework-openai 1.19.1, agent-framework-orchestrations 1.4.2, agent-framework-anthropic 1.0.0b261215 (beta) (read against; real-package tests skipped unless installed) |
| Google ADK | Python | `Gemini` / `OpenAILlm` / `AnthropicLlm` with a client wrapped by `wrap_genai` / `wrap_openai` / `wrap_anthropic`, `trace_adk_tools(...)`; or ADK's OTLP export | yes | LiteLLM models aren't recorded, nor a model given as a string; one agent per event loop with `Gemini(client=...)`; over OTLP, LiteLLM calls are labelled `gcp.gemini` and need a [prices file row](ADK.md#2-over-otlp) | [ADK.md](ADK.md) | google-adk 2.17.1, google-genai 3.12.0, openai 3.76.1, anthropic 2.25.0 |
| Any OpenTelemetry exporter | any | `POST /otlp/v1/traces` (GenAI and OpenInference conventions) | inspect-only | Can't be replayed | [OTLP.md](OTLP.md) | OpenInference conventions 0.1.48 (attribute names) |

## Which should I use?

- **You create the OpenAI or Anthropic client yourself:** wrap it with
  `wrapOpenAI` / `wrapAnthropic` (TypeScript) or `wrap_openai` /
  `wrap_anthropic` (Python). Its model calls are recorded and replay.
  For Gemini, wrap the `GoogleGenAI` client with `wrapGenAI` (TypeScript), or
  the `google.genai.Client` with `wrap_genai` (Python).
- **A framework runs your tools:** add its helper too (`traceTools`,
  `traceToolExecute`, `trace_langchain_tools`, `trace_crewai_tools`,
  `agno_tool_hook()`, `trace_pydantic_ai_tools()`, `trace_adk_tools`,
  `trace_llama_index_tools`, `trace_agent_framework_tools`). Then
  a replay can serve the tools before the replay point and block or allow
  them after it.
- **The framework owns the model:** use the hook it offers, such as the AI
  SDK middleware for the Vercel AI SDK and Mastra, `wrap_crewai_llm` for
  CrewAI, or the provider's client option for Pydantic AI, ADK,
  LlamaIndex (`trace_llama_index_llm` for its Anthropic LLM) and
  Microsoft Agent Framework.
- **You can't change the code:** point its OpenTelemetry exporter at the
  OTLP endpoint. You can inspect those traces in the viewer, but not
  replay them.

## Not supported yet

- **LiteLLM:** it takes no client to wrap. Its calls can be viewed over
  OTLP only.
- **smolagents:** no helper.
- **AutoGen:** no helper.
