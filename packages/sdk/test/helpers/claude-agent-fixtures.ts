/**
 * Claude Agent SDK runs, as the messages @anthropic-ai/claude-agent-sdk
 * streams (the CLI's JSON).
 *
 * MODELED ON THE TYPES, NOT CAPTURED FROM A LIVE RUN. The shapes follow
 * sdk.d.ts of @anthropic-ai/claude-agent-sdk 0.3.356: SDKAssistantMessage
 * (a BetaMessage under `message`; when streamed, one frame per content block,
 * all with the same message.id and stop_reason still null), SDKUserMessage
 * (tool results, with the tool's own tool_use_result beside them) and
 * SDKResultMessage. A capture of a real run needs the SDK installed and an
 * API key; until then, these are the contract. The Python twin is
 * python/tests/claude_agent_fixtures.py.
 */

export const MODEL = "claude-sonnet-4-5";
export const SESSION = "6f1c2d1e-0000-4000-8000-000000000001";

/** [arrival ms after the run started, message] */
export type Timed = ReadonlyArray<readonly [number, unknown]>;

export function usage(outputTokens: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    input_tokens: 12,
    output_tokens: outputTokens,
    cache_read_input_tokens: 2000,
    cache_creation_input_tokens: 300,
    ...extra,
  };
}

export function assistant(
  id: string | undefined,
  content: unknown[],
  extra: { usage?: Record<string, unknown>; parent?: string; stop_reason?: string; error?: string } = {},
): Record<string, unknown> {
  return {
    type: "assistant",
    message: {
      ...(id === undefined ? {} : { id }),
      type: "message",
      role: "assistant",
      model: MODEL,
      content,
      stop_reason: extra.stop_reason ?? null,
      ...(extra.usage === undefined ? {} : { usage: extra.usage }),
    },
    parent_tool_use_id: extra.parent ?? null,
    ...(extra.error === undefined ? {} : { error: extra.error }),
    uuid: `uuid-${id ?? "none"}-${content.length}`,
    session_id: SESSION,
  };
}

export function toolResults(
  results: Array<{ id: string; content: unknown; isError?: boolean }>,
  extra: { parent?: string; toolUseResult?: unknown } = {},
): Record<string, unknown> {
  return {
    type: "user",
    message: {
      role: "user",
      content: results.map((r) => ({
        type: "tool_result",
        tool_use_id: r.id,
        content: r.content,
        ...(r.isError === undefined ? {} : { is_error: r.isError }),
      })),
    },
    parent_tool_use_id: extra.parent ?? null,
    ...(extra.toolUseResult === undefined ? {} : { tool_use_result: extra.toolUseResult }),
    session_id: SESSION,
  };
}

export function result(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 4200,
    duration_api_ms: 3100,
    is_error: false,
    num_turns: 2,
    session_id: SESSION,
    stop_reason: "end_turn",
    total_cost_usd: 0.0123,
    result: "It is 14°C and raining in Oslo.",
    usage: { input_tokens: 24, output_tokens: 40 },
    modelUsage: { [MODEL]: { inputTokens: 24, outputTokens: 40, costUSD: 0.0123 } },
    permission_denials: [],
    ...extra,
  };
}

/** A thought, a tool call, its result, an answer, the result. */
export function weatherRun(): Timed {
  return [
    [10, { type: "system", subtype: "init", session_id: SESSION, model: MODEL, tools: ["get_weather"] }],
    [500, assistant("msg_01", [{ type: "thinking", thinking: "Need the weather.", signature: "sig-opaque" }],
      { usage: usage(1) })],
    [520, assistant("msg_01", [{ type: "text", text: "Checking." }], { usage: usage(1) })],
    [600, assistant("msg_01", [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Oslo" } }],
      { usage: usage(31) })],
    [900, toolResults([{ id: "toolu_1", content: "14°C, rain" }], { toolUseResult: { temperature: 14, sky: "rain" } })],
    [1500, assistant("msg_02", [{ type: "text", text: "It is 14°C and raining in Oslo." }],
      { usage: usage(9), stop_reason: "end_turn" })],
    [1510, result()],
  ];
}
