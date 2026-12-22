/**
 * Spans as an instrumentation of the OpenTelemetry GenAI semantic
 * conventions v0.1.0 sends them (open-telemetry/semantic-conventions-genai,
 * model/gen-ai): messages, system instructions and tool definitions as
 * structured AnyValues, or as JSON text, as instrumentations before v0.1.0
 * send them.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A JSON value as an OTLP AnyValue (proto3 JSON form): whole numbers as intValue. */
export function anyOf(value: Json): Record<string, unknown> {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(anyOf) } };
  if (value === null) return {};
  return { kvlistValue: { values: Object.entries(value).map(([key, item]) => ({ key, value: anyOf(item) })) } };
}

export const SYSTEM_INSTRUCTIONS: Json = [
  { type: "text", content: "You are a weather assistant." },
  { type: "text", content: "Answer in one sentence." },
];

/** message → parts → a tool_call part whose arguments are a nested object. */
export const INPUT_MESSAGES: Json = [
  { role: "user", parts: [{ type: "text", content: "Will it rain in Oslo?" }] },
  {
    role: "assistant",
    parts: [
      {
        type: "tool_call",
        id: "call_1",
        name: "get_weather",
        arguments: { city: "Oslo", options: { units: "metric", days: 2, hourly: [6, 12, 18] } },
      },
    ],
  },
  {
    role: "tool",
    parts: [{ type: "tool_call_response", id: "call_1", response: { rainMm: 3.5, conditions: ["rain", "wind"] } }],
  },
];

export const OUTPUT_MESSAGES: Json = [
  { role: "assistant", parts: [{ type: "text", content: "Yes, take an umbrella." }], finish_reason: "stop" },
];

export const TOOL_DEFINITIONS: Json = [
  {
    type: "function",
    name: "get_weather",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
];

/** A chat span's content attributes, structured (v0.1.0) or as JSON text (earlier). */
export function chatContent(form: "structured" | "text"): Record<string, Record<string, unknown>> {
  const value = (json: Json) => (form === "structured" ? anyOf(json) : { stringValue: JSON.stringify(json) });
  return {
    "gen_ai.operation.name": { stringValue: "chat" },
    "gen_ai.request.model": { stringValue: "gpt-4o-mini" },
    "gen_ai.provider.name": { stringValue: "openai" },
    "gen_ai.system_instructions": value(SYSTEM_INSTRUCTIONS),
    "gen_ai.input.messages": value(INPUT_MESSAGES),
    "gen_ai.output.messages": value(OUTPUT_MESSAGES),
    "gen_ai.tool.definitions": value(TOOL_DEFINITIONS),
  };
}

/** An ExportTraceServiceRequest in JSON with one span per attribute set. */
export function genAiExport(spans: ReadonlyArray<Record<string, Record<string, unknown>>>): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "weather-agent" } }] },
        scopeSpans: [
          {
            scope: { name: "opentelemetry.instrumentation.openai_v2", version: "2.4b0" },
            spans: spans.map((attributes, index) => ({
              traceId: "5b8efff798038103d269b633813fc60c",
              spanId: `e0000000000000${String(index + 1).padStart(2, "0")}`,
              name: `span ${index + 1}`,
              kind: 3,
              startTimeUnixNano: "1772359200000000000",
              endTimeUnixNano: "1772359201000000000",
              attributes: Object.entries(attributes).map(([key, value]) => ({ key, value })),
              status: {},
            })),
          },
        ],
      },
    ],
  };
}
