import { isRecord } from "../../shared/validation";
import { ask, emailFrom, errorIn, nameFrom, ProviderError, signInPage, unexpected, type Answer, type Provider, type ProviderOptions } from "./identity";

/** The address only: not their code, nor anything they could change with us. */
const SCOPE = "user:email";

/** GitHub's OAuth web flow, with PKCE. https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps */
export function createGitHub(options: ProviderOptions): Provider {
  const { clientId, clientSecret, callbackUrl, fetchImpl = fetch } = options;

  const read = (path: string, token: string) =>
    ask(fetchImpl, `https://api.github.com${path}`, {
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", Authorization: `Bearer ${token}` },
    });

  async function tokenFor(code: string, verifier: string): Promise<string> {
    const { status, body } = await ask(fetchImpl, "https://github.com/login/oauth/access_token", {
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
    const error = errorIn(body);
    if (error === "bad_verification_code") {
      throw new ProviderError("expired", "GitHub does not accept the code");
    }
    if (error === "unverified_user_email") {
      throw new ProviderError("email", "The account has no verified address");
    }
    if (error !== undefined) {
      // A mistake in the server's settings, such as a wrong secret: for its log.
      throw new ProviderError("unreachable", `GitHub refused this server: ${error}`);
    }
    if (!isRecord(body) || typeof body.access_token !== "string") {
      throw unexpected("/login/oauth/access_token", status);
    }
    return body.access_token;
  }

  return {
    signInUrl: (state, verifier, { chooseAccount = false } = {}) =>
      signInPage("https://github.com/login/oauth/authorize", options, { state, verifier, scope: SCOPE, chooseAccount }).href,

    /** The token is asked for once, used for these two questions, and forgotten. */
    async accountOf(code, verifier) {
      const token = await tokenFor(code, verifier);
      const [user, emails] = await Promise.all([read("/user", token), read("/user/emails?per_page=100", token)]);
      if (user.status !== 200 || !isRecord(user.body) || !Number.isSafeInteger(user.body.id) || typeof user.body.login !== "string") {
        throw unexpected("/user", user.status);
      }
      // The number: the login can change hands, this cannot.
      const { id, login, name } = user.body;
      return { id: String(id), label: login, name: nameFrom(name) ?? login, email: primaryEmail(emails) };
    },
  };
}

function primaryEmail({ status, body }: Answer): string {
  // 403 or 404: the person left the address out of what they let us see.
  if (!Array.isArray(body) && status !== 403 && status !== 404) {
    throw unexpected("/user/emails", status);
  }
  const primary: unknown = Array.isArray(body)
    ? body.find((entry: unknown) => isRecord(entry) && entry.primary === true && entry.verified === true)
    : undefined;
  const email = emailFrom(isRecord(primary) ? primary.email : undefined);
  if (email === undefined) {
    throw new ProviderError("email", "The account has no verified primary address that we can see");
  }
  return email;
}
