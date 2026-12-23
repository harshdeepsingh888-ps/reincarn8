import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";

import { createApp, type V1Deps } from "../src/app";
import { GZIP_MIN_BYTES } from "../src/middleware/gzip-responses";

const PROJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const OTHER_ID = "5bf92f3577b34da6a3ce929d0e0e4736";

/** A JSON answer of about `bytes`, in the shape of many spans. */
function large(bytes: number): { spans: Array<{ spanId: string; name: string }> } {
  const spans: Array<{ spanId: string; name: string }> = [];
  for (let index = 0; JSON.stringify(spans).length < bytes; index += 1) {
    spans.push({ spanId: index.toString(16).padStart(16, "0"), name: `tool read_file_${index % 17}` });
  }
  return { spans };
}

const BIG = large(GZIP_MIN_BYTES * 4);

/** An app whose services answer with BIG; the routes, auth and middleware are the real ones. */
async function startApp(t: TestContext): Promise<string> {
  const answer = async () => BIG;
  const v1 = {
    findProjectIdByApiKey: async () => PROJECT,
    ingestSpans: async () => ({ accepted: 0 }),
    listTraces: answer,
    getTraceDetail: answer,
    getTraceOutline: answer,
    getSpan: async () => null,
    getCassette: answer,
    getDiff: async () => ({ ok: true, diff: BIG }),
    ingestMaxBodyBytes: 1024 * 1024,
  } as unknown as V1Deps;
  const server = createApp({ v1 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  bytes: Buffer;
}

/** A request whose body is read as sent: fetch would decompress it. */
function get(url: string, headers: Record<string, string>, method = "GET"): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers: { Authorization: "Bearer at_test", ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, bytes: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end();
  });
}

const ROUTES = [
  ["the trace list", "/v1/traces"],
  ["a trace's outline", `/v1/traces/${TRACE_ID}?payloads=false`],
  ["a trace with payloads", `/v1/traces/${TRACE_ID}`],
  ["the cassette", `/v1/traces/${TRACE_ID}/cassette`],
  ["the diff", `/v1/diff?base=${TRACE_ID}&head=${OTHER_ID}`],
] as const;

test("a large answer is gzipped for a client that accepts gzip, and decompresses to exactly the identity body", async (t) => {
  const base = await startApp(t);
  for (const [name, path] of ROUTES) {
    const identity = await get(base + path, { "Accept-Encoding": "identity" });
    const gzipped = await get(base + path, { "Accept-Encoding": "gzip, deflate, br" });
    assert.equal(identity.status, 200, name);
    assert.equal(gzipped.status, 200, name);
    assert.equal(identity.headers["content-encoding"], undefined, name);
    assert.equal(gzipped.headers["content-encoding"], "gzip", name);
    assert.match(gzipped.headers["content-type"] ?? "", /^application\/json/, name);
    assert.match(identity.headers.vary ?? "", /Accept-Encoding/i, name);
    assert.match(gzipped.headers.vary ?? "", /Accept-Encoding/i, name);
    assert.equal(Number(gzipped.headers["content-length"]), gzipped.bytes.length, name);
    assert.ok(gzipped.bytes.length < identity.bytes.length / 4, `${name}: ${gzipped.bytes.length} of ${identity.bytes.length}`);
    assert.ok(gunzipSync(gzipped.bytes).equals(identity.bytes), name);
    assert.deepEqual(JSON.parse(identity.bytes.toString("utf8")), BIG, name);
    // The no-store header and the rest are unchanged.
    assert.equal(gzipped.headers["cache-control"], "no-store", name);
  }
});

test("without Accept-Encoding, or with gzip refused, the answer is not compressed: Python's urllib sends identity", async (t) => {
  const base = await startApp(t);
  const path = `${base}/v1/traces/${TRACE_ID}?payloads=false`;
  const cases: Array<Record<string, string>> = [{}, { "Accept-Encoding": "identity" }, { "Accept-Encoding": "gzip;q=0, identity" }, { "Accept-Encoding": "br" }];
  for (const headers of cases) {
    const response = await get(path, headers);
    assert.equal(response.headers["content-encoding"], undefined, JSON.stringify(headers));
    assert.deepEqual(JSON.parse(response.bytes.toString("utf8")), BIG, JSON.stringify(headers));
  }
});

test("a small answer, a HEAD request and an error go as they are, with Vary set", async (t) => {
  const base = await startApp(t);
  const accept = { "Accept-Encoding": "gzip" };

  const pricing = await get(`${base}/v1/pricing`, accept);
  assert.equal(pricing.status, 200);
  assert.equal(pricing.headers["content-encoding"], undefined);
  assert.match(pricing.headers.vary ?? "", /Accept-Encoding/i);
  assert.ok(pricing.bytes.length < GZIP_MIN_BYTES);
  JSON.parse(pricing.bytes.toString("utf8"));

  const head = await get(`${base}/v1/traces/${TRACE_ID}?payloads=false`, accept, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-encoding"], undefined);
  assert.equal(head.bytes.length, 0);

  const missing = await get(`${base}/v1/traces/not-a-trace`, accept);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers["content-encoding"], undefined);
  JSON.parse(missing.bytes.toString("utf8"));
});

test("fetch, which the TS SDK, the CLI and the viewer use, asks for gzip and reads the answer as JSON", async (t) => {
  const base = await startApp(t);
  const response = await fetch(`${base}/v1/traces/${TRACE_ID}/cassette`, { headers: { Authorization: "Bearer at_test" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-encoding"), "gzip");
  assert.deepEqual(JSON.parse(await response.text()), BIG);
});
