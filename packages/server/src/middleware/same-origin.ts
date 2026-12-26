import type { RequestHandler } from "express";

import { ForbiddenError } from "../shared/errors";

/**
 * Refuses a request that changes something when a page of another origin made
 * the browser send it. SameSite=Strict keeps the session's cookie from other
 * sites, but a "site" leaves out the port: a page on localhost:3000 is the
 * same site as this server on localhost:4000.
 *
 * Browsers say where a request comes from in Sec-Fetch-Site (over HTTPS and
 * on localhost) and in Origin (everywhere), and a page can change neither. A
 * request with neither header is not from a browser's page.
 */
export const sameOriginOnly: RequestHandler = (request, _response, next) => {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
    next();
    return;
  }
  const site = request.get("sec-fetch-site");
  const origin = request.get("origin");
  // "none": the person's own action, such as a bookmark, and no page's.
  const allowed = site !== undefined ? site === "same-origin" || site === "none" : origin === undefined || isOwnOrigin(origin, request.host);
  if (!allowed) {
    throw new ForbiddenError("This request came from another site's page. Use Reincarn8's own pages.");
  }
  next();
};

/** By host and port only: behind a proxy that ends HTTPS, the server sees http. */
function isOwnOrigin(origin: string, host: string | undefined): boolean {
  try {
    const { protocol, host: originHost } = new URL(origin);
    // new URL leaves out a scheme's default port, which a Host header may name.
    return host !== undefined && originHost === new URL(`${protocol}//${host}`).host;
  } catch {
    // "null", as from a sandboxed page.
    return false;
  }
}
