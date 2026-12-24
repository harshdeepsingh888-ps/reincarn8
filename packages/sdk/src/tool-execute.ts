import { resolveTracer, type LlmWrapperOptions } from "./llm/common";
import type { RecordingSpan, SpanContext, StartSpanRequest, Tracer } from "./tracer";

export type TraceToolExecuteOptions = LlmWrapperOptions;

/**
 * Where a tool call's span starts: a context to run it in, or undefined
 * for the active one. The AI SDK's traceTools looks up the model call that
 * asked for the tool, since a streamed call's tools may run where that
 * context is lost.
 */
export type ToolCallParent = (tracer: Tracer, args: readonly unknown[]) => SpanContext | undefined;

/** What a framework does with its tools beyond calling execute and awaiting the result. */
export interface ToolExecuteHooks {
  parentOf?: ToolCallParent;
  /** Sees what execute returned: true when it will end the span itself (StartSpanRequest.endsLater). */
  endsLater?: (tracer: Tracer, span: RecordingSpan, result: unknown) => boolean;
}

/**
 * execute, recorded as a "tool" span named `name` whose input is execute's
 * first argument. Shared by traceToolExecute and the AI SDK's traceTools.
 */
export function tracedToolExecute<F extends Function>(
  name: string,
  execute: F,
  options: TraceToolExecuteOptions | undefined,
  { parentOf, endsLater }: ToolExecuteHooks = {},
): F {
  const traced = function (this: unknown, ...args: unknown[]): unknown {
    const tracer = resolveTracer(options);
    if (tracer === undefined || !tracer.active) {
      return Reflect.apply(execute, this, args);
    }
    const request: StartSpanRequest = {
      name,
      kind: "tool",
      input: { value: args[0] },
      newTrace: false,
      returnsPromise: true,
      canServe: true,
      ...(endsLater === undefined ? {} : { endsLater: (span, result) => endsLater(tracer, span, result) }),
    };
    const run = () => tracer.run(request, () => Reflect.apply(execute, this, args));
    const parent = parentOf?.(tracer, args);
    return parent === undefined ? run() : tracer.storage.run(parent, run);
  };
  return traced as unknown as F;
}

/**
 * A tool's execute function, recorded as a "tool" span: named `name`, with
 * execute's first argument (the tool's parsed input) as the span's input.
 * Later arguments, such as a run context or call details, are passed through
 * but never recorded, so a replay matches the call by its input alone. In a
 * replay, a call before the replay point is served from the recording (a
 * served call returns a promise of the recorded result); after it, it runs
 * only if the tool is in liveTools. `this` and every argument reach execute
 * unchanged, and so does what it returns or throws.
 *
 * Fits any framework that calls execute(input, ...context): the OpenAI
 * Agents SDK's tool({ execute }), and the like (Mastra, LangChain JS tools).
 * The name is required, so a framework that names a tool after its execute
 * function gets the same name either way:
 *
 * ```ts
 * tool({ name: "get_weather", parameters, execute: traceToolExecute("get_weather", async ({ city }) => lookup(city)) });
 * ```
 */
export function traceToolExecute<A extends unknown[], R>(
  name: string,
  execute: (...args: A) => R,
  options?: TraceToolExecuteOptions,
): (...args: A) => R {
  if (typeof name !== "string" || name === "") {
    throw new TypeError("traceToolExecute: name must be a non-empty string");
  }
  if (typeof execute !== "function") {
    throw new TypeError("traceToolExecute: execute must be a function");
  }
  return tracedToolExecute(name, execute, options);
}
