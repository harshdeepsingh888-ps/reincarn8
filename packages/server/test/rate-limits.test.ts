import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { createExporter } from "../../sdk/src/exporter";
import type { ExportedSpan } from "../../sdk/src/types";
import { createApp, type AppDeps, type V1Deps } from "../src/app";
import { parseCorsOrigins, parseIngestRateLimit, parseRateLimitSetting, parseTrustProxy } from "../src/config/security-settings";
import { addressKey, RecentSet, TokenBuckets } from "../src/middleware/rate-limit";
import { NotFoundError } from "../src/shared/errors";
import { isHeavyRead } from "../src/middleware/request-limits";

const PROJECT = "3f0f4c9e-6f5d-4d7e-9a51-0f4f6f9f2a10";
const KEY = `at_${"a".repeat(43)}`;
const OTHER_KEY = `at_${"b".repeat(43)}`;
const WRONG_KEY = `at_${"z".repeat(43)}`;

class FakeClock {
  ms = 1_000_000;
  now(): number {
    return this.ms;
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** A 404, so a route these tests only count requests to logs nothing. */
const unused = (): never => {
  throw new NotFoundError("not used in this test");
};

interface Harness {
  url: string;
  lookups: () => number;
  ingested: () => number;
  valid: Set<string>;
  clock: FakeClock;
}

async function start(t: TestContext, deps: Omit<AppDeps, "v1"> = {}, ingestedSpans?: { count: number }): Promise<Harness> {
  const valid = new Set([KEY, OTHER_KEY]);
  let lookups = 0;
  const counter = ingestedSpans ?? { count: 0 };
  const clock = new FakeClock();
  const v1: V1Deps = {
    findProjectIdByApiKey: async (key: string) => {
      lookups += 1;
      return valid.has(key) ? PROJECT : null;
    },
    ingestSpans: async (_projectId: string, spans: readonly unknown[]) => {
      counter.count += spans.length;
      return { accepted: spans.length };
    },
    listTraces: async () => ({ traces: [], nextCursor: null }),
    getTraceDetail: unused,
    getTraceOutline: unused,
    getSpan: unused,
    getCassette: unused,
    getDiff: unused,
    pricing: { estimateCosts: false, source: null },
    ingestMaxBodyBytes: 1_000_000,
  } as unknown as V1Deps;
  const app = createApp({
    v1,
    ...deps,
    rateLimits: deps.rateLimits === undefined ? undefined : { clock, ...deps.rateLimits },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    lookups: () => lookups,
    ingested: () => counter.count,
    valid,
    clock,
  };
}

function get(url: string, key?: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { headers: { ...headers, ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }) } });
}

async function repeat(times: number, send: () => Promise<Response>): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i += 1) {
    const response = await send();
    await response.arrayBuffer();
    statuses.push(response.status);
  }
  return statuses;
}

const hex = (n: number, width: number): string => n.toString(16).padStart(width, "0");

function exportedSpan(i: number): ExportedSpan {
  return {
    traceId: hex(i + 1, 32),
    spanId: hex(i + 1, 16),
    name: "plan",
    kind: "agent",
    status: "ok",
    startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-01-01T00:00:01.000Z",
    sequence: 0,
  };
}

function spansBody(i: number): string {
  const { sequence: _sequence, ...span } = exportedSpan(i);
  return JSON.stringify({ spans: [span] });
}

// --- the buckets ---------------------------------------------------------

test("a bucket passes a burst up to its limit, then one request per refill, and says when to retry", () => {
  const clock = new FakeClock();
  const buckets = new TokenBuckets(60, { clock });
  for (let i = 0; i < 60; i += 1) {
    assert.deepEqual(buckets.take("a"), { ok: true });
  }
  assert.deepEqual(buckets.take("a"), { ok: false, retryAfterSeconds: 1 });
  assert.deepEqual(buckets.take("b"), { ok: true }, "another key has its own bucket");
  clock.advance(1000);
  assert.deepEqual(buckets.take("a"), { ok: true });
  assert.equal(buckets.take("a").ok, false);
});

test("Retry-After is the wait for the next token: 2 s at 30 a minute, never 0", () => {
  const clock = new FakeClock();
  const buckets = new TokenBuckets(30, { clock });
  for (let i = 0; i < 30; i += 1) {
    buckets.take("a");
  }
  assert.deepEqual(buckets.take("a"), { ok: false, retryAfterSeconds: 2 });
  clock.advance(1900);
  assert.deepEqual(buckets.take("a"), { ok: false, retryAfterSeconds: 1 });
  clock.advance(100);
  assert.deepEqual(buckets.take("a"), { ok: true });
});

test("a full map drops only buckets that are full again; newcomers share one overflow bucket, and limited keys stay limited", () => {
  const clock = new FakeClock();
  const buckets = new TokenBuckets(2, { clock, maxEntries: 3 });
  for (const key of ["a", "b", "c"]) {
    buckets.take(key);
    buckets.take(key);
  }
  assert.equal(buckets.take("a").ok, false);
  // No room: d and e share the overflow bucket's 2 tokens.
  assert.equal(buckets.take("d").ok, true);
  assert.equal(buckets.take("e").ok, true);
  assert.equal(buckets.take("f").ok, false);
  assert.equal(buckets.take("a").ok, false, "a's empty bucket was not dropped to make room");
  assert.ok(buckets.size <= 4);
  // A minute on, every bucket is full again, so old entries make room.
  clock.advance(60_000);
  assert.equal(buckets.take("g").ok, true);
  assert.ok(buckets.size <= 4);
});

test("a refund gives back the token, up to the limit", () => {
  const buckets = new TokenBuckets(1, { clock: new FakeClock() });
  assert.equal(buckets.take("a").ok, true);
  buckets.refund("a");
  assert.equal(buckets.take("a").ok, true);
  assert.equal(buckets.take("a").ok, false);
});

test("recent keys expire after their time and the oldest goes first when full", () => {
  const clock = new FakeClock();
  const recent = new RecentSet(1000, { clock, maxEntries: 2 });
  recent.add("a");
  recent.add("b");
  recent.add("c");
  assert.equal(recent.has("a"), false);
  assert.equal(recent.has("b"), true);
  clock.advance(1000);
  assert.equal(recent.has("c"), false);
});

test("addresses: IPv4 as is, IPv4-mapped as IPv4, IPv6 by its /64", () => {
  assert.equal(addressKey("203.0.113.9"), "203.0.113.9");
  assert.equal(addressKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(addressKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8:1:2::9"), "2001:db8:1:2::/64");
  assert.equal(addressKey("2001:db8:1:2:aaaa::1%eth0"), "2001:db8:1:2::/64");
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey("64:ff9b::192.0.2.33"), "64:ff9b:0:0::/64");
  assert.equal(addressKey(undefined), "unknown");
});

test("the expensive reads: diffs, cassettes and whole traces unless payloads=false", () => {
  const read = (method: string, path: string, query: Record<string, string> = {}) => isHeavyRead({ method, path, query });
  assert.equal(read("GET", "/diff"), true);
  assert.equal(read("GET", "/traces/abc/cassette"), true);
  assert.equal(read("GET", "/traces/abc"), true);
  assert.equal(read("GET", "/traces/abc", { payloads: "true" }), true);
  assert.equal(read("GET", "/traces/abc", { payloads: "false" }), false);
  assert.equal(read("GET", "/traces/abc/spans/def"), false);
  assert.equal(read("GET", "/traces"), false);
  assert.equal(read("GET", "/pricing"), false);
  assert.equal(read("POST", "/spans"), false);
});

// --- the settings ----------------------------------------------------------

test("REINCARN8_RATE_LIMIT is on unless off; anything else stops the server", () => {
  assert.equal(parseRateLimitSetting(undefined), true);
  assert.equal(parseRateLimitSetting(" "), true);
  assert.equal(parseRateLimitSetting("on"), true);
  assert.equal(parseRateLimitSetting("OFF"), false);
  assert.throws(() => parseRateLimitSetting("no"), /REINCARN8_RATE_LIMIT.*on or off/);
});

test("REINCARN8_INGEST_RATE_LIMIT is a whole number of at least 1, 1200 by default", () => {
  assert.equal(parseIngestRateLimit(undefined), 1200);
  assert.equal(parseIngestRateLimit("5000"), 5000);
  for (const bad of ["0", "-1", "1.5", "lots"]) {
    assert.throws(() => parseIngestRateLimit(bad), /REINCARN8_INGEST_RATE_LIMIT/, bad);
  }
});

test("REINCARN8_TRUST_PROXY is a number of proxies; true is refused, as it would trust what the client writes", () => {
  assert.equal(parseTrustProxy(undefined), 0);
  assert.equal(parseTrustProxy("off"), 0);
  assert.equal(parseTrustProxy("1"), 1);
  assert.throws(() => parseTrustProxy("true"), /number of reverse proxies.*client writes itself/);
  assert.throws(() => parseTrustProxy("loopback"), /REINCARN8_TRUST_PROXY/);
  assert.throws(() => parseTrustProxy("11"), /0 to 10/);
});

test("REINCARN8_CORS_ORIGINS: unset is none, * is any, a list must be exact origins", () => {
  assert.equal(parseCorsOrigins(undefined), undefined);
  assert.equal(parseCorsOrigins("*"), "*");
  assert.deepEqual(parseCorsOrigins("https://a.example.com, http://localhost:5173"), [
    "https://a.example.com",
    "http://localhost:5173",
  ]);
  assert.throws(() => parseCorsOrigins("https://a.example.com/"), /did you mean https:\/\/a\.example\.com\?/);
  assert.throws(() => parseCorsOrigins("a.example.com"), /REINCARN8_CORS_ORIGINS/);
  assert.throws(() => parseCorsOrigins(","), /REINCARN8_CORS_ORIGINS/);
});

// --- wrong or missing keys -------------------------------------------------

test("after 30 wrong or missing keys a minute from one address, the next is a 429 with Retry-After, before any lookup", async (t) => {
  const h = await start(t, { rateLimits: {} });
  const statuses = await repeat(20, () => get(`${h.url}/v1/traces`, WRONG_KEY));
  statuses.push(...(await repeat(10, () => get(`${h.url}/v1/traces`))));
  assert.deepEqual(statuses, Array<number>(30).fill(401));
  assert.equal(h.lookups(), 20, "a missing key is never looked up");

  const response = await get(`${h.url}/v1/traces`, WRONG_KEY);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "2");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = (await response.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "RATE_LIMITED");
  assert.match(body.error.message, /wrong or missing API key from this address \(the limit is 30 a minute\); retry in 2 s/);
  assert.equal(h.lookups(), 20, "the 429 came before the database");

  h.clock.advance(2000);
  assert.equal((await get(`${h.url}/v1/traces`, WRONG_KEY)).status, 401, "a token refilled");
});

test("a valid key never uses up the address's failures, and a key that worked lately passes a limited address, looked up each time", async (t) => {
  const h = await start(t, { rateLimits: {} });
  assert.deepEqual(await repeat(40, () => get(`${h.url}/v1/traces`, KEY)), Array<number>(40).fill(200));
  await repeat(30, () => get(`${h.url}/v1/traces`, WRONG_KEY));
  assert.equal((await get(`${h.url}/v1/traces`, WRONG_KEY)).status, 429);
  assert.equal((await get(`${h.url}/v1/traces`, OTHER_KEY)).status, 429, "a key not seen lately waits like any other");

  const before = h.lookups();
  assert.equal((await get(`${h.url}/v1/traces`, KEY)).status, 200);
  assert.equal(h.lookups(), before + 1, "still looked up");

  // Revoked: refused at once, and from then on it counts as a failure.
  h.valid.delete(KEY);
  assert.equal((await get(`${h.url}/v1/traces`, KEY)).status, 401);
  assert.equal((await get(`${h.url}/v1/traces`, KEY)).status, 429);

  // Ten minutes on, a key is no longer remembered.
  h.valid.add(KEY);
  h.clock.advance(60_000);
  assert.equal((await get(`${h.url}/v1/traces`, OTHER_KEY)).status, 200);
  h.clock.advance(10 * 60_000);
  await repeat(30, () => get(`${h.url}/v1/traces`, WRONG_KEY));
  assert.equal((await get(`${h.url}/v1/traces`, OTHER_KEY)).status, 429);
});

test("X-Forwarded-For counts for nothing without REINCARN8_TRUST_PROXY", async (t) => {
  const h = await start(t, { rateLimits: {} });
  let n = 0;
  const statuses = await repeat(31, () => get(`${h.url}/v1/traces`, WRONG_KEY, { "X-Forwarded-For": `198.51.100.${(n += 1)}` }));
  assert.equal(statuses.at(-1), 429);
});

test("with REINCARN8_TRUST_PROXY=1, the address the proxy adds last counts, not one the client wrote before it", async (t) => {
  const h = await start(t, { rateLimits: {}, trustProxyHops: 1 });
  const from = (client: string, forged = "192.0.2.1") => () =>
    get(`${h.url}/v1/traces`, WRONG_KEY, { "X-Forwarded-For": `${forged}, ${client}` });
  assert.equal((await repeat(31, from("198.51.100.7"))).at(-1), 429);
  assert.equal((await repeat(1, from("198.51.100.8"))).at(-1), 401, "another client behind the proxy");
  let n = 0;
  const forging = await repeat(5, () => from("198.51.100.7", `192.0.2.${(n += 1)}`)());
  assert.deepEqual(forging, Array<number>(5).fill(429), "a forged first address changes nothing");
});

test("OTLP: a wrong key past the limit is a google.rpc.Status with code 8, in JSON or protobuf", async (t) => {
  const h = await start(t, { rateLimits: { wrongKeyPerMinute: 1 } });
  const post = (type: string) =>
    fetch(`${h.url}/otlp/v1/traces`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WRONG_KEY}`, "Content-Type": type },
      body: type === "application/json" ? "{}" : new Uint8Array(),
    });
  assert.equal((await post("application/json")).status, 401);
  const json = await post("application/json");
  assert.equal(json.status, 429);
  assert.equal(json.headers.get("retry-after"), "60");
  const body = (await json.json()) as { code: number; message: string };
  assert.equal(body.code, 8);
  assert.match(body.message, /wrong or missing API key/);

  const protobuf = await post("application/x-protobuf");
  assert.equal(protobuf.status, 429);
  assert.equal(protobuf.headers.get("content-type"), "application/x-protobuf");
  assert.equal(protobuf.headers.get("retry-after"), "60");
  // google.rpc.Status: field 1 (code) is 8, then field 2 (message).
  assert.deepEqual([...Buffer.from(await protobuf.arrayBuffer()).subarray(0, 3)], [0x08, 8, 0x12]);
});

// --- per key ------------------------------------------------------------------

test("per key: /v1/spans and /otlp/v1/traces share one ingest limit; the 429 says which, before the body is read", async (t) => {
  const h = await start(t, { rateLimits: { ingestPerMinute: 3 } });
  const spans = (i: number) =>
    fetch(`${h.url}/v1/spans`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: spansBody(i),
    });
  const otlp = () =>
    fetch(`${h.url}/otlp/v1/traces`, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: "{}",
    });
  assert.deepEqual(await repeat(2, () => spans(0)), [200, 200]);
  assert.equal((await otlp()).status, 200);
  const limited = await otlp();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "20");
  assert.equal(((await limited.json()) as { code: number }).code, 8);
  const v1 = await spans(1);
  assert.equal(v1.status, 429);
  assert.match(
    ((await v1.json()) as { error: { message: string } }).error.message,
    /more than 3 span exports \(POST \/v1\/spans and \/otlp\/v1\/traces together\) a minute; retry in 20 s/,
  );
  // Another key has its own limit; reads have theirs.
  assert.equal((await get(`${h.url}/v1/traces`, KEY)).status, 200);
  const other = await fetch(`${h.url}/v1/spans`, {
    method: "POST",
    headers: { Authorization: `Bearer ${OTHER_KEY}`, "Content-Type": "application/json" },
    body: spansBody(2),
  });
  assert.notEqual(other.status, 429);
});

test("per key: the expensive reads have their own limit, and the other GETs theirs", async (t) => {
  const h = await start(t, { rateLimits: { heavyPerMinute: 2, readPerMinute: 3 } });
  const status = async (path: string) => {
    const response = await get(`${h.url}/v1${path}`, KEY);
    await response.arrayBuffer();
    return response.status;
  };
  // Not 429 (the fakes answer 404): each counts against the heavy limit.
  assert.notEqual(await status("/diff?base=a&head=b"), 429);
  assert.notEqual(await status(`/traces/${hex(1, 32)}/cassette`), 429);
  assert.equal(await status(`/traces/${hex(1, 32)}`), 429);
  assert.notEqual(await status(`/traces/${hex(1, 32)}?payloads=false`), 429, "a trace without payloads is a light read");
  assert.equal(await status("/traces"), 200);
  assert.equal(await status("/traces"), 200);
  assert.equal(await status("/traces"), 429);
});

test("with no rate limits (REINCARN8_RATE_LIMIT=off), nothing is ever 429", async (t) => {
  const h = await start(t);
  const statuses = await repeat(40, () => get(`${h.url}/v1/traces`, WRONG_KEY));
  assert.ok(statuses.every((status) => status === 401));
});

test("the SDK's exporter loses no span to the ingest limit: it waits out each 429's Retry-After", async (t) => {
  const counter = { count: 0 };
  // The real clock: 60 a minute refills a token a second, so Retry-After is 1 s.
  const app = createApp({
    v1: {
      findProjectIdByApiKey: async (key: string) => (key === KEY ? PROJECT : null),
      ingestSpans: async (_projectId: string, spans: readonly unknown[]) => {
        counter.count += spans.length;
        return { accepted: spans.length };
      },
      ingestMaxBodyBytes: 1_000_000,
    } as unknown as V1Deps,
    rateLimits: { ingestPerMinute: 60 },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const problems: string[] = [];
  let limited = 0;
  const exporter = createExporter(
    {
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/spans`,
      apiKey: KEY,
      maxQueueSize: 1000,
      maxBatchSize: 1,
      maxBatchBytes: 1_000_000,
      flushIntervalMs: 60_000,
    },
    {
      fetch: async (url, init) => {
        const response = await fetch(url, init as RequestInit);
        if (response.status === 429) {
          limited += 1;
        }
        return response;
      },
      clock: { now: () => Date.now(), setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) },
      report: (type, message) => problems.push(`${type}: ${message}`),
      random: () => 0,
      onBeforeExit: () => () => undefined,
    },
  );
  // A burst of 63 one-span batches: 60 pass at once, the last 3 a second apart.
  for (let i = 0; i < 63; i += 1) {
    exporter.enqueue(exportedSpan(i));
  }
  assert.equal(await exporter.flush(20_000), true);
  await exporter.shutdown?.(1000);
  assert.deepEqual(problems, []);
  assert.equal(counter.count, 63);
  assert.ok(limited >= 3, `the limit was reached (${limited} 429s)`);
});

// --- /healthz -----------------------------------------------------------------

test("/healthz: a flood shares one ping a second, and is never refused", async (t) => {
  let pings = 0;
  const clock = new FakeClock();
  const h = await start(t, {
    rateLimits: {},
    health: {
      ping: async () => {
        pings += 1;
      },
      clock,
    },
  });
  const statuses = await Promise.all(Array.from({ length: 50 }, () => get(`${h.url}/healthz`).then((r) => r.status)));
  assert.deepEqual(statuses, Array<number>(50).fill(200));
  assert.equal(pings, 1);
  clock.advance(999);
  await get(`${h.url}/healthz`);
  assert.equal(pings, 1);
  clock.advance(1);
  await get(`${h.url}/healthz`);
  assert.equal(pings, 2);
});

test("/healthz: a ping that hangs holds callers only until its timeout, and the next second tries again", async (t) => {
  let pings = 0;
  let answer = false;
  const clock = new FakeClock();
  const h = await start(t, {
    health: {
      ping: () => {
        pings += 1;
        return answer ? Promise.resolve() : new Promise<void>(() => undefined);
      },
      timeoutMs: 50,
      clock,
    },
  });
  assert.equal((await get(`${h.url}/healthz`)).status, 503);
  answer = true;
  assert.equal((await get(`${h.url}/healthz`)).status, 503, "the same second shares the failed check");
  clock.advance(1000);
  assert.equal((await get(`${h.url}/healthz`)).status, 200);
  assert.equal(pings, 2);
});

// --- CORS ---------------------------------------------------------------------

test("CORS: by default no other origin may read an answer; a listed origin may, and * lets any", async (t) => {
  const origin = { Origin: "https://elsewhere.example.com" };
  const none = await start(t);
  const plain = await get(`${none.url}/v1/traces`, KEY, origin);
  assert.equal(plain.headers.get("access-control-allow-origin"), null);
  const preflight = await fetch(`${none.url}/v1/traces`, {
    method: "OPTIONS",
    headers: { ...origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" },
  });
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);

  const listed = await start(t, { corsOrigins: ["https://elsewhere.example.com"] });
  const allowed = await get(`${listed.url}/v1/traces`, KEY, origin);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://elsewhere.example.com");
  const refused = await get(`${listed.url}/v1/traces`, KEY, { Origin: "https://other.example.com" });
  assert.equal(refused.headers.get("access-control-allow-origin"), null);

  const any = await start(t, { corsOrigins: "*" });
  assert.equal((await get(`${any.url}/v1/traces`, KEY, origin)).headers.get("access-control-allow-origin"), "*");
});
