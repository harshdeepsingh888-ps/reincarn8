/**
 * How much a divergence matters. Replays of LLM agents almost never match
 * word for word, so the diff classes each differing row:
 *
 * - status: one side ok, the other an error; or both errors of another
 *   type (error.type). Only the message differing is wording: messages
 *   often hold ids and timestamps.
 * - path: the run took another way: a span only on one side, another name
 *   or kind, or an llm call that now calls other tools (or none).
 * - arguments: the same step made with other parameters: a tool span's (or
 *   retrieval span's) input, the arguments of an llm call's tool calls
 *   (compared as parsed JSON), or another model.
 * - wording: the same step with other text: an llm call with the same tool
 *   calls and model, a tool with the same input and another output, both
 *   sides failing with another message, or an agent or function span whose
 *   payloads differ (its children say how).
 *
 * Severity, highest first: status, path, arguments, wording.
 */
import type { JsonValue } from "../../shared/json";
import type { DiffChange, DiffState, SpanKind, SpanStatus } from "./types";

export const DIVERGENCE_CLASSES = ["status", "path", "arguments", "wording"] as const;
export type DivergenceClass = (typeof DIVERGENCE_CLASSES)[number];

/** A tool call an llm span's output asks for: its name and canonical arguments. */
export interface ToolCall {
  name: string;
  arguments: string;
}

function isObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted, so key order and whitespace do not count. */
function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Arguments as parsed JSON when they are JSON text; other text as is, trimmed. */
function canonicalArguments(value: JsonValue | undefined): string {
  if (value === undefined) {
    return "null";
  }
  if (typeof value === "string") {
    try {
      return canonicalJson(JSON.parse(value) as JsonValue);
    } catch {
      return JSON.stringify(value.trim());
    }
  }
  return canonicalJson(value);
}

/** Item and block types that are a tool call, with where their arguments are. */
const CALL_TYPES: Record<string, string> = {
  tool_use: "input", // Anthropic Messages
  server_tool_use: "input",
  function_call: "arguments", // OpenAI Responses
  custom_tool_call: "input",
  tool_call: "arguments", // OpenTelemetry GenAI parts
  server_tool_call: "server_tool_call",
};

const TRUNCATED_KEY = "reincarn8.truncated";

/**
 * The tool calls in an llm span's output, in the shapes the transcript
 * reads: OpenAI Chat's tool_calls (and legacy function_call), Anthropic's
 * tool_use blocks, the Responses API's function_call items, GenAI tool_call
 * parts. Null when the output was not recorded or was truncated: then the
 * calls are unknown, not none.
 */
export function toolCallsOf(output: JsonValue | undefined): ToolCall[] | null {
  if (output === undefined || (isObject(output) && output[TRUNCATED_KEY] !== undefined)) {
    return null;
  }
  const calls: ToolCall[] = [];
  const walk = (value: JsonValue, key: string | null, depth: number) => {
    if (depth > 64) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, null, depth + 1);
      return;
    }
    if (!isObject(value)) return;
    const fn = value.function;
    const argsKey = typeof value.type === "string" ? CALL_TYPES[value.type] : undefined;
    if (isObject(fn) && typeof fn.name === "string") {
      calls.push({ name: fn.name, arguments: canonicalArguments(fn.arguments) });
    } else if (argsKey !== undefined && typeof value.name === "string") {
      calls.push({ name: value.name, arguments: canonicalArguments(value[argsKey]) });
    } else if (key === "function_call" && typeof value.name === "string") {
      calls.push({ name: value.name, arguments: canonicalArguments(value.arguments) });
    } else {
      for (const [childKey, child] of Object.entries(value)) walk(child, childKey, depth + 1);
    }
  };
  walk(output, null, 0);
  return calls;
}

/** What classification reads of each side of a row. */
export interface DivergenceSide {
  name: string;
  kind: SpanKind;
  status: SpanStatus;
  /** error.type, or null. */
  errorType: string | null;
  /** For an llm span: see toolCallsOf. Null when unknown or not an llm span. */
  toolCalls: ToolCall[] | null;
}

/** Calls in a stable order: parallel tool calls may come back in another order. */
function sortedKeys(calls: readonly ToolCall[], withArguments: boolean): string[] {
  return calls.map((call) => (withArguments ? `${call.name}\u0000${call.arguments}` : call.name)).sort();
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * The class of a row, or null when it does not differ (same, cached,
 * skipped). `changes` is what the diff found between the two sides.
 */
export function classifyDivergence(
  state: DiffState,
  base: DivergenceSide | undefined,
  head: DivergenceSide | undefined,
  changes: readonly DiffChange[],
): DivergenceClass | null {
  if (state === "added" || state === "removed") {
    return "path";
  }
  if (state !== "changed" || base === undefined || head === undefined) {
    return null;
  }
  if (base.status !== head.status || (head.status === "error" && base.errorType !== head.errorType)) {
    return "status";
  }
  if (base.name !== head.name || base.kind !== head.kind) {
    return "path";
  }
  if (head.kind === "llm" && base.toolCalls !== null && head.toolCalls !== null) {
    if (!sameList(sortedKeys(base.toolCalls, false), sortedKeys(head.toolCalls, false))) {
      return "path";
    }
    if (!sameList(sortedKeys(base.toolCalls, true), sortedKeys(head.toolCalls, true))) {
      return "arguments";
    }
  }
  // Comparing two models is what a diff is often for: never wording.
  if (changes.includes("model")) {
    return "arguments";
  }
  if ((head.kind === "tool" || head.kind === "retrieval") && changes.includes("input")) {
    return "arguments";
  }
  return "wording";
}
