import { describeError, safeGet } from "../serialize";
import { isReplayedError, markReplayed } from "../replay/session";
import type { CassetteSpan } from "../replay/types";

/**
 * A served llm call that failed in the recording rejects with the provider
 * SDK's own error class, built from the wrapped client's classes
 * (client.constructor.RateLimitError, .APIError): frameworks and user code
 * branch on `instanceof RateLimitError`, and a plain Error could take a
 * replay down another path than the live run took.
 *
 * The class is the recorded type's, when the client has a class of that
 * name that is its APIError or extends it; else, with a recorded status,
 * the one the client's own APIError.generate picks for it. The recorded
 * message replaces the one the class builds (which would prefix the status
 * a second time), and the stack is the recorded one. The recording has no
 * body or headers: the error is given none. Without a client, a class or a
 * status, or if building fails, the recorded error is returned as it was.
 *
 * Read against openai 7.74 and @anthropic-ai/sdk 1.20.
 */
export function servedProviderError(
  client: unknown,
  error: unknown,
  recorded: CassetteSpan["error"],
): unknown {
  if (!isReplayedError(error) || !(error instanceof Error) || recorded === undefined) {
    return error;
  }
  try {
    const built = buildError(client, recorded);
    if (built === undefined) {
      return error;
    }
    built.message = error.message;
    built.stack = error.stack;
    // A class found by status for a type the client has no class of: keep
    // the recorded type, so the replay records the error as it was.
    const type = recorded.type;
    if (type !== undefined && describeError(built).type !== type) {
      Object.defineProperty(built, "name", { value: type, writable: true, configurable: true });
    }
    markReplayed(built, recorded, false);
    return built;
  } catch {
    return error;
  }
}

function errorClasses(client: unknown): Record<string, unknown> | undefined {
  if ((typeof client !== "object" && typeof client !== "function") || client === null) {
    return undefined;
  }
  const constructor = safeGet(client, "constructor");
  return typeof constructor === "function" ? (constructor as unknown as Record<string, unknown>) : undefined;
}

function extendsClass(value: unknown, base: unknown): value is new (...args: unknown[]) => Error {
  if (typeof value !== "function" || typeof base !== "function") {
    return false;
  }
  const prototype: unknown = safeGet(value, "prototype");
  return value === base || (typeof prototype === "object" && prototype !== null && prototype instanceof base);
}

function buildError(client: unknown, recorded: NonNullable<CassetteSpan["error"]>): Error | undefined {
  const classes = errorClasses(client);
  if (classes === undefined) {
    return undefined;
  }
  const apiError = safeGet(classes, "APIError");
  if (typeof apiError !== "function") {
    return undefined;
  }
  const type = recorded.type;
  const named = type !== undefined && type !== "" ? safeGet(classes, type) : undefined;
  if (extendsClass(named, apiError)) {
    // Errors no response was received for take ({ message }).
    const noResponse = ["APIConnectionError", "APIUserAbortError"].some((name) =>
      extendsClass(named, safeGet(classes, name)),
    );
    if (noResponse) {
      return asError(Reflect.construct(named, [{ message: recorded.message }]));
    }
    if (recorded.status !== undefined) {
      return asError(Reflect.construct(named, [recorded.status, undefined, recorded.message, new Headers()]));
    }
    return undefined;
  }
  const generate = safeGet(apiError, "generate");
  if (recorded.status !== undefined && typeof generate === "function") {
    return asError(Reflect.apply(generate, apiError, [recorded.status, undefined, recorded.message, new Headers()]));
  }
  return undefined;
}

function asError(value: unknown): Error | undefined {
  return value instanceof Error ? value : undefined;
}
