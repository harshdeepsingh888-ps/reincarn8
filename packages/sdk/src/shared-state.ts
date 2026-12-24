import type { SpanContext, Tracer } from "./tracer";
import type { Reincarn8 } from "./types";
import { SDK_VERSION } from "./version";

/**
 * The SDK's module-level state, kept in one object on globalThis so that
 * its two builds share it. A CommonJS project can load both in one
 * process: a .mts script imports the ESM build (dist/*.mjs) while the .ts
 * files it imports require the CommonJS one (dist/*.js). With state of its
 * own, each build would not see the Reincarn8 the other created, and a
 * client wrapped by one would be neither recorded nor replayed by the other.
 *
 * Only state that the builds must share lives here: which Tracer is behind
 * a Reincarn8, the latest one created (the wrappers' default), and the
 * context each AI SDK tool call was asked for in (the middleware of one
 * build may stream it while traceTools of the other runs the tool). Each
 * Tracer keeps its own scopes (AsyncLocalStorage), so whichever build's
 * code runs uses the same ones.
 */
export interface SharedState {
  /** The SDK version of the build that made this object. */
  readonly version: string;
  readonly tracers: WeakMap<Reincarn8, Tracer>;
  defaultTracer: Tracer | undefined;
  /**
   * The context each AI SDK tool call was asked for in, by toolCallId.
   * Bounded by its user, ai-sdk.ts.
   */
  readonly toolCallContexts: Map<string, { tracer: Tracer; context: SpanContext }>;
  readonly genAIClasses: GenAIClasses;
  /** Versions already warned about, so each mismatch is reported once. */
  readonly warned: Set<string>;
}

/**
 * @google/genai's own classes, seen on a live response or error that went
 * through wrapGenAI: nothing on a client leads to them, and a replay later
 * in the process returns instances of them, so instanceof holds.
 */
export interface GenAIClasses {
  response?: new () => object;
  error?: new (options: { message: string; status: number }) => Error;
}

const KEY = Symbol.for("reincarn8.sdk.state");

type Holder = { [KEY]?: SharedState };

/**
 * The state this process's SDK builds share. When it was made by a build
 * of another version, warns once: the two copies may not agree on it.
 */
export function sharedState(warn: (message: string) => void = (message) => console.warn(message)): SharedState {
  const holder = globalThis as Holder;
  let state = holder[KEY];
  if (state === undefined) {
    state = {
      version: SDK_VERSION,
      tracers: new WeakMap(),
      defaultTracer: undefined,
      toolCallContexts: new Map(),
      genAIClasses: {},
      warned: new Set(),
    };
    Object.defineProperty(holder, KEY, { value: state, enumerable: false, configurable: true, writable: false });
    return state;
  }
  // Made by a build from before the field was added.
  if (!(state.toolCallContexts instanceof Map)) {
    Object.defineProperty(state, "toolCallContexts", { value: new Map(), enumerable: true, configurable: true });
  }
  if (state.genAIClasses === undefined) {
    Object.defineProperty(state, "genAIClasses", { value: {}, enumerable: true, configurable: true });
  }
  if (state.version !== SDK_VERSION && !state.warned.has(SDK_VERSION)) {
    state.warned.add(SDK_VERSION);
    warn(
      `[reincarn8] Two versions of @reincarn8/sdk are loaded in this process (${state.version} and ${SDK_VERSION}). ` +
        "They share one recorder, but may not agree on it: install a single version.",
    );
  }
  return state;
}
