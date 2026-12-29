import { timingSafeEqual } from "node:crypto";

import type { CookieOptions, Request, Response } from "express";

import { readCookie } from "./session-cookie";
import { createToken, isWellFormedToken } from "./tokens";

/** GitHub's codes last as long. */
const TTL_MS = 10 * 60 * 1000;
const PLAIN_NAME = "reincarn8_github";

/**
 * What a browser that is away at GitHub has to bring back. It is all in a
 * cookie of that browser's: the server remembers nothing of a sign-in that
 * was only begun.
 */
export interface SignInFlow {
  /** Goes to GitHub and back in the address: someone else's link here has another, or none. */
  state: string;
  /** PKCE's: without it a code that leaked is worth nothing. */
  verifier: string;
  /** The token of the invite they came with. */
  invite: string | undefined;
}

/** SameSite=Lax, unlike the session's: the page that sends the browser back is GitHub's. */
function options(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: "lax", secure, path: "/" };
}

const nameOf = (secure: boolean) => (secure ? `__Host-${PLAIN_NAME}` : PLAIN_NAME);

export function beginFlow(response: Response, secure: boolean, invite: string | undefined): SignInFlow {
  const flow = { state: createToken().token, verifier: createToken().token, invite };
  const value = [flow.state, flow.verifier, ...(invite === undefined ? [] : [invite])].join(".");
  response.cookie(nameOf(secure), value, { ...options(secure), maxAge: TTL_MS });
  return flow;
}

/** The flow this browser began, if `state` is its own. It ends here either way. */
export function endFlow(request: Request, response: Response, secure: boolean): SignInFlow | null {
  const [state, verifier, invite, ...rest] = readCookie(request.get("cookie"), nameOf(secure))?.split(".") ?? [];
  response.clearCookie(nameOf(secure), options(secure));
  const back = request.query.state;
  if (!isWellFormedToken(state) || !isWellFormedToken(verifier) || rest.length > 0 || !isWellFormedToken(back)) {
    return null;
  }
  if ((invite !== undefined && !isWellFormedToken(invite)) || !timingSafeEqual(Buffer.from(state), Buffer.from(back))) {
    return null;
  }
  return { state, verifier, invite };
}
