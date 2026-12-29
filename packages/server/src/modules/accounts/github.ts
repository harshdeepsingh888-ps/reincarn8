import { createHash } from "node:crypto";

import { isRecord } from "../../shared/validation";
import { fields, MAX_NAME_LENGTH } from "./accounts.validation";

/** Who came back from GitHub. */
export interface GitHubAccount {
  /** Its number, in digits: the login can change hands, this cannot. */
  id: string;
  login: string;
  /** What they call themselves there, or their login. */
  name: string;
  /** Their primary address, which GitHub has verified. */
  email: string;
}

/** Why GitHub did not tell us who someone is. */
export type GitHubProblem =
  /** The code was used, is too old, or was never one. */
  | "expired"
  /** No verified primary address, or the person did not let us see it. */
  | "email"
  /** GitHub did not answer, or not as it should. */
  | "unreachable";

export class GitHubError extends Error {
  constructor(
    readonly problem: GitHubProblem,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

/** GitHub's OAuth web flow, with PKCE. https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps */
export interface GitHub {
  /**
   * GitHub's page that asks the person, and sends them back with a code and
   * `state`. `chooseAccount`: it lets them pick one, instead of taking the
   * one they use at GitHub now.
   */
  signInUrl(state: string, verifier: string, options?: { chooseAccount?: boolean }): string;
  /** Who a code is about. Throws a GitHubError. */
  accountOf(code: string, verifier: string): Promise<GitHubAccount>;
}

export interface GitHubOptions {
  clientId: string;
  clientSecret: string;
  /** The address GitHub sends people back to, as it is in the OAuth app's settings. */
  callbackUrl: string;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 10_000;
/** The address only: not their code, nor anything they could change with us. */
const SCOPE = "user:email";

export function createGitHub({ clientId, clientSecret, callbackUrl, fetchImpl = fetch }: GitHubOptions): GitHub {
  /** An answer's status and JSON. */
  async function ask(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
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
      throw new GitHubError("unreachable", `${new URL(url).pathname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function read(path: string, token: string): Promise<{ status: number; body: unknown }> {
    return ask(`https://api.github.com${path}`, {
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", Authorization: `Bearer ${token}` },
    });
  }

  const unexpected = (path: string, status: number) => new GitHubError("unreachable", `${path}: HTTP ${status}, and not the answer expected`);

  async function tokenFor(code: string, verifier: string): Promise<string> {
    const { status, body } = await ask("https://github.com/login/oauth/access_token", {
      method: "POST",
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: callbackUrl,
        code_verifier: verifier,
      }),
    });
    // GitHub answers 200 with an error in the body.
    if (isRecord(body) && body.error === "bad_verification_code") {
      throw new GitHubError("expired", "GitHub does not accept the code");
    }
    if (isRecord(body) && body.error === "unverified_user_email") {
      throw new GitHubError("email", "The account has no verified address");
    }
    if (isRecord(body) && typeof body.error === "string") {
      // A mistake in the server's settings, such as a wrong secret: for its log.
      throw new GitHubError("unreachable", `GitHub refused this server: ${body.error}`);
    }
    if (!isRecord(body) || typeof body.access_token !== "string") {
      throw unexpected("/login/oauth/access_token", status);
    }
    return body.access_token;
  }

  return {
    signInUrl(state, verifier, { chooseAccount = false } = {}) {
      const url = new URL("https://github.com/login/oauth/authorize");
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: callbackUrl,
        scope: SCOPE,
        state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        ...(chooseAccount ? { prompt: "select_account" } : {}),
      }).toString();
      return url.href;
    },

    /** The token is asked for once, used for these two questions, and forgotten. */
    async accountOf(code, verifier) {
      const token = await tokenFor(code, verifier);
      const [user, emails] = await Promise.all([read("/user", token), read("/user/emails?per_page=100", token)]);
      if (user.status !== 200 || !isRecord(user.body) || !Number.isSafeInteger(user.body.id) || typeof user.body.login !== "string") {
        throw unexpected("/user", user.status);
      }
      const { id, login, name } = user.body;
      return { id: String(id), login, name: nameFrom(name) ?? login, email: emailFrom(emails) };
    },
  };
}

/** What someone typed at GitHub, as a name that our own form would take. */
function nameFrom(value: unknown): string | undefined {
  const text = typeof value === "string" ? [...value.replace(/\p{Cc}+/gu, " ")].slice(0, MAX_NAME_LENGTH / 2).join("") : "";
  const parsed = fields.name(text);
  return "value" in parsed ? parsed.value : undefined;
}

function emailFrom({ status, body }: { status: number; body: unknown }): string {
  // 403 or 404: the person left the address out of what they let us see.
  if (!Array.isArray(body) && status !== 403 && status !== 404) {
    throw new GitHubError("unreachable", `/user/emails: HTTP ${status}, and not the answer expected`);
  }
  const primary: unknown = Array.isArray(body)
    ? body.find((entry: unknown) => isRecord(entry) && entry.primary === true && entry.verified === true)
    : undefined;
  const parsed = fields.email(isRecord(primary) ? primary.email : undefined);
  if (!("value" in parsed)) {
    throw new GitHubError("email", "The account has no verified primary address that we can see");
  }
  return parsed.value;
}
