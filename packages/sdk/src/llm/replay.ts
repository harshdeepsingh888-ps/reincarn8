import { safeGet } from "../serialize";
import type { JsonObject } from "../types";

/**
 * A recorded LLM call, to rebuild the provider's response from. `output`
 * is a copy of the recorded output: the rebuilt response may hold it.
 */
export interface RecordedLlmCall {
  spanId: string;
  output: unknown;
  model: string | null;
  startTime: string;
  attributes: JsonObject;
  usage: { inputTokens: number | null; outputTokens: number | null };
}

const RESPONSE_ID_ATTRIBUTE = "gen_ai.response.id";
const FINISH_REASONS_ATTRIBUTE = "gen_ai.response.finish_reasons";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The response id the call recorded, or one made from its span id. */
export function recordedId(call: RecordedLlmCall, prefix: string): string {
  const id = call.attributes[RESPONSE_ID_ATTRIBUTE];
  return typeof id === "string" ? id : `${prefix}${call.spanId}`;
}

export function recordedFinishReasons(call: RecordedLlmCall): string[] {
  const reasons = call.attributes[FINISH_REASONS_ATTRIBUTE];
  return Array.isArray(reasons) ? reasons.filter((reason): reason is string => typeof reason === "string") : [];
}

/** The model the response named, else the request's. */
export function recordedModel(call: RecordedLlmCall, params: Record<string, unknown> | undefined): string {
  const requested = params === undefined ? undefined : safeGet(params, "model");
  return call.model ?? (typeof requested === "string" ? requested : "unknown");
}

/** When the call started, in Unix seconds, as `created` fields are. */
export function createdSeconds(call: RecordedLlmCall): number {
  const ms = Date.parse(call.startTime);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export function recordedNumber(call: RecordedLlmCall, key: string): number | undefined {
  const value = call.attributes[key];
  return typeof value === "number" ? value : undefined;
}

export function recordedString(call: RecordedLlmCall, key: string): string | undefined {
  const value = call.attributes[key];
  return typeof value === "string" ? value : undefined;
}

const NO_STREAM_BODY =
  "reincarn8: this stream was served from a replay recording and has no HTTP body; read the stream with for await";

/** What a served call's stand-in HTTP response carries: the API's JSON body, or a stream's (unreadable) body. */
export type ServedHttp = { kind: "json"; body: unknown } | { kind: "stream" };

/**
 * The stand-in for a served call's HTTP response: status 200, with the
 * recorded reply as the API's JSON body, which json() and text() read. A
 * stream's body cannot be read (the events are served as objects, not as
 * the API's event-stream text): reading it rejects. No other headers, no
 * request id, and no url (undefined, not a constructed Response's ""):
 * there was no HTTP exchange. A new one each time, since a body is read
 * once. Null where the runtime has no Response.
 */
function servedResponse(http: ServedHttp): Response | null {
  if (typeof Response === "undefined" || typeof ReadableStream === "undefined") {
    return null;
  }
  let response: Response;
  if (http.kind === "stream") {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error(NO_STREAM_BODY));
      },
    });
    response = new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  } else {
    response = new Response(JSON.stringify(http.body), { status: 200, headers: { "content-type": "application/json" } });
  }
  Object.defineProperty(response, "url", { value: undefined, configurable: true });
  return response;
}

/** The request a served call was made with: its parameters, and the client's request options. */
export interface ServedRequest {
  params: unknown;
  options: unknown;
}

/**
 * What a served call returns in place of the client's APIPromise: a
 * promise of the rebuilt response, with withResponse() (the client's own
 * stream helpers call it) and asResponse(). Their `response` is a stand-in
 * (see servedResponse) whose body is the recorded reply; `request_id` is
 * null. asResponse() of a served stream rejects: read it with for await. A
 * served error rejects all of them. A rejection is handled here, so a caller
 * that only reads withResponse() leaves no unhandled rejection behind.
 *
 * It also has the two internal methods the clients' own helpers build on:
 * _thenUnwrap(), which openai's parse() helpers derive their promise with,
 * and _responseProps(), which Anthropic's message threads, and so its tool
 * runner, wait for before they await the reply.
 */
export function servedApiPromise(settled: Promise<unknown>, request: ServedRequest, http?: ServedHttp): Promise<unknown> {
  settled.catch(() => {});
  const props = () => ({
    response: http === undefined ? null : servedResponse(http),
    options: { ...(isRecord(request.options) ? request.options : {}), body: request.params },
    controller: new AbortController(),
  });
  Object.defineProperties(settled, {
    _thenUnwrap: {
      value: (transform: (value: unknown, props: unknown) => unknown) =>
        servedApiPromise(settled.then((value) => transform(value, props())), request, http),
      configurable: true,
      writable: true,
    },
    _responseProps: {
      value: () => settled.then(props),
      configurable: true,
      writable: true,
    },
    withResponse: {
      value: () =>
        settled.then((data) => ({ data, response: http === undefined ? null : servedResponse(http), request_id: null })),
      configurable: true,
      writable: true,
    },
    asResponse: {
      value: () =>
        settled.then(() => {
          if (http === undefined || http.kind === "stream") {
            throw new Error(NO_STREAM_BODY);
          }
          return servedResponse(http);
        }),
      configurable: true,
      writable: true,
    },
  });
  return settled;
}

function unavailable(method: string): Error {
  return new Error(`reincarn8: a stream served from a replay recording has no ${method}; read it with for await`);
}

/**
 * A stream of recorded events in place of the client's Stream: read once
 * with for await. It has the `controller` the client's stream helpers
 * abort it with, and stops early when the request's signal aborts.
 * tee() and toReadableStream() throw.
 */
export function replayStream(events: readonly unknown[], transport: unknown): object {
  const controller = new AbortController();
  const signal = isRecord(transport) ? safeGet(transport, "signal") : undefined;
  if (typeof AbortSignal !== "undefined" && signal instanceof AbortSignal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
  }
  let iterated = false;
  async function* read(): AsyncGenerator<unknown, void, undefined> {
    for (const event of events) {
      if (controller.signal.aborted) {
        return;
      }
      yield event;
    }
  }
  return {
    controller,
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      if (iterated) {
        throw new Error("Cannot iterate over a consumed stream");
      }
      iterated = true;
      return read();
    },
    tee(): never {
      throw unavailable("tee()");
    },
    toReadableStream(): never {
      throw unavailable("toReadableStream()");
    },
  };
}
