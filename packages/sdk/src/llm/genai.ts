import { GENAI_CHUNKS_ATTRIBUTE, GENAI_RESPONSE_ATTRIBUTE } from "../attributes";
import type { Mask } from "../mask";
import { isReplayedError, markReplayed, replayedError, type SpanReplay } from "../replay/session";
import type { CassetteSpan } from "../replay/types";
import { safeGet, toJsonValue, TRUNCATED_KEY } from "../serialize";
import { sharedState } from "../shared-state";
import type { RecordingSpan } from "../tracer";
import type { JsonObject, JsonValue } from "../types";
import {
  asArray,
  CACHE_READ_TOKENS_ATTRIBUTE,
  FINISH_REASONS_ATTRIBUTE,
  isRecord,
  patchMethod,
  readNumber,
  readString,
  recordServiceTier,
  resourceAt,
  RESPONSE_ID_ATTRIBUTE,
  serveLlmCall,
  type LlmAdapter,
  type LlmWrapperOptions,
  type ReportedFailure,
  type StreamAccumulator,
} from "./common";
import { recordedFinishReasons, recordedId, recordedNumber, type RecordedLlmCall } from "./replay";

/**
 * wrapGenAI, for Google's @google/genai (read against 3.12.0).
 *
 * What a call records, and what a replay builds its response from:
 *
 * - the span's output: the candidate's content ({ role, parts }), or the
 *   list of them when there are several;
 * - reincarn8.genai.response: the rest of the response, everything the
 *   caller could read but that content;
 * - reincarn8.genai.chunks, for a streamed call: its chunks, whole.
 *
 * fixtures/contract/genai-calls.json holds the exact shapes, for both SDKs.
 */

const OPERATION = "generate_content";
const OPERATION_NAME_ATTRIBUTE = "gen_ai.operation.name";
/** Set when the client may run tools itself, inside the one call (see usesAutomaticFunctionCalling). */
const AFC_ATTRIBUTE = "reincarn8.genai.afc";
/** "last_round_trip" when the usage leaves out the call's earlier requests, so a cost from it is a lower bound. */
const USAGE_SCOPE_ATTRIBUTE = "reincarn8.genai.usage_scope";

const GEMINI_API = "gcp.gemini";
const VERTEX_AI = "gcp.vertex_ai";

/** The part of a GoogleGenAI client this wraps; the @google/genai package is not needed. */
export interface GenAIClientLike {
  models: {
    generateContent: (...args: never[]) => unknown;
    generateContentStream: (...args: never[]) => unknown;
  };
}

export interface GenAIWrapperOptions extends LlmWrapperOptions {
  /**
   * @google/genai's GenerateContentResponse. A replayed call returns an
   * instance of it. Without it: of the class the last live response in this
   * process had, else of a stand-in with the same getters (text, data,
   * functionCalls, ...), which is not instanceof GenerateContentResponse.
   */
  responseClass?: new () => object;
  /**
   * @google/genai's ApiError, which a replayed call that had failed with
   * one rejects with. Without it: the class of the last live one in this
   * process, else an Error with the same name, status and message.
   */
  errorClass?: new (options: { message: string; status: number }) => Error;
}

type Fields = Record<string, unknown>;

/** An object's own enumerable properties, a throwing getter read as undefined. */
function ownFields(value: object): Fields {
  const fields: Fields = {};
  for (const key of Object.keys(value)) {
    fields[key] = safeGet(value, key);
  }
  return fields;
}

// The request.

/** "models/gemini-2.5-flash" is gemini-2.5-flash, as the response names it. */
function plainModel(model: string | undefined): string | undefined {
  return model?.startsWith("models/") === true ? model.slice("models/".length) : model;
}

function isCallableTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && typeof safeGet(tool, "callTool") === "function";
}

/**
 * Whether the client runs the tools itself (automatic function calling):
 * it is given a CallableTool, as mcpToTool() makes, and not told not to.
 * One generateContent then makes up to maximumRemoteCalls requests, and
 * only the last one's response and usage come back. As the client decides
 * it (shouldDisableAfc).
 */
function usesAutomaticFunctionCalling(config: unknown): boolean {
  if (!isRecord(config) || !asArray(safeGet(config, "tools")).some(isCallableTool)) {
    return false;
  }
  const settings = safeGet(config, "automaticFunctionCalling");
  if (!isRecord(settings)) {
    return true;
  }
  const calls = safeGet(settings, "maximumRemoteCalls");
  const valid = calls === undefined || calls === null || (Number.isInteger(calls) && (calls as number) > 0);
  return !safeGet(settings, "disable") && valid;
}

/** Whether the client will move the config's responseSchema: a JSON Schema, given where a Gemini Schema goes. */
function movesSchema(config: Fields): boolean {
  const schema = safeGet(config, "responseSchema");
  return isRecord(schema) && !safeGet(config, "responseJsonSchema") && Object.keys(schema).includes("$schema");
}

/**
 * Moves a JSON Schema in responseSchema to responseJsonSchema on the
 * caller's own config, as the client does while it makes a call: code that
 * reads or reuses the config sees the same in a replay.
 */
function moveSchema(params: Fields | undefined): void {
  const config = params === undefined ? undefined : safeGet(params, "config");
  try {
    if (isRecord(config) && movesSchema(config)) {
      config.responseJsonSchema = config.responseSchema;
      delete config.responseSchema;
    }
  } catch {
    // A frozen config: nothing to move it on.
  }
}

function isContent(value: unknown): boolean {
  return isRecord(value) && Array.isArray(value.parts);
}

/** A request's contents as the list the client makes of them: a string or parts are one user message. */
function contentList(contents: unknown): unknown[] {
  const items: unknown[] = Array.isArray(contents) ? contents : [contents];
  if (items.length > 0 && isContent(items[0])) {
    return [...items];
  }
  return [{ role: "user", parts: items.map((item) => (typeof item === "string" ? { text: item } : item)) }];
}

/**
 * Gives the caller's own request the turns a streamed call has made with
 * the tools the client runs, as the client does: it sets `contents` to a
 * new list, and leaves the caller's array as it was. Code that sends the
 * same request object again sends the same turns in a replay.
 */
function addToolTurns(params: Fields | undefined, turns: readonly unknown[]): void {
  try {
    if (params !== undefined) {
      params.contents = [...contentList(params.contents), ...turns];
    }
  } catch {
    // A frozen request: nothing to add them to.
  }
}

/**
 * The config as recorded: without what is not request data (the abort
 * signal, and the HTTP options, whose headers may hold a key), and with a
 * CallableTool marked rather than read, since it holds a live tool client.
 * A schema is recorded where the client moves it, so a config object used
 * for two calls is the same input both times.
 */
function recordedConfig(config: Fields): Fields {
  const recorded = ownFields(config);
  delete recorded.abortSignal;
  delete recorded.httpOptions;
  if (Array.isArray(recorded.tools)) {
    recorded.tools = recorded.tools.map((tool: unknown) => (isCallableTool(tool) ? { callableTool: true } : tool));
  }
  if (movesSchema(config)) {
    recorded.responseJsonSchema = recorded.responseSchema;
    delete recorded.responseSchema;
  }
  return recorded;
}

// The response.

/** A response's own fields. The HTTP headers are not recorded; the object that held them is. */
function responseFields(response: object): Fields {
  const fields = ownFields(response);
  if (fields.sdkHttpResponse !== undefined && fields.sdkHttpResponse !== null) {
    fields.sdkHttpResponse = { headers: {} };
  }
  // The client keeps this one, for a response it merged from several
  // requests, in a property that JSON leaves out.
  const initial = safeGet(response, "initialPromptTokenCount");
  const usage = fields.usageMetadata;
  if (typeof initial === "number" && isRecord(usage) && initial !== safeGet(usage, "promptTokenCount")) {
    fields.initialPromptTokenCount = initial;
  }
  return fields;
}

/** The candidates' content, as the span's output: the one candidate's, or one per candidate. */
function candidatesOutput(candidates: readonly unknown[]): unknown {
  const contents = candidates.map((candidate) => (isRecord(candidate) ? safeGet(candidate, "content") : undefined));
  return contents.length === 1 ? contents[0] : contents;
}

/** A response without its candidates' content. */
function withoutContent(response: Fields): Fields {
  if (!Array.isArray(response.candidates)) {
    return response;
  }
  const candidates = response.candidates.map((candidate: unknown) => {
    if (!isRecord(candidate)) {
      return candidate;
    }
    const fields = ownFields(candidate);
    delete fields.content;
    return fields;
  });
  return { ...response, candidates };
}

function pick(source: unknown, keys: readonly string[]): JsonObject {
  const picked: JsonObject = {};
  if (isRecord(source)) {
    for (const key of keys) {
      const value = toJsonValue(safeGet(source, key));
      if (value !== undefined) {
        picked[key] = value;
      }
    }
  }
  return picked;
}

/**
 * What is recorded of a response with captureContent: false: its ids,
 * counts and enums. A list of what to keep, so that a field a later API
 * version adds is left out; grounding, citations and URL context quote the
 * prompt and its sources.
 */
function responseMetadata(response: Fields): JsonObject {
  const metadata = pick(response, ["responseId", "modelVersion", "createTime", "usageMetadata", "initialPromptTokenCount"]);
  if (Array.isArray(response.candidates)) {
    metadata.candidates = response.candidates.map((candidate: unknown) =>
      pick(candidate, ["index", "finishReason", "safetyRatings"]),
    );
  }
  if (isRecord(response.promptFeedback)) {
    metadata.promptFeedback = pick(response.promptFeedback, ["blockReason", "safetyRatings"]);
  }
  return metadata;
}

/** Vertex AI says how it billed a call in trafficType; the tiers whose price is not the standard one. */
const TRAFFIC_TIERS: ReadonlyMap<string, string> = new Map([
  ["ON_DEMAND_PRIORITY", "priority"],
  ["ON_DEMAND_FLEX", "flex"],
  ["ON_DEMAND_OFFPEAK", "offpeak"],
  ["PROVISIONED_THROUGHPUT", "provisioned_throughput"],
]);

function sum(...counts: Array<number | undefined>): number | undefined {
  const known = counts.filter((count): count is number => count !== undefined);
  return known.length === 0 ? undefined : known.reduce((total, count) => total + count, 0);
}

/**
 * Records the tokens as they are billed. promptTokenCount already includes
 * the cached ones; what built-in tools returned is input too, counted
 * apart; thinking is billed as output, and counted apart. Of a response
 * the client merged from several requests (automatic continuation), the
 * usage is already their sum.
 */
function recordUsage(span: RecordingSpan, usage: unknown): void {
  if (!isRecord(usage)) {
    return;
  }
  span.setUsage({
    inputTokens: sum(readNumber(usage, "promptTokenCount"), readNumber(usage, "toolUsePromptTokenCount")),
    outputTokens: sum(readNumber(usage, "candidatesTokenCount"), readNumber(usage, "thoughtsTokenCount")),
  });
  const cached = readNumber(usage, "cachedContentTokenCount");
  if (cached !== undefined) {
    span.setSdkAttribute(CACHE_READ_TOKENS_ATTRIBUTE, cached);
  }
  const tier = readString(usage, "serviceTier")?.toLowerCase();
  // "unspecified" is the standard tier, by another name.
  recordServiceTier(
    span,
    tier === undefined || tier === "unspecified"
      ? TRAFFIC_TIERS.get(readString(usage, "trafficType") ?? "")
      : tier,
  );
}

/** The failure a response reports when the API answered nothing because it blocked the prompt. */
function promptBlocked(response: Fields): ReportedFailure {
  const feedback = response.promptFeedback;
  const reason = isRecord(feedback) ? readString(feedback, "blockReason") : undefined;
  if (reason === undefined || asArray(response.candidates).length > 0) {
    return undefined;
  }
  const failure = new Error(`The prompt was blocked: ${reason}`);
  failure.name = "PromptBlocked";
  return failure;
}

function recordFields(span: RecordingSpan, response: Fields): ReportedFailure {
  span.setModel(plainModel(readString(response, "modelVersion")));
  recordUsage(span, response.usageMetadata);
  const id = readString(response, "responseId");
  if (id !== undefined) {
    span.setSdkAttribute(RESPONSE_ID_ATTRIBUTE, id);
  }
  const candidates = asArray(response.candidates);
  const reasons = candidates
    .map((candidate) => (isRecord(candidate) ? readString(candidate, "finishReason") : undefined))
    .filter((reason): reason is string => reason !== undefined);
  if (reasons.length > 0) {
    span.setSdkAttribute(FINISH_REASONS_ATTRIBUTE, reasons);
  }
  if (candidates.length > 0) {
    span.setOutput(candidatesOutput(candidates));
  }
  span.setContentAttribute(GENAI_RESPONSE_ATTRIBUTE, withoutContent(response), responseMetadata(response));
  return promptBlocked(response);
}

// A streamed response.

/** Text and nothing else (a part with a thoughtSignature must stay as it came). */
function isPlainText(part: unknown): part is JsonObject & { text: string } {
  return (
    isRecord(part) &&
    typeof part.text === "string" &&
    Object.keys(part).every((key) => key === "text" || key === "thought")
  );
}

/** Adds parts to a content's: text goes on the text before it, thought on thought. */
function appendParts(parts: JsonValue[], added: readonly JsonValue[]): void {
  for (const part of added) {
    const last = parts[parts.length - 1];
    if (isPlainText(part) && isPlainText(last) && (part.thought === true) === (last.thought === true)) {
      last.text += part.text;
    } else {
      parts.push(isRecord(part) ? ({ ...part } as JsonObject) : part);
    }
  }
}

/** One response merged from a stream's chunks: contents joined, of every other field the last value sent. */
class MergedResponse {
  private fields: JsonObject = {};
  private readonly candidates = new Map<number, JsonObject>();

  add(chunk: JsonObject): void {
    for (const [key, value] of Object.entries(chunk)) {
      if (key !== "candidates" && value !== null) {
        this.fields[key] = value;
      }
    }
    asArray(chunk.candidates).forEach((candidate, position) => {
      if (isRecord(candidate)) {
        this.addCandidate(readNumber(candidate, "index") ?? position, candidate as JsonObject);
      }
    });
  }

  private addCandidate(index: number, added: JsonObject): void {
    const candidate = this.candidates.get(index) ?? {};
    this.candidates.set(index, candidate);
    const { content, ...fields } = added;
    if (isRecord(content)) {
      const { parts, ...rest } = content as JsonObject;
      const merged = (candidate.content ?? {}) as JsonObject;
      Object.assign(merged, rest);
      if (Array.isArray(parts)) {
        const joined = Array.isArray(merged.parts) ? merged.parts : [];
        appendParts(joined, parts);
        merged.parts = joined;
      }
      candidate.content = merged;
    }
    Object.assign(candidate, fields);
  }

  response(): Fields {
    if (this.candidates.size === 0) {
      return this.fields;
    }
    const ordered = [...this.candidates.entries()].sort(([a], [b]) => a - b);
    return { ...this.fields, candidates: ordered.map(([, candidate]) => candidate) };
  }
}

/** The first candidate's content, which is what the client builds the next request from. */
function firstContent(chunk: unknown): Fields | undefined {
  const first = isRecord(chunk) ? asArray(chunk.candidates)[0] : undefined;
  const content = isRecord(first) ? first.content : undefined;
  return isRecord(content) ? content : undefined;
}

/** With automatic function calling, what the client itself puts in the stream between two requests: the tools' results. */
function isToolResult(content: Fields | undefined): boolean {
  return content?.role === "user";
}

/**
 * Hides what a stream split over the texts of several parts, which a mask,
 * given one text at a time, would miss: `contents` is a stream's chunks, or
 * a request whose history holds them, as a chat's does. Each run of texts of
 * one role is masked as one. If that hides more than masking each did, the
 * result is dealt out over the same parts, so that a replay's chunks make
 * the same history. Changes the parts in place.
 */
function maskSplitTexts(contents: readonly unknown[], mask: Mask, path: readonly string[]): void {
  let run: Array<{ text: string }> = [];
  let runKind: string | undefined;
  const endRun = () => {
    const texts = run.map((part) => part.text);
    const masked = mask(texts.join(""), path);
    if (texts.length > 1 && masked !== texts.map((text) => mask(text, path)).join("")) {
      const characters = [...masked];
      let from = 0;
      let end = 0;
      run.forEach((part, index) => {
        end += [...(texts[index] as string)].length;
        const after = run.length - 1 - index;
        // No part is left empty: a chat drops a turn that has an empty one.
        const to = after === 0 ? characters.length : Math.max(from + 1, Math.min(end, characters.length - after));
        part.text = characters.slice(from, to).join("");
        from = to;
      });
    }
    run = [];
  };
  let role: unknown;
  for (const content of contents) {
    if (!isRecord(content)) {
      continue;
    }
    role = content.role ?? role;
    for (const part of asArray(content.parts)) {
      const text = isRecord(part) && typeof part.text === "string" ? part.text : undefined;
      const kind = text === undefined ? undefined : `${String(role)} ${String((part as Fields).thought === true)}`;
      if (text === "") {
        continue;
      }
      if (kind !== runKind) {
        endRun();
        runKind = kind;
      }
      if (text !== undefined) {
        run.push(part as { text: string });
      }
    }
  }
  endRun();
}

function createAccumulator(): StreamAccumulator {
  const chunks: JsonObject[] = [];
  let merged = new MergedResponse();
  let answered = false;

  return {
    add(chunk) {
      if (!isRecord(chunk)) {
        return;
      }
      // Copied now: the caller may change a chunk it was given.
      const copy = toJsonValue(responseFields(chunk));
      if (!isRecord(copy)) {
        return;
      }
      chunks.push(copy as JsonObject);
      if (isToolResult(firstContent(copy))) {
        answered = true;
        return;
      }
      if (answered) {
        // The next request's reply: the span describes the last one, as
        // generateContent returns it.
        merged = new MergedResponse();
        answered = false;
      }
      merged.add(copy as JsonObject);
    },
    finish(span) {
      const failure = recordFields(span, merged.response());
      if (span.mask !== undefined) {
        maskSplitTexts(chunks.map(firstContent), span.mask, ["candidates", "content", "parts", "text"]);
      }
      span.setContentAttribute(GENAI_CHUNKS_ATTRIBUTE, chunks);
      return failure;
    },
  };
}

// The replay.

/**
 * A GenerateContentResponse for a replayed call when @google/genai's own
 * class is not known. Its getters read as the client's do, without the
 * warnings the client logs when a response also has other parts or
 * candidates.
 */
export class ServedGenerateContentResponse {
  declare candidates?: Array<{ content?: { parts?: Fields[] } }>;
  declare usageMetadata?: Fields;

  private get parts(): Fields[] | undefined {
    return this.candidates?.[0]?.content?.parts;
  }

  /** The text of the first candidate, thoughts left out; undefined without any. */
  get text(): string | undefined {
    const texts = (this.parts ?? []).filter((part) => typeof part.text === "string" && part.thought !== true);
    return texts.length === 0 ? undefined : texts.map((part) => part.text).join("");
  }

  /** The first candidate's inline data, joined, as base64. */
  get data(): string | undefined {
    const bytes = (this.parts ?? []).map((part) => {
      const data = isRecord(part.inlineData) ? part.inlineData.data : undefined;
      return typeof data === "string" ? Buffer.from(data, "base64") : Buffer.alloc(0);
    });
    const joined = Buffer.concat(bytes);
    return joined.length === 0 ? undefined : joined.toString("base64");
  }

  get functionCalls(): unknown[] | undefined {
    const calls = (this.parts ?? []).map((part) => part.functionCall).filter(Boolean);
    return calls.length === 0 ? undefined : calls;
  }

  get executableCode(): unknown {
    const code = (this.parts ?? []).map((part) => part.executableCode).find(Boolean);
    return isRecord(code) ? code.code : undefined;
  }

  get codeExecutionResult(): unknown {
    const result = (this.parts ?? []).map((part) => part.codeExecutionResult).find(Boolean);
    return isRecord(result) ? result.output : undefined;
  }

  get initialPromptTokenCount(): unknown {
    const usage = this.usageMetadata;
    return usage?._initialPromptTokenCount ?? usage?.promptTokenCount;
  }
}

/** Keeps the class of a live response, if it is one a replay could use. */
function rememberResponseClass(response: unknown): void {
  const prototype: unknown = isRecord(response) ? Object.getPrototypeOf(response) : undefined;
  const getter = isRecord(prototype) ? Object.getOwnPropertyDescriptor(prototype, "text")?.get : undefined;
  const constructor = isRecord(prototype) ? safeGet(prototype, "constructor") : undefined;
  if (getter !== undefined && typeof constructor === "function" && constructor !== ServedGenerateContentResponse) {
    sharedState().genAIClasses.response = constructor as new () => object;
  }
}

function rememberErrorClass(error: unknown): void {
  const constructor = error instanceof Error ? safeGet(error, "constructor") : undefined;
  if (
    error instanceof Error &&
    error.name === "ApiError" &&
    typeof safeGet(error, "status") === "number" &&
    typeof constructor === "function" &&
    constructor !== Error &&
    !isReplayedError(error)
  ) {
    sharedState().genAIClasses.error = constructor as new (options: { message: string; status: number }) => Error;
  }
}

/** A recorded response as the client returns it. */
function revive(recorded: Fields, options: GenAIWrapperOptions | undefined): object {
  const { initialPromptTokenCount, ...fields } = recorded;
  const ResponseClass =
    options?.responseClass ?? sharedState().genAIClasses.response ?? ServedGenerateContentResponse;
  const response = Object.assign(new ResponseClass(), fields);
  const usage = fields.usageMetadata;
  if (initialPromptTokenCount !== undefined && isRecord(usage)) {
    Object.defineProperty(usage, "_initialPromptTokenCount", {
      value: initialPromptTokenCount,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return response;
}

function isCut(value: unknown): boolean {
  return isRecord(value) && value[TRUNCATED_KEY] === true;
}

/**
 * The response of a recorded call, whole. Without its attribute (a span of
 * another tool), as much of it as the span has; undefined when its output is
 * not a candidate's content either.
 */
function wholeResponse(call: RecordedLlmCall): Fields | undefined {
  const stored = call.attributes[GENAI_RESPONSE_ATTRIBUTE];
  if (isRecord(stored) && !isCut(stored)) {
    const response = structuredClone(stored) as Fields;
    if (Array.isArray(response.candidates)) {
      const contents = response.candidates.length === 1 ? [call.output] : asArray(call.output);
      response.candidates = response.candidates.map((candidate: unknown, index) => {
        const content = contents[index];
        return isRecord(candidate) && isRecord(content) ? { content, ...candidate } : candidate;
      });
    }
    return response;
  }

  const contents = Array.isArray(call.output) ? call.output : [call.output];
  if (contents.length === 0 || !contents.every((content) => isRecord(content) && Array.isArray(content.parts))) {
    return undefined;
  }
  const reasons = recordedFinishReasons(call);
  const input = call.usage.inputTokens ?? 0;
  const output = call.usage.outputTokens ?? 0;
  const cached = recordedNumber(call, CACHE_READ_TOKENS_ATTRIBUTE);
  return {
    sdkHttpResponse: { headers: {} },
    candidates: contents.map((content, index) => ({ content, finishReason: reasons[index] ?? "STOP", index })),
    ...(call.model === null ? {} : { modelVersion: call.model }),
    responseId: recordedId(call, "replay-"),
    usageMetadata: {
      promptTokenCount: input,
      candidatesTokenCount: output,
      totalTokenCount: input + output,
      ...(cached === undefined ? {} : { cachedContentTokenCount: cached }),
    },
  };
}

/** The chunks a stream recorded; undefined for a call that was not streamed. */
function recordedChunks(attributes: JsonObject): Fields[] | undefined {
  const chunks = attributes[GENAI_CHUNKS_ATTRIBUTE];
  return Array.isArray(chunks) ? (structuredClone(chunks).filter(isRecord) as Fields[]) : undefined;
}

/**
 * The stream a replayed generateContentStream returns: an async generator,
 * as the client's is. It throws `failure` after the chunks when the
 * recorded stream broke off, and the abort signal's reason once that is
 * aborted. The tools' turns go to the request when the client adds them:
 * once their results' chunk has been read, and not if the caller stops there.
 */
async function* servedStream(
  chunks: readonly unknown[],
  params: Fields | undefined,
  failure?: { error: unknown },
): AsyncGenerator<unknown, void, undefined> {
  const config = params === undefined ? undefined : safeGet(params, "config");
  const signal = isRecord(config) ? safeGet(config, "abortSignal") : undefined;
  let turns: unknown[] = [];
  for (const chunk of chunks) {
    if (typeof AbortSignal !== "undefined" && signal instanceof AbortSignal && signal.aborted) {
      throw signal.reason;
    }
    yield chunk;
    const content = firstContent(chunk);
    if (content !== undefined) {
      turns.push(content);
    }
    if (isToolResult(content)) {
      addToolTurns(params, turns);
      turns = [];
    }
  }
  if (failure !== undefined) {
    throw failure.error;
  }
}

/** The recorded error as @google/genai's ApiError, when it was one and the class is known. */
function servedApiError(
  error: unknown,
  recorded: CassetteSpan["error"],
  options: GenAIWrapperOptions | undefined,
): unknown {
  const ErrorClass = options?.errorClass ?? sharedState().genAIClasses.error;
  if (
    ErrorClass === undefined ||
    !isReplayedError(error) ||
    recorded?.type !== "ApiError" ||
    recorded.status === undefined
  ) {
    return error;
  }
  try {
    const built = new ErrorClass({ message: error.message, status: recorded.status });
    built.stack = error.stack;
    markReplayed(built, recorded, false);
    return built;
  } catch {
    return error;
  }
}

function recordedCall(span: CassetteSpan): RecordedLlmCall {
  return {
    spanId: span.spanId,
    output: structuredClone(span.output),
    model: span.model,
    startTime: span.startTime,
    attributes: span.attributes,
    usage: { inputTokens: span.usage.inputTokens, outputTokens: span.usage.outputTokens },
  };
}

function createAdapter(provider: string, options: GenAIWrapperOptions | undefined): LlmAdapter {
  const replayResponse = (call: RecordedLlmCall): unknown => {
    const response = wholeResponse(call);
    return response === undefined ? call.output : revive(response, options);
  };
  const replayEvents = (call: RecordedLlmCall): unknown[] => {
    const chunks = recordedChunks(call.attributes);
    // A call recorded with generateContent has no chunks: the response is one.
    return chunks === undefined ? [replayResponse(call)] : chunks.map((chunk) => revive(chunk, options));
  };

  /**
   * A recorded call whose span has an error but that did return: the API
   * blocked the prompt and said so in the response. The span ends with the
   * recorded error, and the caller gets the response, as it did live.
   */
  const servedBlockedPrompt = (span: RecordingSpan, recorded: CassetteSpan): RecordedLlmCall | undefined => {
    const call = recordedCall(recorded);
    const response = wholeResponse(call);
    const failure = response === undefined ? undefined : promptBlocked(response);
    if (!(failure instanceof Error) || recorded.error?.message !== failure.message) {
      return undefined;
    }
    span.setModel(recorded.model ?? undefined, recorded.provider ?? provider);
    span.end({ ok: false, error: replayedError(recorded.error) });
    return call;
  };

  const settle = (
    span: RecordingSpan,
    replay: SpanReplay,
    params: Fields | undefined,
    streamed: boolean,
  ): Promise<unknown> => {
    moveSchema(params);
    const answer = (call: RecordedLlmCall): Promise<unknown> =>
      Promise.resolve(streamed ? servedStream(replayEvents(call), params) : replayResponse(call));

    const source = replay.action === "serve" ? replay.source?.span : undefined;
    // Kept on the served span too, as its output is, so that the replay's
    // own trace can be replayed.
    for (const key of [GENAI_RESPONSE_ATTRIBUTE, GENAI_CHUNKS_ATTRIBUTE]) {
      const kept = source?.attributes[key];
      if (kept !== undefined) {
        span.setContentAttribute(key, kept);
      }
    }
    const blocked = source?.status === "error" ? servedBlockedPrompt(span, source) : undefined;
    if (blocked !== undefined) {
      return answer(blocked);
    }
    const served = serveLlmCall(span, replay, provider, (error, recorded) => servedApiError(error, recorded, options));
    if (served.ok) {
      return answer(served.call);
    }
    // A stream that broke off had returned, and sent its chunks, before it failed.
    if (streamed && source !== undefined && recordedChunks(source.attributes) !== undefined) {
      return Promise.resolve(servedStream(replayEvents(recordedCall(source)), params, { error: served.error }));
    }
    return Promise.reject(served.error);
  };

  return {
    provider,

    describeCall(params, mask) {
      const model = plainModel(readString(params, "model"));
      const input = ownFields(params);
      if (mask !== undefined && Array.isArray(input.contents)) {
        const contents = toJsonValue(input.contents) as JsonValue[];
        maskSplitTexts(contents, mask, ["contents", "parts", "text"]);
        input.contents = contents;
      }
      if (isRecord(input.config)) {
        input.config = recordedConfig(input.config);
      }
      return { name: model === undefined || model === "" ? OPERATION : `${OPERATION} ${model}`, model, input };
    },

    onStart(span, params) {
      span.setSdkAttribute(OPERATION_NAME_ATTRIBUTE, OPERATION);
      if (params !== undefined && usesAutomaticFunctionCalling(safeGet(params, "config"))) {
        span.setSdkAttribute(AFC_ATTRIBUTE, true);
        // A served call has no usage for this to describe.
        if (span.replay === undefined || span.replay.action === "run") {
          span.setSdkAttribute(USAGE_SCOPE_ATTRIBUTE, "last_round_trip");
        }
      }
    },

    onError: rememberErrorClass,

    recordResponse(span, response) {
      if (!isRecord(response)) {
        if (response !== undefined) {
          span.setOutput(response);
        }
        return undefined;
      }
      rememberResponseClass(response);
      return recordFields(span, responseFields(response));
    },

    createStreamAccumulator() {
      const accumulator = createAccumulator();
      return {
        add(chunk) {
          rememberResponseClass(chunk);
          accumulator.add(chunk);
        },
        finish: (span, ok) => accumulator.finish(span, ok),
      };
    },

    replayResponse,
    replayEvents,
    settle,
  };
}

/**
 * Traces client.models.generateContent and generateContentStream of a
 * GoogleGenAI client, and so its chats, which call them: each call becomes
 * an "llm" span named "generate_content <model>", with the request as
 * input, the candidate's content as output, and token usage, thinking and
 * tool-use tokens included. A streamed call is traced as it is consumed.
 * Patches the client in place and returns it; wrapping the same client
 * twice has no further effect.
 */
export function wrapGenAI<T extends GenAIClientLike>(client: T, options?: GenAIWrapperOptions): T {
  const adapter = createAdapter(safeGet(client, "vertexai") === true ? VERTEX_AI : GEMINI_API, options);
  const models = resourceAt(client, ["models"]);
  patchMethod(models, "generateContent", adapter, options, { streamed: false });
  patchMethod(models, "generateContentStream", adapter, options, { streamed: true });
  return client;
}
