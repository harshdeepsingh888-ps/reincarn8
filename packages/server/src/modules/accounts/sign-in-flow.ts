import { timingSafeEqual } from "node:crypto";

import type { CookieOptions, Request, Response } from "express";

import type { ProviderName } from "../../config/sign-in-settings";
import { readCookie } from "./session-cookie";
import { createToken, isWellFormedToken } from "./tokens";

/** GitHub's and Google's codes last as long, or less. */
const TTL_MS = 10 * 60 * 1000;

/** What someone who goes away to sign in comes back for, besides that. */
export interface Errand {
  /** The token of the invite they came with. */
  invite?: string | undefined;
  /**
   * The session of someone who is signed in, and adds this way in to their
   * account. The session's own cookie stays away when another site sends the
   * browser here, and who to add it to must not be anyone's to write.
   */
  connect?: string | undefined;
}

/**
 * What a browser that is away at GitHub or Google has to bring back. It is
 * all in a cookie of that browser's: the server remembers nothing of a
 * sign-in that was only begun.
 */
export interface SignInFlow extends Errand {
  /** Goes there and back in the address: someone else's link here has another, or none. */
  state: string;
  /** PKCE's: without it a code that leaked is worth nothing. */
  verifier: string;
}

/** SameSite=Lax, unlike the session's: the page that sends the browser back is GitHub's or Google's. */
function options(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: "lax", secure, path: "/" };
}

/** One for each, so that what began at one of them can't end at the other. */
const nameOf = (at: ProviderName, secure: boolean) => `${secure ? "__Host-" : ""}reincarn8_${at}`;

export function beginFlow(response: Response, at: ProviderName, secure: boolean, { invite, connect }: Errand): SignInFlow {
  const flow = { state: createToken().token, verifier: createToken().token };
  const errand = invite !== undefined ? ["invite", invite] : connect !== undefined ? ["connect", connect] : [];
  response.cookie(nameOf(at, secure), [flow.state, flow.verifier, ...errand].join("."), { ...options(secure), maxAge: TTL_MS });
  return { ...flow, invite, connect };
}

/** The flow this browser began, if `state` is its own. It ends here either way. */
export function endFlow(request: Request, response: Response, at: ProviderName, secure: boolean): SignInFlow | null {
  const [state, verifier, errand, token, ...rest] = readCookie(request.get("cookie"), nameOf(at, secure))?.split(".") ?? [];
  response.clearCookie(nameOf(at, secure), options(secure));
  const back = request.query.state;
  if (!isWellFormedToken(state) || !isWellFormedToken(verifier) || rest.length > 0 || !isWellFormedToken(back)) {
    return null;
  }
  if (!timingSafeEqual(Buffer.from(state), Buffer.from(back))) {
    return null;
  }
  if (errand === undefined) {
    return { state, verifier };
  }
  return (errand === "invite" || errand === "connect") && isWellFormedToken(token) ? { state, verifier, [errand]: token } : null;
}
