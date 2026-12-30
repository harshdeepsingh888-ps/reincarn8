/** Exit codes: 0 done, 1 the command failed, 2 it was called wrongly. */
export const OK = 0;
export const FAILED = 1;
export const USAGE = 2;

/** Why a command stops: its message is printed, and its code is the process's. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

export const wrongKey = (message: string | undefined) =>
  new CliError(`The server refused the API key (401). Check REINCARN8_API_KEY.${message ? ` ${message}` : ""}`, FAILED);

/** `error` is fetch's, which has the reason in its cause. */
export function unreachable(baseUrl: string, error: unknown): CliError {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return new CliError(`Could not reach the Reincarn8 server at ${baseUrl}${cause}. Is it running? (REINCARN8_BASE_URL)`, FAILED);
}

/** What follows an error status: the server's message, or that it may be starting, which its host answers 502, 503 or 504 for. */
export function afterStatus(status: number, message: string | undefined): string {
  if (message) {
    return `: ${message}`;
  }
  return status === 502 || status === 503 || status === 504 ? ": it may still be starting, so try again in a minute." : "";
}

/** The message of the API's error shape. */
export const serverMessage = (body: unknown) => inError(body, "message");
/** Its code. */
export const serverCode = (body: unknown) => inError(body, "code");

function inError(body: unknown, field: "message" | "code"): string | undefined {
  const error = typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
  const value = typeof error === "object" && error !== null && field in error ? (error as Record<string, unknown>)[field] : undefined;
  return typeof value === "string" ? value : undefined;
}
