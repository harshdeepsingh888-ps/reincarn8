import type { Pool } from "pg";

import { describeError } from "../../shared/describe-error";
import { createApiKeyForProject, type ApiKeysServiceDeps, type IssuedApiKey } from "./api-keys.service";
import { createApiKeysRepository } from "./api-keys.repo";
import { generateApiKey } from "./api-keys";

/** The project the first key belongs to. keys:create makes keys for others. */
export const FIRST_KEY_PROJECT = "default";

/**
 * A session-level advisory lock, so servers starting at once against one
 * database make one first key between them. Its own key: the migration
 * runner's (migrate.ts) must not be shared, and the per-trace ingest
 * locks use the two-int4 key space.
 */
const FIRST_KEY_ADVISORY_LOCK_KEY = 7_241_984_002;

/** REINCARN8_FIRST_KEY: on unless "off". */
export function parseFirstKeySetting(value: string | undefined): boolean {
  const setting = value?.trim().toLowerCase() ?? "";
  if (setting === "" || setting === "on") {
    return true;
  }
  if (setting === "off") {
    return false;
  }
  throw new Error(`REINCARN8_FIRST_KEY must be "on" or "off"; got ${JSON.stringify(value)}`);
}

/**
 * Creates a key for the "default" project when the database holds no API
 * key at all, revoked ones included, so it happens once per database. The
 * check and the insert run under an advisory lock; the key is made by
 * keys:create's own code. Returns the key, or null when there was one.
 */
export async function createFirstKeyIfNone(
  pool: Pool,
  deps: ApiKeysServiceDeps = { repository: createApiKeysRepository(pool), generateKey: () => generateApiKey() },
): Promise<IssuedApiKey | null> {
  const client = await pool.connect();
  let brokenConnection: Error | undefined;
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [FIRST_KEY_ADVISORY_LOCK_KEY]);
    try {
      const existing = await client.query("SELECT 1 FROM api_keys LIMIT 1");
      if (existing.rows.length > 0) {
        return null;
      }
      return await createApiKeyForProject(FIRST_KEY_PROJECT, deps, "first key");
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [FIRST_KEY_ADVISORY_LOCK_KEY]);
      } catch (error) {
        // A connection that may still hold the lock is not reused.
        brokenConnection = error instanceof Error ? error : new Error(String(error));
      }
    }
  } finally {
    client.release(brokenConnection);
  }
}

/**
 * The server's address for a person's browser: localhost for 127.0.0.1
 * and for every interface (0.0.0.0, ::), the host the examples' viewer
 * links and the README use, since a browser keeps the viewer's key per
 * origin. Any other host as it is, an IPv6 literal in brackets.
 */
export function browserOrigin(host: string, port: number): URL {
  const name = host === "127.0.0.1" || host === "0.0.0.0" || host === "::" ? "localhost" : host;
  const url = new URL("http://localhost");
  url.hostname = name.includes(":") ? `[${name}]` : name;
  url.port = String(port);
  return url;
}

/** The lines printed for a first key. The connect link only when the UI is served. */
export function firstKeyMessage(key: string, host: string, port: number, uiServed: boolean): string[] {
  const lines = [`Reincarn8: your first API key (shown once, save it now): ${key}`];
  if (uiServed) {
    const link = browserOrigin(host, port);
    link.pathname = "/connect";
    link.hash = `key=${key}`;
    lines.push(`Open the UI already connected: ${link.href}`);
  }
  return lines;
}

/** Why the first key could not be checked or made, without anything from the database's answer but its message. */
export function describeFirstKeyError(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === "42P01") {
    return "Reincarn8: no first API key: the database has no api_keys table yet. Run the migrations (npm run db:migrate, or MIGRATE_ON_START=1) and restart, or create a key with npm run keys:create.";
  }
  return `Reincarn8: could not check for a first API key: ${describeError(error)}. Create one with npm run keys:create.`;
}
