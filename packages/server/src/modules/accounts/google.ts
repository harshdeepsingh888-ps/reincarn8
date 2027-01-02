import { isRecord } from "../../shared/validation";
import { ask, emailFrom, errorIn, nameFrom, ProviderError, signInPage, unexpected, type Provider, type ProviderOptions } from "./identity";

/** Who they are, and nothing in their account. Google asks for no review of an app that wants no more. */
const SCOPE = "openid email profile";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
/** As long as Google's `sub` can be. */
const ID = /^[\x21-\x7e]{1,255}$/;

/** Google's OpenID Connect, with PKCE. https://developers.google.com/identity/openid-connect/openid-connect */
export function createGoogle(options: ProviderOptions): Provider {
  const { clientId, clientSecret, callbackUrl, fetchImpl = fetch } = options;
  return {
    signInUrl(state, verifier, { chooseAccount = false } = {}) {
      const url = signInPage("https://accounts.google.com/o/oauth2/v2/auth", options, { state, verifier, scope: SCOPE, chooseAccount });
      url.searchParams.set("response_type", "code");
      return url.href;
    },

    /** Google says who they are in the answer that has the tokens, which are used for nothing and forgotten. */
    async accountOf(code, verifier) {
      const { status, body } = await ask(fetchImpl, "https://oauth2.googleapis.com/token", {
        method: "POST",
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: callbackUrl,
          code_verifier: verifier,
          grant_type: "authorization_code",
        }),
      });
      const error = errorIn(body);
      if (error === "invalid_grant") {
        throw new ProviderError("expired", "Google does not accept the code");
      }
      if (error !== undefined) {
        // A mistake in the server's settings, such as a wrong secret: for its log.
        throw new ProviderError("unreachable", `Google refused this server: ${error}`);
      }
      const claims = isRecord(body) ? claimsOf(body.id_token) : undefined;
      if (
        claims === undefined ||
        !ISSUERS.includes(String(claims.iss)) ||
        claims.aud !== clientId ||
        typeof claims.exp !== "number" ||
        claims.exp * 1000 <= Date.now() ||
        typeof claims.sub !== "string" ||
        !ID.test(claims.sub)
      ) {
        throw unexpected("/token", status);
      }
      const email = claims.email_verified === true ? emailFrom(claims.email) : undefined;
      if (email === undefined) {
        throw new ProviderError("email", "The account has no verified address that we can see");
      }
      return { id: claims.sub, label: email, name: nameFrom(claims.name) ?? nameFrom(email.split("@")[0]) ?? email, email };
    },
  };
}

/** What an ID token says. Its signature is for those who get it from a browser: this one comes from Google itself, over HTTPS. */
function claimsOf(token: unknown): Record<string, unknown> | undefined {
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (payload === undefined) {
    return undefined;
  }
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return isRecord(claims) ? claims : undefined;
  } catch {
    return undefined;
  }
}
