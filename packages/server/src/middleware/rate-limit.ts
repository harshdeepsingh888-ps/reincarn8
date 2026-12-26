import { isIP } from "node:net";

/**
 * Rate limits kept in this process's memory: no database, no new package.
 * Each limit is a token bucket per key (an address, or an API key's hash):
 * it holds up to `perMinute` requests, refills at perMinute / 60 a second,
 * and a request takes one. A burst up to the limit passes at once; after it,
 * requests pass at the refill rate, and a refused one learns how many
 * seconds until the next token, which is what Retry-After says. Both SDK
 * exporters wait at most 30 s on Retry-After, so a fixed one-minute window,
 * which can answer "retry in 59 s", would make them give up; a bucket says
 * "retry in 1 s" for every limit of 60 a minute or more.
 */

export interface RateLimitClock {
  /** Milliseconds; only differences are used. */
  now(): number;
}

export const systemClock: RateLimitClock = { now: () => Date.now() };

/** Entries a limiter keeps at most; see TokenBuckets.take for what happens past it. */
export const DEFAULT_MAX_ENTRIES = 10_000;

interface Bucket {
  tokens: number;
  updatedMs: number;
}

/** `charged` is the bucket the token came from: the key's own, or the shared overflow bucket. */
export type TakeResult = { ok: true; charged: string } | { ok: false; retryAfterSeconds: number };

/** Entries looked at, oldest first, for one that can go when the map is full. */
const EVICTION_SCAN = 8;

/** The key every request shares once the map is full of buckets still in use. */
const OVERFLOW_KEY = "\u0000overflow";

export class TokenBuckets {
  readonly perMinute: number;
  private readonly perMs: number;
  private readonly maxEntries: number;
  private readonly clock: RateLimitClock;
  /** In order of last use, oldest first. */
  private readonly buckets = new Map<string, Bucket>();

  constructor(perMinute: number, options: { maxEntries?: number; clock?: RateLimitClock } = {}) {
    if (!Number.isFinite(perMinute) || perMinute < 1) {
      throw new RangeError(`A rate limit must be at least 1 a minute; got ${perMinute}`);
    }
    this.perMinute = perMinute;
    this.perMs = perMinute / 60_000;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.clock = options.clock ?? systemClock;
  }

  /** Entries held now, the overflow bucket included. For tests. */
  get size(): number {
    return this.buckets.size;
  }

  /**
   * Takes a token for `key`. When the map is full and none of its oldest
   * entries is back to a full bucket (and so the same as no entry), the
   * request shares one overflow bucket with every other key that found no
   * room: an entry still counting a client's requests is never dropped, so
   * filling the map from many addresses frees none of them, and the
   * newcomers together get one client's limit.
   */
  take(key: string): TakeResult {
    const now = this.clock.now();
    const bucketKey = this.buckets.has(key) || this.makeRoom(now) ? key : OVERFLOW_KEY;
    const bucket = this.refill(this.buckets.get(bucketKey), now);
    // Delete and set again: the map stays in order of last use.
    this.buckets.delete(bucketKey);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(bucketKey, bucket);
      return { ok: true, charged: bucketKey };
    }
    this.buckets.set(bucketKey, bucket);
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - bucket.tokens) / this.perMs / 1000)) };
  }

  /**
   * Gives back a token, as for a request that turned out not to count.
   * `charged` is what take() returned, so a token taken from the overflow
   * bucket goes back there.
   */
  refund(charged: string): void {
    const bucket = this.buckets.get(charged);
    if (bucket !== undefined) {
      bucket.tokens = Math.min(this.perMinute, bucket.tokens + 1);
    }
  }

  private refill(bucket: Bucket | undefined, now: number): Bucket {
    if (bucket === undefined) {
      return { tokens: this.perMinute, updatedMs: now };
    }
    const elapsed = Math.max(0, now - bucket.updatedMs);
    return { tokens: Math.min(this.perMinute, bucket.tokens + elapsed * this.perMs), updatedMs: now };
  }

  /** Whether a new key fits, after dropping old entries whose bucket is full again. */
  private makeRoom(now: number): boolean {
    if (this.buckets.size < this.maxEntries) {
      return true;
    }
    let scanned = 0;
    for (const [key, bucket] of this.buckets) {
      if (scanned >= EVICTION_SCAN) {
        break;
      }
      scanned += 1;
      if (key !== OVERFLOW_KEY && this.refill(bucket, now).tokens >= this.perMinute) {
        this.buckets.delete(key);
        return true;
      }
    }
    return false;
  }
}

/**
 * Keys remembered for a while, at most `maxEntries` of them, the oldest
 * dropped first: the hashes of API keys that worked recently.
 */
export class RecentSet {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly clock: RateLimitClock;
  /** Key to expiry, in order of last use. */
  private readonly entries = new Map<string, number>();

  constructor(ttlMs: number, options: { maxEntries?: number; clock?: RateLimitClock } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.clock = options.clock ?? systemClock;
  }

  has(key: string): boolean {
    const expires = this.entries.get(key);
    if (expires === undefined) {
      return false;
    }
    if (expires <= this.clock.now()) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  add(key: string): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done !== true) {
        this.entries.delete(oldest.value);
      }
    }
    this.entries.set(key, this.clock.now() + this.ttlMs);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}

/** The eight 16-bit groups of an IPv6 address, or null. */
function ipv6Groups(address: string): number[] | null {
  let text = address;
  // An embedded IPv4 address in the last 32 bits becomes two groups.
  const v4 = /:(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4 !== null) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = `${text.slice(0, v4.index + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) {
    return null;
  }
  const parse = (part: string): number[] => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 && missing < 1) {
    return null;
  }
  const groups = halves.length === 2 ? [...head, ...Array<number>(missing).fill(0), ...rest] : head;
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : null;
}

/**
 * The key an address is limited under. An IPv4 address, IPv4-mapped IPv6
 * included, is itself. An IPv6 address counts by its /64: one machine or
 * network usually holds a whole /64, and could otherwise take a new
 * address for every request.
 */
export function addressKey(address: string | undefined): string {
  if (address === undefined || address === "") {
    return "unknown";
  }
  const zoneless = address.replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(zoneless);
  if (mapped !== null) {
    return mapped[1];
  }
  if (isIP(zoneless) !== 6) {
    return zoneless;
  }
  const groups = ipv6Groups(zoneless);
  if (groups === null) {
    return zoneless;
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}
