import { browserOrigin } from "../auth/first-key";

/** The viewer's page that makes the owner's account. */
export const SETUP_PATH = "/create-account";

/**
 * The lines a server without accounts prints: the page that makes the
 * owner's, its code in the fragment, which no request carries.
 */
export function setupLinkMessage(code: string, host: string, port: number): string[] {
  const link = browserOrigin(host, port);
  link.pathname = SETUP_PATH;
  link.hash = code;
  return [
    `Create your account on this server: ${link.href}`,
    `(It works once, for 7 days. If you open Reincarn8 at another address, put that address in front of ${SETUP_PATH}.)`,
  ];
}
