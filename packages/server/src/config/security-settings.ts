import { DEFAULT_INGEST_PER_MINUTE } from "../middleware/request-limits";

/**
 * The settings for rate limits, proxies and CORS, read once at start. A
 * mistake in any of them stops the server with a message saying what is
 * wrong, rather than running with a default the setting meant to change.
 */

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === "";
}

/** REINCARN8_RATE_LIMIT: on unless "off". */
export function parseRateLimitSetting(value: string | undefined): boolean {
  if (blank(value)) {
    return true;
  }
  const text = (value as string).trim().toLowerCase();
  if (text === "on") {
    return true;
  }
  if (text === "off") {
    return false;
  }
  throw new Error(`Invalid REINCARN8_RATE_LIMIT value: ${value} (expected on or off)`);
}

/** REINCARN8_INGEST_RATE_LIMIT: span exports a minute per API key. */
export function parseIngestRateLimit(value: string | undefined): number {
  if (blank(value)) {
    return DEFAULT_INGEST_PER_MINUTE;
  }
  const text = (value as string).trim();
  const perMinute = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(perMinute) || perMinute < 1) {
    throw new Error(
      `Invalid REINCARN8_INGEST_RATE_LIMIT value: ${value} (expected a whole number of requests a minute, at least 1)`,
    );
  }
  return perMinute;
}

/**
 * REINCARN8_TRUST_PROXY: how many reverse proxies stand in front of the
 * server, each adding the address it got the request from to
 * X-Forwarded-For. 0, off or unset: none, and the header is ignored.
 */
export function parseTrustProxy(value: string | undefined): number {
  if (blank(value)) {
    return 0;
  }
  const text = (value as string).trim().toLowerCase();
  if (text === "off" || text === "false") {
    return 0;
  }
  if (text === "on" || text === "true") {
    throw new Error(
      `Invalid REINCARN8_TRUST_PROXY value: ${value} (expected the number of reverse proxies in front of the server, such as 1; ` +
        "true would trust addresses the client writes itself)",
    );
  }
  const hops = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(hops) || hops > 10) {
    throw new Error(
      `Invalid REINCARN8_TRUST_PROXY value: ${value} (expected the number of reverse proxies in front of the server, 0 to 10)`,
    );
  }
  return hops;
}

/**
 * REINCARN8_CORS_ORIGINS: "*" for any origin, or a comma-separated list of
 * origins (scheme, host and port, such as https://viewer.example.com).
 * Unset: undefined, and no other origin can call the API from a browser.
 */
export function parseCorsOrigins(value: string | undefined): "*" | string[] | undefined {
  if (blank(value)) {
    return undefined;
  }
  const text = (value as string).trim();
  if (text === "*") {
    return "*";
  }
  return parseOrigins(text, "REINCARN8_CORS_ORIGINS", "https://viewer.example.com", "* or ");
}

/**
 * REINCARN8_ALERT_ORIGINS: servers besides Slack and Discord that alerts can
 * be sent to, a comma-separated list of origins. Unset: none.
 */
export function parseAlertOrigins(value: string | undefined): string[] {
  return blank(value) ? [] : parseOrigins(value as string, "REINCARN8_ALERT_ORIGINS", "https://chat.example.com", "");
}

function parseOrigins(value: string, name: string, example: string, or: string): string[] {
  const origins = value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  for (const origin of origins) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(origin);
    } catch {
      parsed = undefined;
    }
    // Exactly as a browser writes one: no path, no trailing slash.
    if (parsed === undefined || !/^https?:$/.test(parsed.protocol) || parsed.origin !== origin) {
      throw new Error(
        `Invalid origin in ${name}: ${origin} (expected scheme, host and port only, such as ${example}, ` +
          `with no path or trailing slash${parsed !== undefined && /^https?:$/.test(parsed.protocol) ? `; did you mean ${parsed.origin}?` : ""})`,
      );
    }
  }
  if (origins.length === 0) {
    throw new Error(`Invalid ${name} value: ${value} (expected ${or}a comma-separated list of origins)`);
  }
  return origins;
}
