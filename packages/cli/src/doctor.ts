/**
 * `reincarn8 doctor`: what's wrong with this setup, one line per check, the
 * twin of `python -m reincarn8 doctor` (python/src/reincarn8/_doctor.py).
 * The text is doctor-messages.ts's (the shared contract); this module runs
 * the checks.
 *
 * The API key is read to check it, and sent only to GET /v1/pricing, never
 * over plain http to another machine unless --allow-insecure is given, and
 * never after a redirect (redirect: "manual": a 3xx is the answer). No line
 * holds any part of it.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import * as m from "./doctor-messages";
import { parseDotEnv, strip } from "./env";

/** An answer: the status (a 3xx included) and the body. No answer throws. */
export interface Answer {
  status: number;
  text: string;
}

export type Fetch = (url: string, headers: Record<string, string>) => Promise<Answer>;

export interface DoctorSetup {
  /** The environment, as the shell gave it (not merged with ./.env). */
  env: NodeJS.ProcessEnv;
  /** ./.env's values. */
  dotenv: Record<string, string>;
  fetch: Fetch;
  /** This CLI's version. */
  version: string;
  /** Default: this process's. */
  nodeVersion?: string;
}

export interface DoctorResult {
  lines: string[];
  /** 0 when nothing failed (warnings allowed), 1 when a check failed. */
  exitCode: 0 | 1;
}

/** An argument doctor doesn't take: the CLI exits 2 with this message. */
export class DoctorUsageError extends Error {}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const PORT = /^\d{1,5}$/;
const DEFAULT_PORT = 4000;

/** GET url without following redirects, waiting `timeoutMs`: the status and body. No answer throws. */
export function nodeFetch(timeoutMs = m.TIMEOUT_SECONDS * 1000): Fetch {
  return async (url, headers) => {
    const response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    let text = "";
    try {
      text = await response.text();
    } catch {
      // The status is the answer; a body cut short changes nothing.
    }
    return { status: response.status, text };
  };
}

/** ./.env's values; none when it is missing or unreadable. */
export function readDotEnv(cwd: string): Record<string, string> {
  try {
    return parseDotEnv(readFileSync(path.join(cwd, ".env"), "utf8"));
  } catch {
    return {};
  }
}

/** The text as a Windows console prints it everywhere: anything outside ASCII becomes ?, one per character. */
export function ascii(text: string): string {
  return text.replace(/[^\x00-\x7F]/gu, "?");
}

/** A URL's parts, as Python's urllib.parse.urlsplit reads them, so both CLIs show and judge a URL alike. */
export interface UrlParts {
  scheme: string;
  netloc: string;
  /** Path, query and fragment, as urlunsplit puts them back. */
  rest: string;
  username: string | null;
  password: string | null;
  hostname: string | null;
  port: number | null;
}

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;

export function splitUrl(url: string): UrlParts {
  let rest = url;
  let scheme = "";
  const found = SCHEME.exec(url);
  if (found !== null) {
    scheme = (found[1] as string).toLowerCase();
    rest = url.slice(found[0].length);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const after = rest.slice(2);
    const end = after.search(/[/?#]/);
    netloc = end === -1 ? after : after.slice(0, end);
    rest = end === -1 ? "" : after.slice(end);
  }
  // urlunsplit leaves out an empty query or fragment.
  const hash = rest.indexOf("#");
  const fragment = hash === -1 ? "" : rest.slice(hash + 1);
  const beforeHash = hash === -1 ? rest : rest.slice(0, hash);
  const mark = beforeHash.indexOf("?");
  const query = mark === -1 ? "" : beforeHash.slice(mark + 1);
  const pathPart = mark === -1 ? beforeHash : beforeHash.slice(0, mark);
  const joined = `${pathPart}${query ? `?${query}` : ""}${fragment ? `#${fragment}` : ""}`;

  const at = netloc.lastIndexOf("@");
  let username: string | null = null;
  let password: string | null = null;
  if (at !== -1) {
    const userinfo = netloc.slice(0, at);
    const colon = userinfo.indexOf(":");
    username = colon === -1 ? userinfo : userinfo.slice(0, colon);
    password = colon === -1 ? null : userinfo.slice(colon + 1);
  }
  const hostinfo = at === -1 ? netloc : netloc.slice(at + 1);
  let host: string;
  let portText: string;
  const bracket = hostinfo.indexOf("[");
  if (bracket !== -1) {
    const close = hostinfo.indexOf("]", bracket);
    host = close === -1 ? hostinfo.slice(bracket + 1) : hostinfo.slice(bracket + 1, close);
    const after = close === -1 ? "" : hostinfo.slice(close + 1);
    portText = after.startsWith(":") ? after.slice(1) : "";
  } else {
    const colon = hostinfo.indexOf(":");
    host = colon === -1 ? hostinfo : hostinfo.slice(0, colon);
    portText = colon === -1 ? "" : hostinfo.slice(colon + 1);
  }
  const port = /^\d+$/.test(portText) && Number(portText) <= 65535 ? Number(portText) : null;
  return {
    scheme,
    netloc,
    rest: joined,
    username,
    password,
    hostname: host === "" ? null : host.toLowerCase(),
    port,
  };
}

/** The URL without any user:password@ in it, so a credential in REINCARN8_BASE_URL isn't printed. */
export function shownUrl(url: string): string {
  const parts = splitUrl(url);
  if (parts.username === null && parts.password === null) {
    return url;
  }
  const host = parts.hostname ?? "";
  let netloc = host.includes(":") ? `[${host}]` : host;
  if (parts.port !== null) {
    netloc += `:${parts.port}`;
  }
  return `${parts.scheme}${parts.scheme ? ":" : ""}//${netloc}${parts.rest}`;
}

function text(values: Record<string, string | undefined>, key: string): string {
  return strip(values[key] ?? "");
}

/**
 * The URL pull would use, and where it came from. The CLI's rule: the
 * environment's value of a key wins over ./.env's; REINCARN8_BASE_URL wins
 * over PORT; else port 4000. A key set anywhere, even empty or not a port,
 * stops the search for that key.
 */
export function serverUrlSource(
  env: NodeJS.ProcessEnv,
  dotenv: Record<string, string>,
): { url: string; source: m.UrlSource } {
  const places = [
    ["env", env],
    ["dotenv", dotenv],
  ] as const;
  for (const [key, kind] of [
    ["REINCARN8_BASE_URL", "url"],
    ["PORT", "port"],
  ] as const) {
    for (const [where, values] of places) {
      if (values[key] === undefined) {
        continue;
      }
      const value = text(values, key);
      if (kind === "url") {
        if (value) {
          return { url: value.replace(/\/+$/, ""), source: `${where}-url` };
        }
      } else if (PORT.test(value) && Number(value) > 0 && Number(value) < 65536) {
        return { url: `http://127.0.0.1:${Number(value)}`, source: `${where}-port` };
      }
      break;
    }
  }
  return { url: `http://127.0.0.1:${DEFAULT_PORT}`, source: "default" };
}

interface ErrorLike {
  name?: unknown;
  code?: unknown;
  message?: unknown;
  cause?: unknown;
  errors?: unknown;
}

/** The error and every error it wraps (cause, and an AggregateError's errors), nearest first. */
function chain(error: unknown): ErrorLike[] {
  const found: ErrorLike[] = [];
  const queue: unknown[] = [error];
  while (queue.length > 0 && found.length < 20) {
    const next = queue.shift();
    if (typeof next !== "object" || next === null || found.includes(next as ErrorLike)) {
      continue;
    }
    const item = next as ErrorLike;
    found.push(item);
    queue.push(item.cause);
    if (Array.isArray(item.errors)) {
      queue.push(...(item.errors as unknown[]));
    }
  }
  return found;
}

/** Why a request got no answer, in the shared wording; anything else is the error's own text. */
export function noAnswer(error: unknown, url: string): string {
  const errors = chain(error);
  if (errors.some((item) => item.name === "TimeoutError")) {
    return m.noAnswerReason("timeout");
  }
  if (errors.some((item) => item.code === "ECONNREFUSED")) {
    return m.noAnswerReason("refused");
  }
  if (errors.some((item) => item.code === "ENOTFOUND" || item.code === "EAI_AGAIN")) {
    // The host as Python names it: the netloc without its port.
    const parts = splitUrl(url);
    const host = parts.port === null ? parts.netloc : parts.netloc.slice(0, -`:${parts.port}`.length);
    return m.noAnswerReason("not_found", host);
  }
  // fetch's own "fetch failed" says nothing: its cause says what.
  const [first, second] = errors;
  const message = [second?.message, first?.message].find((value) => typeof value === "string" && value !== "");
  return m.noAnswerReason("other", typeof message === "string" ? message : String(error));
}

function json(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serverMessage(body: string): string | null {
  const parsed = json(body);
  const error = isRecord(parsed) ? parsed.error : undefined;
  const message = isRecord(error) ? error.message : undefined;
  return typeof message === "string" && message !== "" ? message : null;
}

function serverVersion(body: string): string | null {
  const parsed = json(body);
  const version = isRecord(parsed) ? parsed.version : undefined;
  return typeof version === "string" && version !== "" ? version : null;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The lines to print and the exit code. Throws DoctorUsageError for an argument it doesn't take. */
export async function doctor(args: readonly string[], setup: DoctorSetup): Promise<DoctorResult> {
  let allowInsecure = false;
  for (const arg of args) {
    if (arg === "--allow-insecure") {
      allowInsecure = true;
    } else {
      throw new DoctorUsageError(ascii(m.doctorUsageError(arg)));
    }
  }
  const { env, dotenv, fetch } = setup;
  const lines: string[] = [];
  const counts: Record<m.Status, number> = { [m.OK]: 0, [m.WARN]: 0, [m.FAIL]: 0 };
  const say = (status: m.Status, check: string, detail: string, more: readonly string[] = []) => {
    counts[status] += 1;
    lines.push(m.doctorLine(status, check, detail));
    lines.push(...more.map(m.doctorMore));
  };

  // 1. The server URL. One with a user:password@ in it is not used at all.
  const { url, source } = serverUrlSource(env, dotenv);
  const shown = shownUrl(url);
  const usable = shown === url;
  if (usable) {
    say(m.OK, m.SERVER_URL, m.serverUrlDetail(shown, source));
  } else {
    say(m.FAIL, m.SERVER_URL, m.serverUrlCredentialsDetail(shown, source));
  }

  // 2. Whether it answers.
  let reachable = false;
  if (!usable) {
    say(m.WARN, m.REACHABLE, m.skippedBadUrlDetail());
  } else {
    let answer: Answer | null = null;
    try {
      answer = await fetch(`${url}/health`, { Accept: "application/json" });
    } catch (error) {
      say(m.FAIL, m.REACHABLE, m.unreachableDetail(shown, noAnswer(error, url)), m.startCommands());
    }
    if (answer !== null) {
      if (answer.status === 200) {
        reachable = true;
        say(m.OK, m.REACHABLE, m.reachableDetail(shown, serverVersion(answer.text)));
      } else {
        say(m.FAIL, m.REACHABLE, m.healthStatusDetail(shown, answer.status));
      }
    }
  }

  // 3. The API key: the environment's, else ./.env's (which the CLI reads, and the SDKs don't).
  let key = text(env, "REINCARN8_API_KEY");
  if (key) {
    say(m.OK, m.API_KEY, m.keyInEnvironmentDetail());
  } else {
    const inDotenv = text(dotenv, "REINCARN8_API_KEY");
    if (env.REINCARN8_API_KEY !== undefined) {
      // Set but empty (or blank): it wins over ./.env, as it does for pull, so the key there isn't used.
      key = "";
      say(m.FAIL, m.API_KEY, m.keyEmptyDetail(inDotenv !== ""));
    } else if (inDotenv) {
      key = inDotenv;
      say(m.WARN, m.API_KEY, m.keyOnlyInDotenvDetail());
    } else {
      say(m.FAIL, m.API_KEY, m.keyMissingDetail());
    }
  }

  // 5 is worked out first: it decides whether 4 may send the key.
  const parts = splitUrl(url);
  const host = parts.hostname ?? "";
  const insecure = parts.scheme !== "https" && !LOOPBACK.has(host);

  // 4. Whether the server accepts the key.
  if (!usable) {
    say(m.WARN, m.KEY_ACCEPTED, m.skippedBadUrlDetail());
  } else if (!reachable) {
    say(m.WARN, m.KEY_ACCEPTED, m.keySkippedUnreachableDetail());
  } else if (!key) {
    say(m.WARN, m.KEY_ACCEPTED, m.keySkippedMissingDetail());
  } else if (insecure && !allowInsecure) {
    say(m.WARN, m.KEY_ACCEPTED, m.keyWithheldDetail());
  } else {
    let answer: Answer | null = null;
    try {
      answer = await fetch(`${url}${m.KEY_CHECK_PATH}`, { Authorization: `Bearer ${key}`, Accept: "application/json" });
    } catch (error) {
      say(m.FAIL, m.KEY_ACCEPTED, m.keyCheckUnreachableDetail(noAnswer(error, url)));
    }
    if (answer !== null) {
      const message = serverMessage(answer.text);
      if (answer.status === 200) {
        say(m.OK, m.KEY_ACCEPTED, m.keyAcceptedDetail());
      } else if (answer.status === 401 || answer.status === 403) {
        say(m.FAIL, m.KEY_ACCEPTED, m.keyRefusedDetail(answer.status, message));
      } else {
        say(m.FAIL, m.KEY_ACCEPTED, m.keyCheckStatusDetail(answer.status, message));
      }
    }
  }

  // 5. The transport.
  if (parts.scheme === "https") {
    say(m.OK, m.TRANSPORT, m.transportHttpsDetail());
  } else if (!insecure) {
    say(m.OK, m.TRANSPORT, m.transportLoopbackDetail());
  } else {
    say(m.WARN, m.TRANSPORT, m.transportInsecureDetail(host || shown));
  }

  // 6. The record mode, as cassette tests read it: from the environment only.
  const raw = env.REINCARN8_RECORD;
  const typed = raw === undefined ? "" : strip(raw);
  if (typed === "") {
    say(m.OK, m.RECORD_MODE, m.recordUnsetDetail());
  } else {
    const mode = typed.toLowerCase();
    if (mode === "none") {
      say(m.OK, m.RECORD_MODE, m.recordNoneDetail());
    } else if (mode === "missing" || mode === "all") {
      say(m.WARN, m.RECORD_MODE, m.recordRecordsDetail(mode));
    } else {
      say(m.FAIL, m.RECORD_MODE, m.recordInvalidDetail(typed));
    }
  }

  // 7. The versions.
  say(m.OK, m.VERSIONS, m.versionsDetail("@reincarn8/cli", setup.version, "Node", setup.nodeVersion ?? process.versions.node));

  lines.push(m.doctorSummary(counts[m.FAIL], counts[m.WARN]));
  // No builder takes the key, but a server's message or an error's reason is
  // not trusted to leave it, or the URL's password, out. Both are replaced
  // wherever they appear (the password as typed and decoded), before the
  // ASCII pass could change them.
  const password = parts.password ?? "";
  const secrets: Array<[string, string]> = [
    [key, "[REINCARN8_API_KEY]"],
    [password, "[password]"],
    [decoded(password), "[password]"],
  ];
  const safe = lines.map((line) => {
    let masked = line;
    for (const [secret, mask] of secrets) {
      if (secret) {
        masked = masked.split(secret).join(mask);
      }
    }
    return ascii(masked);
  });
  return { lines: safe, exitCode: counts[m.FAIL] > 0 ? 1 : 0 };
}
