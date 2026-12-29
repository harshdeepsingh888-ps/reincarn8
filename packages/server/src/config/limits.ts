/** 5 MiB: room for a batch of spans carrying full LLM prompts and responses. */
export const DEFAULT_INGEST_MAX_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Reads INGEST_MAX_BODY_BYTES. A bad value stops the server at startup
 * rather than silently falling back to the default.
 */
export function parseIngestMaxBodyBytes(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_INGEST_MAX_BODY_BYTES;
  }

  const bytes = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(bytes) || bytes < 1) {
    throw new Error(`Invalid INGEST_MAX_BODY_BYTES value: ${value} (expected a positive integer)`);
  }

  return bytes;
}

/** The most a workspace can record and keep. Null for no limit, as on a server that sets none. */
export interface WorkspaceLimits {
  /** In a calendar month, UTC. */
  steps: number | null;
  /** Kept at a time. */
  bytes: number | null;
}

/** One of 1,000,000 bytes, as the viewer shows them. */
const MB = 1_000_000;

/** A whole number from 1, or null when the setting is not there. A bad value throws, as every setting's does. */
function parseCount(env: NodeJS.ProcessEnv, name: string): number | null {
  const text = env[name]?.trim() ?? "";
  if (text === "") {
    return null;
  }
  const count = Number(text);
  if (!/^\d+$/.test(text) || count < 1 || count > 1_000_000_000) {
    throw new Error(`Invalid ${name} value: ${env[name]} (expected a whole number from 1 to 1000000000; leave it out for no limit)`);
  }
  return count;
}

/** Reads a number of MB, as bytes. */
function parseMegabytes(env: NodeJS.ProcessEnv, name: string): number | null {
  const megabytes = parseCount(env, name);
  return megabytes === null ? null : megabytes * MB;
}

/** Reads REINCARN8_WORKSPACE_STEPS_PER_MONTH and REINCARN8_WORKSPACE_STORAGE_MB. */
export function parseWorkspaceLimits(env: NodeJS.ProcessEnv): WorkspaceLimits {
  return {
    steps: parseCount(env, "REINCARN8_WORKSPACE_STEPS_PER_MONTH"),
    bytes: parseMegabytes(env, "REINCARN8_WORKSPACE_STORAGE_MB"),
  };
}

/** Reads REINCARN8_STORAGE_MB: the bytes that all workspaces together can keep. */
export function parseServerStorage(env: NodeJS.ProcessEnv): number | null {
  return parseMegabytes(env, "REINCARN8_STORAGE_MB");
}

/** The most workspaces one person can own, where the setting is not there. */
export const DEFAULT_WORKSPACES_PER_PERSON = 10;

/** Reads REINCARN8_WORKSPACES_PER_PERSON. */
export function parseWorkspacesPerPerson(env: NodeJS.ProcessEnv): number {
  return parseCount(env, "REINCARN8_WORKSPACES_PER_PERSON") ?? DEFAULT_WORKSPACES_PER_PERSON;
}
