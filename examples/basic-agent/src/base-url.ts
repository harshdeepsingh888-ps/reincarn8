import { createReincarn8, type Reincarn8, type Reincarn8Options } from "@reincarn8/sdk";

/**
 * The server's address: REINCARN8_BASE_URL, or where the server listens
 * when started from this repository: the PORT its .env sets, else 4000.
 */
export function serverUrl(env: NodeJS.ProcessEnv = process.env): string {
  const port = env.PORT?.trim() ?? "";
  const valid = /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) < 65536;
  const fallback = `http://127.0.0.1:${valid ? Number(port) : 4000}`;
  return (env.REINCARN8_BASE_URL?.trim() || fallback).replace(/\/+$/, "");
}

/**
 * The scripts' Reincarn8, sending to serverUrl: where the links they print
 * point. The SDK alone reads REINCARN8_BASE_URL but not PORT, so with
 * another PORT in .env it would send to 4000. It reads REINCARN8_API_KEY.
 */
export function createExampleReincarn8(
  env: NodeJS.ProcessEnv = process.env,
  options: Reincarn8Options = {},
): Reincarn8 {
  return createReincarn8({ baseUrl: serverUrl(env), ...options });
}

/**
 * The web UI's address: the server's, but always localhost rather than
 * 127.0.0.1. A browser keeps the viewer's API key for each of those
 * separately, and the README opens it at localhost.
 */
export function viewerUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = new URL(serverUrl(env));
  if (url.hostname === "127.0.0.1") {
    url.hostname = "localhost";
  }
  return url.href.replace(/\/+$/, "");
}
