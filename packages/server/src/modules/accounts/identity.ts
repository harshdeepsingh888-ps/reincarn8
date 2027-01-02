import { createHash } from "node:crypto";

import { isRecord } from "../../shared/validation";
import { fields, MAX_NAME_LENGTH } from "./accounts.validation";

/** Who came back from GitHub or Google. */
export interface Identity {
  /** Theirs for the account, which never changes hands: what an account here is found by. */
  id: string;
  /** What they know the account by: the login at GitHub, the address at Google. */
  label: string;
  /** What they call themselves there. */
  name: string;
  /** Their address, which GitHub or Google has verified. */
  email: string;
}

/** Why GitHub or Google did not tell us who someone is. */
export type ProviderProblem =
  /** The code was used, is too old, or was never one. */
  | "expired"
  /** No verified address, or the person did not let us see it. */
  | "email"
  /** No answer, or not as it should be. */
  | "unreachable";

export class ProviderError extends Error {
  constructor(
    readonly problem: ProviderProblem,
    message: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** Where people sign in, by OAuth's code flow with PKCE. */
export interface Provider {
  /**
   * The page there that asks the person, and sends them back with a code and
   * `state`. `chooseAccount`: it lets them pick one, instead of taking the
   * one they use there now.
   */
  signInUrl(state: string, verifier: string, options?: { chooseAccount?: boolean }): string;
  /** Who a code is about. Throws a ProviderError. */
  accountOf(code: string, verifier: string): Promise<Identity>;
}

export interface ProviderOptions {
  clientId: string;
  clientSecret: string;
  /** The address people are sent back to, as it is in the client's settings there. */
  callbackUrl: string;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 10_000;

export interface Answer {
  status: number;
  body: unknown;
}

/** An answer's status and JSON, or a ProviderError. */
export async function ask(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Answer> {
  try {
    const response = await fetchImpl(url, {
      ...init,
      headers: { Accept: "application/json", "User-Agent": "reincarn8", ...init.headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // Neither the secret nor a token goes to wherever a redirect points.
      redirect: "error",
    });
    return { status: response.status, body: await response.json() };
  } catch (error) {
    throw new ProviderError("unreachable", `${new URL(url).pathname}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export const unexpected = (path: string, status: number) => new ProviderError("unreachable", `${path}: HTTP ${status}, and not the answer expected`);

/** The `error` of an answer, in OAuth's word for it. */
export const errorIn = (body: unknown): string | undefined => (isRecord(body) && typeof body.error === "string" ? body.error : undefined);

export function signInPage(
  address: string,
  { clientId, callbackUrl }: ProviderOptions,
  { state, verifier, scope, chooseAccount }: { state: string; verifier: string; scope: string; chooseAccount: boolean },
): URL {
  const url = new URL(address);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callbackUrl,
    scope,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...(chooseAccount ? { prompt: "select_account" } : {}),
  }).toString();
  return url;
}

/** What someone typed there, as a name that our own form would take. */
export function nameFrom(value: unknown): string | undefined {
  const text = typeof value === "string" ? [...value.replace(/\p{Cc}+/gu, " ")].slice(0, MAX_NAME_LENGTH / 2).join("") : "";
  const parsed = fields.name(text);
  return "value" in parsed ? parsed.value : undefined;
}

export function emailFrom(value: unknown): string | undefined {
  const parsed = fields.email(value);
  return "value" in parsed ? parsed.value : undefined;
}
