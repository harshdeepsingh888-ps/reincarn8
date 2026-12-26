import { createHash, randomBytes } from "node:crypto";

/**
 * The secrets a person's browser holds: a session's cookie, and the part of
 * a setup or reset link after its #. Each is 32 random bytes in base64url,
 * and only its SHA-256 is stored. A fast hash is enough for the reason it is
 * for API keys (modules/auth/api-keys.ts): there is nothing to guess.
 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface NewToken {
  token: string;
  tokenHash: string;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createToken(): NewToken {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}

/** Spares the database a lookup for what cannot be a token. */
export function isWellFormedToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}
