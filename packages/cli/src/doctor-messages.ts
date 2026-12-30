/**
 * The lines `reincarn8 doctor` prints, word for word the same as
 * `python -m reincarn8 doctor`'s (python/src/reincarn8/_doctor_messages.py).
 * fixtures/contract/doctor.json holds a case for each builder, and
 * test/doctor.test.ts runs every one of them here.
 *
 * None of them takes an API key: no line can carry one. The caller makes
 * each line ASCII once a URL, a reason or a server's message is in it.
 */

export const OK = "ok";
export const WARN = "warn";
export const FAIL = "FAIL";
export type Status = typeof OK | typeof WARN | typeof FAIL;

// The checks, in the order doctor runs them.
export const SERVER_URL = "server URL";
export const REACHABLE = "reachable";
export const API_KEY = "API key";
export const KEY_ACCEPTED = "key accepted";
export const TRANSPORT = "transport";
export const RECORD_MODE = "record mode";
export const VERSIONS = "versions";
export const CHECKS = [SERVER_URL, REACHABLE, API_KEY, KEY_ACCEPTED, TRANSPORT, RECORD_MODE, VERSIONS] as const;

/** The authenticated request that checks the key: the cheapest GET the server has. */
export const KEY_CHECK_PATH = "/v1/pricing";

/** How long doctor waits for each answer, in seconds. */
export const TIMEOUT_SECONDS = 3;

export type UrlSource = "env-url" | "dotenv-url" | "env-port" | "dotenv-port" | "default";
export type NoAnswerKind = "refused" | "timeout" | "not_found" | "other";

/**
 * The SDKs' hint for a key that is only in ./.env (the TypeScript SDK's
 * dotenvKeyHint, Python's dotenv_key_hint). The CLI does not depend on the
 * SDK, so the text is copied; a test holds it to replay-messages.json.
 */
export function dotenvKeyHint(): string {
  return "REINCARN8_API_KEY is in ./.env, but the SDK reads only the environment: load the file first (node --env-file=.env, or python-dotenv's load_dotenv()), or pass apiKey/api_key.";
}

/** A value as the user typed it, in JSON's double quotes, so every language quotes it the same way. */
export function quoted(value: string): string {
  return JSON.stringify(value);
}

export function doctorUsageError(arg: string): string {
  return `doctor takes no arguments but --allow-insecure, not ${quoted(arg)}`;
}

/** One check's line: the status padded to 4, two spaces, the check, a colon, the detail. */
export function doctorLine(status: string, check: string, detail: string): string {
  return `${status.padEnd(4)}  ${check}: ${detail}`;
}

/** A line under a check's line, indented to its check. */
export function doctorMore(text: string): string {
  return `      ${text}`;
}

const URL_SOURCES: Record<UrlSource, string> = {
  "env-url": "REINCARN8_BASE_URL in the environment",
  "dotenv-url": "REINCARN8_BASE_URL in ./.env",
  "env-port": "PORT in the environment",
  "dotenv-port": "PORT in ./.env",
  default: "the default",
};

/** Where the server URL came from. */
export function urlSource(source: UrlSource): string {
  return URL_SOURCES[source];
}

export function serverUrlDetail(url: string, source: UrlSource): string {
  return `${url} (from ${urlSource(source)})`;
}

/** The URL (shown without its user:password@), its source, and why it fails. */
export function serverUrlCredentialsDetail(url: string, source: UrlSource): string {
  return `${serverUrlDetail(url, source)}. REINCARN8_BASE_URL has a user:password@ in it, which the CLI and the SDKs can't use: remove it`;
}

/** Why a request got no answer, the same in every language. `detail`: the host (not_found), or the error's own text (other). */
export function noAnswerReason(kind: NoAnswerKind, detail = ""): string {
  if (kind === "refused") {
    return "connection refused";
  }
  if (kind === "timeout") {
    return `no answer within ${TIMEOUT_SECONDS} s`;
  }
  if (kind === "not_found") {
    return `host not found: ${detail}`;
  }
  return detail;
}

export function reachableDetail(url: string, version: string | null): string {
  return `${url}/health answered${version === null ? "" : `, server version ${version}`}`;
}

export function unreachableDetail(url: string, reason: string): string {
  return `${url}/health: ${reason}`;
}

export function healthStatusDetail(url: string, status: number): string {
  // A host in front of the server answers these while it starts it.
  if (status === 502 || status === 503 || status === 504) {
    return `${url}/health answered ${status}: the server may still be starting. Try again in a minute`;
  }
  return `${url}/health answered ${status}: is it a Reincarn8 server?`;
}

/** What to run when the server doesn't answer: the README quickstart's commands, in the clone's root. */
export function startCommands(): string[] {
  return [
    "Start it from the root of a clone of the repository, as the README's quickstart does:",
    "  docker compose up -d --wait",
    "  npm start",
    "(the quickstart's steps 1 to 4: the first time, create .env and run npm install, npm run build and",
    "npm run db:migrate before npm start)",
  ];
}

export function keyInEnvironmentDetail(): string {
  return "REINCARN8_API_KEY is set in the environment";
}

export function keyOnlyInDotenvDetail(): string {
  return `REINCARN8_API_KEY is set only in ./.env, which this command reads. ${dotenvKeyHint()}`;
}

export function keyMissingDetail(): string {
  return "REINCARN8_API_KEY is not set. Create a key with npm run keys:create (a new server prints its first key once, the first time it starts) and set it in the environment";
}

export function keyEmptyDetail(hidesDotenv: boolean): string {
  return `REINCARN8_API_KEY is set but empty in the environment${hidesDotenv ? ", which hides the one in ./.env" : ""}`;
}

export function keyAcceptedDetail(): string {
  return `the server accepted the key (GET ${KEY_CHECK_PATH} answered 200)`;
}

export function keyRefusedDetail(status: number, message: string | null): string {
  return `the server refused the key (${status})${message ? `: ${message}` : ""}`;
}

export function keyCheckStatusDetail(status: number, message: string | null): string {
  return `GET ${KEY_CHECK_PATH} answered ${status}${message ? `: ${message}` : ""}`;
}

export function keyCheckUnreachableDetail(reason: string): string {
  return `GET ${KEY_CHECK_PATH}: ${reason}`;
}

export function keySkippedUnreachableDetail(): string {
  return "skipped: the server didn't answer";
}

export function keySkippedMissingDetail(): string {
  return "skipped: there is no key to check";
}

/** reachable and key accepted, when the server URL has a user:password@ in it: nothing is sent. */
export function skippedBadUrlDetail(): string {
  return "skipped: the server URL can't be used (see server URL)";
}

export function keyWithheldDetail(): string {
  return "not checked: the key was not sent, because it would travel unencrypted (see transport). Pass --allow-insecure to send it anyway";
}

export function transportHttpsDetail(): string {
  return "https";
}

export function transportLoopbackDetail(): string {
  return "http to this machine (loopback)";
}

export function transportInsecureDetail(host: string): string {
  return `plain http to ${host}, which isn't this machine: an API key sent there travels unencrypted`;
}

export function recordUnsetDetail(): string {
  return "REINCARN8_RECORD is not set: cassette tests replay";
}

export function recordNoneDetail(): string {
  return "REINCARN8_RECORD is none: cassette tests replay";
}

export function recordRecordsDetail(mode: string): string {
  return `tests will record cassettes: ${mode} (REINCARN8_RECORD)`;
}

/** The SDKs' wording for an invalid REINCARN8_RECORD, with the value as typed (trimmed) in JSON quotes. */
export function recordInvalidDetail(value: string): string {
  return `REINCARN8_RECORD must be one of none, missing, all, not ${quoted(value)}`;
}

export function versionsDetail(pkg: string, version: string, runtime: string, runtimeVersion: string): string {
  return `${pkg} ${version}, ${runtime} ${runtimeVersion}`;
}

export function doctorSummary(fails: number, warns: number): string {
  if (fails) {
    return `${fails} check${fails === 1 ? "" : "s"} failed.`;
  }
  if (warns) {
    return `No check failed; ${warns} warning${warns === 1 ? "" : "s"}.`;
  }
  return "Every check passed.";
}
