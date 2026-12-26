import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

import { RateLimitedError } from "../../shared/errors";

/**
 * Passwords are hashed with scrypt, which Node has built in, so accounts add
 * no package. The parameters are one of OWASP's equivalent choices: 32 MB
 * and about a quarter of a second a hash. They are stored with each hash, so
 * a later version can raise them and still check the old ones.
 */
const COST = 2 ** 15;
const BLOCK_SIZE = 8;
const PARALLELIZATION = 3;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

/** Hashes that run at once: more would take all of Node's four worker threads, and memory. */
const MAX_RUNNING = 2;
/** Hashes that may wait for their turn, a few seconds' worth. */
const MAX_WAITING = 20;

let running = 0;
const waiting: Array<() => void> = [];

/** Runs `work` once fewer than MAX_RUNNING others do; a 429 when too many wait already. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) {
      throw new RateLimitedError("Too many people are signing in at once; retry in 5 s", 5);
    }
    // The one that finishes hands its place over, so `running` stays as it is.
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running += 1;
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next === undefined) {
      running -= 1;
    } else {
      next();
    }
  }
}

function derive(password: string, salt: Buffer, length: number, cost: number, blockSize: number, parallelization: number): Promise<Buffer> {
  return inTurn(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        scrypt(
          // One password, however a keyboard composes its accents.
          password.normalize("NFKC"),
          salt,
          length,
          { N: cost, r: blockSize, p: parallelization, maxmem: 256 * cost * blockSize },
          (error, key) => (error === null ? resolve(key) : reject(error)),
        );
      }),
  );
}

/** `scrypt$<N>$<r>$<p>$<salt>$<hash>`, salt and hash in base64url. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, HASH_BYTES, COST, BLOCK_SIZE, PARALLELIZATION);
  return ["scrypt", COST, BLOCK_SIZE, PARALLELIZATION, salt.toString("base64url"), hash.toString("base64url")].join("$");
}

const STORED = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = STORED.exec(stored);
  if (match === null) {
    throw new Error("A stored password hash has a format this version does not know");
  }
  const [cost, blockSize, parallelization] = match.slice(1, 4).map(Number);
  const expected = Buffer.from(match[5], "base64url");
  const actual = await derive(password, Buffer.from(match[4], "base64url"), expected.length, cost, blockSize, parallelization);
  return timingSafeEqual(actual, expected);
}

let unknownAccountHash: Promise<string> | undefined;

/**
 * For an email with no account: as much work as a real check, so that the
 * time an answer takes does not say which emails have one.
 */
export async function verifyAgainstNoAccount(password: string): Promise<false> {
  unknownAccountHash ??= hashPassword(randomBytes(SALT_BYTES).toString("base64url"));
  try {
    await verifyPassword(password, await unknownAccountHash);
  } catch (error) {
    unknownAccountHash = undefined;
    throw error;
  }
  return false;
}
