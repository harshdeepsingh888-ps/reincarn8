export { createReincarn8 } from "./tracer";
export { createMask, type CreateMaskOptions, type Mask } from "./mask";
export { SDK_VERSION } from "./version";
export type {
  Reincarn8,
  Reincarn8Logger,
  Reincarn8Options,
  Reincarn8Problem,
  Reincarn8Stats,
  Clock,
  ExportedSpan,
  FetchLike,
  FetchResponseLike,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  ProblemType,
  Score,
  SpanHandle,
  SpanKind,
  SpanOptions,
  SpanStatus,
  TimerHandle,
  Usage,
  WrapOptions,
} from "./types";
export {
  reincarn8Middleware,
  traceTools,
  type Reincarn8Middleware,
  type AiSdkCallOptionsLike,
  type AiSdkGenerateResultLike,
  type AiSdkModelLike,
  type AiSdkOptions,
  type AiSdkStreamResultLike,
  type AiSdkToolLike,
  type AiSdkWrapOptions,
} from "./ai-sdk";
export {
  ClaudeAgentReplayError,
  traceClaudeAgent,
  type ClaudeAgentAssistantMessageLike,
  type ClaudeAgentContentBlockLike,
  type ClaudeAgentResultMessageLike,
  type ClaudeAgentUserMessageLike,
  type TraceClaudeAgentOptions,
} from "./claude-agent";
export { wrapChatOpenAI, type ChatOpenAILike } from "./langchain";
export { wrapAnthropic, type AnthropicClientLike } from "./llm/anthropic";
export { traceToolExecute, type TraceToolExecuteOptions } from "./tool-execute";
export type { LlmWrapperOptions } from "./llm/common";
export { wrapGenAI, type GenAIClientLike, type GenAIWrapperOptions } from "./llm/genai";
export { wrapOpenAI, type OpenAIClientLike } from "./llm/openai";
export { ReplayBlockedError, ReplayDivergenceError, ReplaySetupError } from "./replay/errors";
export { failurePoint } from "./replay/failure-point";
export { isReplayedError } from "./replay/session";
export type { FailurePointSpan } from "./replay/failure-point";
export type {
  FindBreakAttempt,
  FindBreakCheck,
  FindBreakOptions,
  FindBreakResult,
  FindBreakRun,
  FindBreakStatus,
  FindBreakStep,
} from "./replay/find-break";
export type {
  Cassette,
  CassetteSpan,
  ReplayDivergence,
  ReplayDivergenceKind,
  ReplayDivergenceRegion,
  ReplayMode,
  RecordResult,
  ReplayOptions,
  ReplayResult,
  ReplaySetupErrorCode,
  ReplayStep,
} from "./replay/types";
