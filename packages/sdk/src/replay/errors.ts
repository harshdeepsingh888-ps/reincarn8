import { blockedToolMessage } from "./messages";
import type { ReplayDivergence, ReplaySetupErrorCode } from "./types";

/**
 * LangChain.js (@langchain/core 1.3.0 and newer) reads this global-registry
 * symbol before retrying a failed call: false means "do not retry". Its
 * default AsyncCaller, which every ChatAnthropic call goes through, otherwise
 * retries any error without a non-retryable HTTP status six times with
 * backoff, and each retry of a replay error meets the next recorded call: a
 * diverging replay then takes minutes and ends with the wrong error. Set
 * non-enumerable, so it changes neither JSON nor what is recorded.
 */
const LANGCHAIN_RETRYABLE = Symbol.for("langchain.errors.retryable");

/**
 * Marks a replay error as not to be retried, for the frameworks that retry
 * a failed model call:
 * - LangChain.js reads the symbol above;
 * - Mastra (@mastra/core 1.91.0, isRetryableModelError) and the AI SDK's
 *   APICallError convention read a boolean `isRetryable`. Mastra retries an
 *   error without one when maxRetries is above 0, and a retried replay error
 *   runs the call live: the replay then reports success.
 * Both non-enumerable, so they change neither JSON nor what is recorded.
 */
function markNotRetryable(error: Error): void {
  Object.defineProperty(error, LANGCHAIN_RETRYABLE, { value: false, configurable: true });
  Object.defineProperty(error, "isRetryable", { value: false, configurable: true });
}

/**
 * r8.replay could not start: the only error r8.replay rejects with, before
 * the replayed function runs. `code` says why.
 */
export class ReplaySetupError extends Error {
  override name = "ReplaySetupError";
  /** Always false: see markNotRetryable. */
  declare readonly isRetryable: false;
  readonly code: ReplaySetupErrorCode;
  /** Span ids involved, for not_replayable: those whose recording cannot be served. */
  readonly spanIds: readonly string[];

  constructor(code: ReplaySetupErrorCode, message: string, spanIds: readonly string[] = []) {
    super(message);
    this.code = code;
    this.spanIds = spanIds;
    markNotRetryable(this);
  }
}

/**
 * Thrown at a call during replay, before the replay point, that differs
 * from the recording (with onDivergence "error", the default); and then at
 * every later model, tool or retrieval call of that replay, which does not
 * run: `divergence` is always the first one, and the message says the call
 * was not run.
 */
export class ReplayDivergenceError extends Error {
  override name = "ReplayDivergenceError";
  /** Always false: see markNotRetryable. */
  declare readonly isRetryable: false;
  readonly divergence: ReplayDivergence;

  constructor(divergence: ReplayDivergence, message: string = divergence.message) {
    super(message);
    this.divergence = divergence;
    markNotRetryable(this);
  }
}

/**
 * Thrown at a tool call after the replay point that would run live with a
 * new input, when the tool is not in liveTools: running it could repeat a
 * side effect (an email, a payment) the recording already made.
 */
export class ReplayBlockedError extends Error {
  override name = "ReplayBlockedError";
  /** Always false: see markNotRetryable. */
  declare readonly isRetryable: false;
  readonly toolName: string;

  constructor(toolName: string) {
    super(blockedToolMessage(toolName, "liveTools"));
    this.toolName = toolName;
    markNotRetryable(this);
  }
}
