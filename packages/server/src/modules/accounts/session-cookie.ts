import type { CookieOptions, Request, Response } from "express";

import { SESSION_TTL_MS } from "./accounts.service";

/**
 * The session's cookie. No script can read it (HttpOnly), no other site's
 * page can make a browser send it (SameSite=Strict; the viewer's own page
 * loads without it, then calls the API from the same site), and over HTTPS
 * it never travels in the clear (Secure, which the __Host- name makes
 * browsers insist on).
 */
const PLAIN_NAME = "reincarn8_session";
const SECURE_NAME = `__Host-${PLAIN_NAME}`;

/**
 * Whether the browser is on HTTPS. request.secure knows it for a proxy named
 * in REINCARN8_TRUST_PROXY; the page's own Origin says it for one that is not.
 */
function overHttps(request: Request): boolean {
  return request.secure || request.get("origin")?.startsWith("https://") === true;
}

function options(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: "strict", secure, path: "/" };
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const pair of header?.split(";") ?? []) {
    const equals = pair.indexOf("=");
    if (equals !== -1 && pair.slice(0, equals).trim() === name) {
      return pair.slice(equals + 1).trim();
    }
  }
  return undefined;
}

/** The session token a request came with, unchecked. */
export function sessionTokenOf(request: Request): string | undefined {
  const header = request.get("cookie");
  // Over HTTPS the plain name could come from a page of another host in the domain.
  return readCookie(header, SECURE_NAME) ?? (request.secure ? undefined : readCookie(header, PLAIN_NAME));
}

/** `secure`: for a request that does not tell, such as a browser's coming back from another site. */
export function setSessionCookie(request: Request, response: Response, token: string, secure = overHttps(request)): void {
  response.cookie(secure ? SECURE_NAME : PLAIN_NAME, token, { ...options(secure), maxAge: SESSION_TTL_MS });
}

export function clearSessionCookie(request: Request, response: Response): void {
  const header = request.get("cookie");
  for (const [name, secure] of [
    [PLAIN_NAME, false],
    [SECURE_NAME, true],
  ] as const) {
    if (readCookie(header, name) !== undefined) {
      response.clearCookie(name, options(secure));
    }
  }
}
