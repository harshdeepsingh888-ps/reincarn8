/**
 * Records a Claude Agent SDK run from the messages it streams.
 *
 *     for await (const message of traceClaudeAgent(query({ prompt, options }), { name: "my-agent" })) { ... }
 *
 * Every message is passed through unchanged. The agent loop runs inside the
 * Claude Code CLI, which the SDK starts as a subprocess, so the run is
 * recorded from what the SDK streams back rather than from the calls
 * themselves. @anthropic-ai/claude-agent-sdk hands over the CLI's JSON as is:
 * messages are told apart by `type`, with no import of the SDK. The types
 * below are the few fields read, modeled on sdk.d.ts of
 * @anthropic-ai/claude-agent-sdk 0.3.356 (SDKAssistantMessage,
 * SDKUserMessage, SDKResultMessage). The Python twin is
 * python/src/reincarn8/claude_agent.py.
 *
 * The spans:
 * - one agent span for the run. Its status is the result message's
 *   is_error, and its output `result`. It carries the SDK's own figures as
 *   attributes (claude_agent.*): total_cost_usd, num_turns, duration_ms,
 *   duration_api_ms, session_id, subtype, stop_reason, and modelUsage as
 *   claude_agent.model_usage. It sends no costUsd: the server prices each
 *   llm span as it does a wrapAnthropic call, and a reported total on the
 *   root as well would count the run twice.
 * - one llm span per model message. The CLI streams one frame per content
 *   block, all with the same message.id, so frames are grouped by
 *   (parent_tool_use_id, message.id). Their usage is merged, later values
 *   winning, never summed.
 * - one tool span per tool_use block, ended by the tool_result with the same
 *   id (is_error gives an error status). Its output is the content the model
 *   was shown; the SDK's own tool_use_result is in the
 *   claude_agent.tool_use_result attribute.
 * - a subagent's messages (parent_tool_use_id set to the id of the Agent tool
 *   call that started it) nest under that tool span.
 *
 * Times are message arrival times. An llm span starts when the previous
 * message in its chain arrived (the request was sent at some point after it:
 * an approximation) and ends when its last frame arrived.
 */

import { mergeUsage, recordInputUsage, recordStopReason } from "./llm/anthropic";
import { isRecord, readNumber, readString, RESPONSE_ID_ATTRIBUTE, resolveTracer } from "./llm/common";
import { toJsonValue } from "./serialize";
import type { RecordingSpan, StartSpanRequest, Tracer } from "./tracer";
import type { Reincarn8 } from "./types";

/** Where the docs explain what a Claude Agent SDK recording can and cannot do. */
export const CLAUDE_AGENT_DOCS_URL =
  "https://github.com/harshdeepsingh888-ps/reincarn8/blob/master/packages/sdk/README.md#claude-agent-sdk";

export const TOOL_USE_ID_ATTRIBUTE = "claude_agent.tool_use_id";
/** The SDK's own result for a tool (SDKUserMessage.tool_use_result), next to the content the model was shown. */
export const TOOL_USE_RESULT_ATTRIBUTE = "claude_agent.tool_use_result";
/** The result message's figures, as the SDK reported them, on the agent span. */
const RESULT_ATTRIBUTES: ReadonlyArray<readonly [string, string]> = [
  ["total_cost_usd", "claude_agent.total_cost_usd"],
  ["num_turns", "claude_agent.num_turns"],
  ["duration_ms", "claude_agent.duration_ms"],
  ["duration_api_ms", "claude_agent.duration_api_ms"],
  ["session_id", "claude_agent.session_id"],
  ["subtype", "claude_agent.result_subtype"],
  ["stop_reason", "claude_agent.stop_reason"],
];

/** A content block of an assistant or user message (BetaContentBlock, ToolResultBlockParam). */
export interface ClaudeAgentContentBlockLike {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  thinking?: string;
  signature?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

/** SDKAssistantMessage: the API message under `message`. */
export interface ClaudeAgentAssistantMessageLike {
  type: "assistant";
  message: {
    id?: string;
    model?: string;
    content?: ClaudeAgentContentBlockLike[];
    usage?: Record<string, unknown> | null;
    stop_reason?: string | null;
  };
  parent_tool_use_id?: string | null;
  error?: unknown;
}

/** SDKUserMessage: tool results come back as one. */
export interface ClaudeAgentUserMessageLike {
  type: "user";
  message: { role?: string; content?: string | ClaudeAgentContentBlockLike[] };
  parent_tool_use_id?: string | null;
  tool_use_result?: unknown;
}

/** SDKResultMessage (success, or one of the error subtypes). */
export interface ClaudeAgentResultMessageLike {
  type: "result";
  subtype?: string;
  is_error?: boolean;
  result?: string;
  errors?: string[];
  total_cost_usd?: number;
  num_turns?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  session_id?: string;
  stop_reason?: string | null;
  modelUsage?: Record<string, unknown>;
}

export interface TraceClaudeAgentOptions {
  /** The agent span's name. Default "claude-agent". */
  name?: string;
  /** Recorded as the agent span's input, such as the prompt. */
  input?: unknown;
  /** The Reincarn8 that records the run. Defaults to the most recently created one. */
  reincarn8?: Reincarn8;
}

/** Thrown when traceClaudeAgent runs inside r8.replay or cassetteTest. */
export class ClaudeAgentReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeAgentReplayError";
  }
}

/** The error recorded on a tool span whose tool_result has is_error set. */
export class ClaudeAgentToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeAgentToolError";
  }
}

/** The error recorded on the agent span when the result message has is_error set. */
export class ClaudeAgentRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeAgentRunError";
  }
}

/** The error recorded on spans still open when the message stream ended early. */
export class ClaudeAgentStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeAgentStreamError";
  }
}

function blocks(message: Record<string, unknown>): Record<string, unknown>[] {
  const payload = message.message;
  const content = isRecord(payload) ? payload.content : undefined;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function resultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((item) => (isRecord(item) && typeof item.text === "string" ? item.text : undefined))
      .filter((text): text is string => text !== undefined)
      .join("\n");
  }
  return "the tool reported an error";
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** An llm span in progress: one model message, built from its frames. */
interface Call {
  span: RecordingSpan;
  messageId: string | undefined;
  lastFrameMs: number;
  usage: Record<string, unknown> | undefined;
  blocks: unknown[];
  error: string | undefined;
}

/** The messages of the main agent (key undefined) or of one subagent (key: the id of its Agent tool call). */
interface Chain {
  parent: RecordingSpan;
  lastArrivalMs: number;
  call: Call | undefined;
}

interface Tool {
  span: RecordingSpan;
  chain: string | undefined;
  startMs: number;
}

class Recorder {
  private readonly chains = new Map<string | undefined, Chain>();
  private readonly tools = new Map<string, Tool>();
  private result: Record<string, unknown> | undefined;

  constructor(
    private readonly tracer: Tracer,
    private readonly root: RecordingSpan,
    startMs: number,
  ) {
    this.chains.set(undefined, { parent: root, lastArrivalMs: startMs, call: undefined });
  }

  private now(): number {
    return this.tracer.config.monotonicNow();
  }

  private child(parent: RecordingSpan, request: Omit<StartSpanRequest, "newTrace">, startMs: number) {
    return this.tracer.storage.run(parent.context, () =>
      this.tracer.startSpan({ ...request, newTrace: false, startMonotonicMs: startMs }),
    );
  }

  private chain(key: string | undefined, now: number): Chain {
    let chain = this.chains.get(key);
    if (chain === undefined) {
      const tool = key === undefined ? undefined : this.tools.get(key);
      chain = { parent: tool?.span ?? this.root, lastArrivalMs: tool?.startMs ?? now, call: undefined };
      this.chains.set(key, chain);
    }
    return chain;
  }

  add(message: unknown): void {
    if (!isRecord(message)) {
      return;
    }
    const now = this.now();
    if (message.type === "assistant") {
      this.assistant(message, now);
    } else if (message.type === "user") {
      this.user(message, now);
    } else if (message.type === "result") {
      this.resultMessage(message, now);
    }
  }

  private assistant(message: Record<string, unknown>, now: number): void {
    const payload = isRecord(message.message) ? message.message : {};
    const parentId = stringOrUndefined(message.parent_tool_use_id);
    const chain = this.chain(parentId, now);
    const messageId = readString(payload, "id");
    let call = chain.call;
    if (call !== undefined && (messageId === undefined || call.messageId !== messageId)) {
      this.closeCall(chain);
      call = undefined;
    }
    if (call === undefined) {
      const model = readString(payload, "model");
      const span = this.child(chain.parent, { name: model === undefined ? "chat" : `chat ${model}`, kind: "llm" },
        chain.lastArrivalMs);
      if (span === undefined) {
        return;
      }
      span.setModel(model, "anthropic");
      call = { span, messageId, lastFrameMs: now, usage: undefined, blocks: [], error: undefined };
      chain.call = call;
    }
    call.lastFrameMs = now;
    chain.lastArrivalMs = now;
    const usage = payload.usage;
    if (isRecord(usage)) {
      call.usage = mergeUsage(call.usage, usage);
    }
    if (message.error !== undefined && message.error !== null) {
      call.error = String(message.error);
    }
    recordStopReason(call.span, readString(payload, "stop_reason"));
    if (messageId !== undefined) {
      call.span.setSdkAttribute(RESPONSE_ID_ATTRIBUTE, messageId);
    }
    for (const block of blocks(message)) {
      // A thinking block's signature is an opaque token for the API: not worth storing.
      const { signature: _signature, ...kept } = block;
      call.blocks.push(kept);
      const id = block.id;
      if (block.type === "tool_use" && typeof id === "string") {
        const name = readString(block, "name");
        const tool = this.child(chain.parent, { name: name ?? "tool", kind: "tool", input: { value: block.input } },
          now);
        if (tool !== undefined) {
          tool.setSdkAttribute(TOOL_USE_ID_ATTRIBUTE, id);
          this.tools.set(id, { span: tool, chain: parentId, startMs: now });
        }
      }
    }
  }

  private closeCall(chain: Chain): void {
    const call = chain.call;
    if (call === undefined) {
      return;
    }
    chain.call = undefined;
    const usage = call.usage ?? {};
    recordInputUsage(call.span, usage);
    const outputTokens = readNumber(usage, "output_tokens");
    if (outputTokens !== undefined) {
      call.span.setUsage({ outputTokens });
    }
    const value = { role: "assistant", content: call.blocks };
    if (call.error !== undefined) {
      call.span.setOutput(value);
      call.span.end({ ok: false, error: new ClaudeAgentRunError(call.error) }, call.lastFrameMs);
    } else {
      call.span.end({ ok: true, value }, call.lastFrameMs);
    }
  }

  private user(message: Record<string, unknown>, now: number): void {
    const chain = this.chain(stringOrUndefined(message.parent_tool_use_id), now);
    // The model message stays open: a parallel tool's result can arrive before its later frames.
    // It closes on the next message id, the result, or the end of the run, at its last frame.
    chain.lastArrivalMs = now;
    const results = blocks(message).filter((block) => block.type === "tool_result");
    const ownResult = message.tool_use_result;
    for (const block of results) {
      const toolId = block.tool_use_id;
      const tool = typeof toolId === "string" ? this.tools.get(toolId) : undefined;
      if (tool === undefined || typeof toolId !== "string") {
        continue;
      }
      this.tools.delete(toolId);
      this.closeChain(toolId, now, undefined);
      // The output is what the model was shown: the CLI streams no llm input, so this is the only
      // place it is recorded, and what the next call read. The SDK's own result, when it is this
      // tool's, goes in an attribute (serialized and truncated with the span's other attributes).
      if (ownResult !== undefined && ownResult !== null && results.length === 1) {
        tool.span.handle.setAttributes({ [TOOL_USE_RESULT_ATTRIBUTE]: ownResult });
      }
      const content = block.content;
      if (block.is_error === true) {
        tool.span.setOutput(content);
        tool.span.end({ ok: false, error: new ClaudeAgentToolError(resultText(content)) }, now);
      } else {
        tool.span.end({ ok: true, value: content }, now);
      }
    }
  }

  /** Ends what is still open in a chain: its model message, and its tools and their subagents. */
  private closeChain(key: string | undefined, now: number, cause: unknown): void {
    const chain = this.chains.get(key);
    if (key !== undefined) {
      this.chains.delete(key);
    }
    if (chain !== undefined) {
      this.closeCall(chain);
    }
    for (const [toolId, tool] of [...this.tools]) {
      if (tool.chain === key) {
        this.tools.delete(toolId);
        this.closeChain(toolId, now, cause);
        const failure = cause ?? new ClaudeAgentStreamError("the run ended before this tool's result arrived");
        tool.span.end({ ok: false, error: failure }, now);
      }
    }
  }

  private resultMessage(message: Record<string, unknown>, now: number): void {
    this.result = message;
    this.closeCall(this.chain(undefined, now));
    for (const [key, attribute] of RESULT_ATTRIBUTES) {
      const value = toJsonValue(message[key]);
      if (value !== undefined && value !== null) {
        this.root.setSdkAttribute(attribute, value);
      }
    }
    const modelUsage = isRecord(message.modelUsage) ? toJsonValue(message.modelUsage) : undefined;
    if (modelUsage !== undefined) {
      this.root.setSdkAttribute("claude_agent.model_usage", modelUsage);
    }
  }

  /** Ends every open span, then the agent span. cause: why the stream stopped early, if it did. */
  finish(cause: unknown, abandoned: boolean): void {
    const now = this.now();
    for (const key of [...this.chains.keys()]) {
      if (key !== undefined && this.chains.has(key)) {
        this.closeChain(key, now, cause);
      }
    }
    this.closeChain(undefined, now, cause);
    const result = this.result;
    if (result === undefined) {
      const failure = cause ?? new ClaudeAgentStreamError("the message stream ended without a result message");
      this.root.end({ ok: false, error: failure });
      return;
    }
    const value = result.result;
    if (result.is_error === true) {
      const errors = Array.isArray(result.errors) ? result.errors.map(String) : [];
      const subtype = readString(result, "subtype");
      this.root.setOutput(value);
      this.root.end({
        ok: false,
        error: new ClaudeAgentRunError(errors.length > 0 ? errors.join("; ") : `the run failed (${subtype})`),
      });
    } else if (cause !== undefined && !abandoned) {
      this.root.setOutput(value);
      this.root.end({ ok: false, error: cause });
    } else {
      this.root.end({ ok: true, value });
    }
  }
}

/**
 * Passes the messages of a Claude Agent SDK run through unchanged, recording
 * the run as it goes.
 *
 * messages: what query() from @anthropic-ai/claude-agent-sdk returns. Leaving
 * a `for await` loop early (break, return, throw) calls the generator's
 * return(): spans still open then end with a ClaudeAgentStreamError, and the
 * SDK's iterator is closed too.
 *
 * Throws ClaudeAgentReplayError inside r8.replay or cassetteTest: the run
 * happens in the Claude Code CLI, where a replay cannot serve its calls.
 */
export async function* traceClaudeAgent<T>(
  messages: AsyncIterable<T>,
  options: TraceClaudeAgentOptions = {},
): AsyncGenerator<T, void, undefined> {
  const tracer = resolveTracer(options);
  const iterator = messages[Symbol.asyncIterator]();
  if (tracer?.inReplay() === true) {
    await iterator.return?.();
    throw new ClaudeAgentReplayError(
      "A Claude Agent SDK run cannot be replayed: its model and tool calls happen inside the Claude Code CLI, " +
        `out of the replay's reach. See ${CLAUDE_AGENT_DOCS_URL}`,
    );
  }
  const root = tracer?.startSpan({
    name: options.name ?? "claude-agent",
    kind: "agent",
    ...(options.input === undefined ? {} : { input: { value: options.input } }),
    newTrace: false,
  });
  const recorder =
    tracer !== undefined && root !== undefined ? new Recorder(tracer, root, tracer.config.monotonicNow()) : undefined;
  const record = (step: (recorder: Recorder) => void) => {
    if (recorder === undefined || tracer === undefined) {
      return;
    }
    try {
      step(recorder);
    } catch (error) {
      tracer.report("internal", "Could not record a Claude Agent SDK message", error);
    }
  };

  let completed = false;
  let failed = false;
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) {
        completed = true;
        break;
      }
      const message = next.value;
      record((r) => r.add(message));
      yield message;
    }
  } catch (error) {
    failed = true;
    record((r) => r.finish(error, false));
    throw error;
  } finally {
    if (completed) {
      record((r) => r.finish(undefined, false));
    } else if (!failed) {
      record((r) => r.finish(new ClaudeAgentStreamError("the message stream was closed before it finished"), true));
      await iterator.return?.();
    }
  }
}
