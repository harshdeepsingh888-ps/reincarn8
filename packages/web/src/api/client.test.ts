import { describe, expect, test } from "vitest";

import { fakeFetch, jsonResponse, TEST_BASE_URL, TEST_KEY } from "../test/helpers";
import { exampleOutline } from "../test/spans";
import { ApiError, createApiClient, createSharedRunClient, normalizeBaseUrl } from "./client";

const PAGE = { traces: [], nextCursor: null };

function client(handlers: Parameters<typeof fakeFetch>[0]) {
  const fetchImpl = fakeFetch(handlers);
  return { api: createApiClient({ baseUrl: TEST_BASE_URL, apiKey: TEST_KEY }, fetchImpl), fetchImpl };
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected the request to fail");
}

describe("the API client", () => {
  test("sends the key only in the Authorization header", async () => {
    const { api, fetchImpl } = client({ "/v1/traces": () => jsonResponse(PAGE) });

    await api.listTraces({ limit: 1 });

    const [call] = fetchImpl.calls;
    expect(call?.url.href).toBe(`${TEST_BASE_URL}/v1/traces?limit=1`);
    expect(call?.url.href).not.toContain(TEST_KEY);
    expect(new Headers(call?.init.headers).get("authorization")).toBe(`Bearer ${TEST_KEY}`);
    expect(call?.init.credentials).toBe("omit");
    expect(call?.init.referrerPolicy).toBe("no-referrer");
  });

  test("for a signed-in person, sends the project and the page's cookie, and no key", async () => {
    const fetchImpl = fakeFetch({ "/v1/traces": () => jsonResponse(PAGE) });
    const api = createApiClient({ baseUrl: TEST_BASE_URL, projectId: "p1" }, fetchImpl);

    await api.listTraces({ limit: 1 });

    const [call] = fetchImpl.calls;
    expect(new Headers(call?.init.headers).get("x-reincarn8-project")).toBe("p1");
    expect(new Headers(call?.init.headers).has("authorization")).toBe(false);
    expect(call?.init.credentials).toBe("same-origin");
    // Two projects of one server share no cached answer.
    expect(createApiClient({ baseUrl: TEST_BASE_URL, projectId: "p2" }, fetchImpl).scope).not.toBe(api.scope);
  });

  test("for a shared link, reads that one run, as nobody", async () => {
    const outline = exampleOutline();
    const fetchImpl = fakeFetch({ "/api/shared/t1": () => jsonResponse(outline) });
    const api = createSharedRunClient(TEST_BASE_URL, "t1", fetchImpl);

    expect(await api.getTraceOutline("whichever")).toEqual(outline);

    const [call] = fetchImpl.calls;
    expect(new Headers(call?.init.headers).has("authorization")).toBe(false);
    expect(new Headers(call?.init.headers).has("x-reincarn8-project")).toBe(false);
    expect(call?.init.credentials).toBe("omit");
    // There is nothing else to read, so nothing else is asked for.
    expect((await failure(api.listTraces({}))).kind).toBe("not_found");
    expect((await failure(api.getDiff("a", "b"))).kind).toBe("not_found");
    expect((await failure(api.getPricing())).kind).toBe("not_found");
    expect(fetchImpl.calls).toHaveLength(1);
    // Two links share no cached answer.
    expect(createSharedRunClient(TEST_BASE_URL, "t2", fetchImpl).scope).not.toBe(api.scope);
  });

  test("a 401 is an unauthorized error that does not repeat the key", async () => {
    const { api } = client({
      "/v1/traces": () =>
        jsonResponse({ error: { code: "UNAUTHORIZED", message: "Invalid API key" } }, 401),
    });

    const error = await failure(api.listTraces({}));

    expect(error.kind).toBe("unauthorized");
    expect(error.status).toBe(401);
    expect(error.message).not.toContain(TEST_KEY);
  });

  test("a 404 is not_found and carries the server's message", async () => {
    const { api } = client({
      [`/v1/traces/${"a".repeat(32)}`]: () =>
        jsonResponse({ error: { code: "NOT_FOUND", message: `Trace not found: ${"a".repeat(32)}` } }, 404),
    });

    const error = await failure(api.getTraceOutline("a".repeat(32)));

    expect(error.kind).toBe("not_found");
    expect(error.message).toBe(`Trace not found: ${"a".repeat(32)}`);
  });

  test("no response at all is a network error that names the server but not the key", async () => {
    const api = createApiClient({ baseUrl: TEST_BASE_URL, apiKey: TEST_KEY }, () =>
      Promise.reject(new TypeError("Failed to fetch")),
    );

    const error = await failure(api.listTraces({}));

    expect(error.kind).toBe("network");
    expect(error.status).toBeNull();
    expect(error.message).toContain(TEST_BASE_URL);
    expect(error.message).not.toContain(TEST_KEY);
  });

  test("an aborted request rethrows the abort instead of reporting the server down", async () => {
    const controller = new AbortController();
    const abort = new DOMException("aborted", "AbortError");
    const api = createApiClient({ baseUrl: TEST_BASE_URL, apiKey: TEST_KEY }, () => {
      controller.abort();
      return Promise.reject(abort);
    });

    await expect(api.listTraces({}, controller.signal)).rejects.toBe(abort);
  });

  test("other statuses are http errors with the status and the server's message", async () => {
    const { api } = client({
      "/v1/traces": () =>
        jsonResponse({ error: { code: "VALIDATION_ERROR", message: "limit must be an integer" } }, 400),
    });

    const error = await failure(api.listTraces({}));

    expect(error.kind).toBe("http");
    expect(error.status).toBe(400);
    expect(error.message).toBe("The server answered HTTP 400: limit must be an integer");
  });

  test("an error status without a JSON body still says which it was, and when the server may only be starting", async () => {
    for (const [status, message] of [
      [500, "The server answered HTTP 500."],
      [502, "The server answered HTTP 502: it may still be starting, so try again in a minute."],
      [503, "The server answered HTTP 503: it may still be starting, so try again in a minute."],
      [504, "The server answered HTTP 504: it may still be starting, so try again in a minute."],
    ] as const) {
      const { api } = client({ "/v1/traces": () => new Response("<h1>oops</h1>", { status }) });

      const error = await failure(api.listTraces({}));

      expect(error.kind).toBe("http");
      expect(error.message).toBe(message);
    }
  });

  test("a 200 that is not JSON, or not this API's JSON, is invalid_response", async () => {
    const html = client({ "/v1/traces": () => new Response("<!doctype html><html></html>") });
    const otherJson = client({ "/v1/traces": () => jsonResponse({ hello: "world" }) });

    expect((await failure(html.api.listTraces({}))).kind).toBe("invalid_response");
    expect((await failure(otherJson.api.listTraces({}))).kind).toBe("invalid_response");
  });

  test("list parameters are sent only when set, with q trimmed", async () => {
    const { api, fetchImpl } = client({ "/v1/traces": () => jsonResponse(PAGE) });

    await api.listTraces({ limit: 50, cursor: "abc", status: "error", q: "  weather " });
    await api.listTraces({ cursor: null, status: null, q: "   " });

    expect(fetchImpl.calls.map((call) => call.url.search)).toEqual([
      "?limit=50&cursor=abc&status=error&q=weather",
      "",
    ]);
  });

  test("a trace is fetched without payloads, and a span by its own endpoint", async () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const span = { spanId: "00f067aa0ba902b7", attributes: {} };
    const { api, fetchImpl } = client({
      [`/v1/traces/${traceId}`]: () =>
        jsonResponse({ trace: { traceId }, spans: [], orphans: [] }),
      [`/v1/traces/${traceId}/spans/00f067aa0ba902b7`]: () => jsonResponse({ span }),
    });

    await api.getTraceOutline(traceId);
    expect(await api.getSpan(traceId, "00f067aa0ba902b7")).toEqual(span);
    expect(fetchImpl.calls[0]?.url.search).toBe("?payloads=false");
  });

  test("the pricing info is checked: booleans, and dates as YYYY-MM-DD", async () => {
    const pricing = { estimating: true, tableDate: "2026-12-14", overridesTableDate: "2027-01-05" };
    expect(await client({ "/v1/pricing": () => jsonResponse(pricing) }).api.getPricing()).toEqual(pricing);
    for (const bad of [
      { ...pricing, estimating: "yes" },
      { ...pricing, tableDate: "14 Dec 2026" },
      { ...pricing, overridesTableDate: undefined },
    ]) {
      const { api } = client({ "/v1/pricing": () => jsonResponse(bad) });
      expect((await failure(api.getPricing())).kind).toBe("invalid_response");
    }
  });
});

describe("normalizeBaseUrl", () => {
  test.each([
    ["http://localhost:4000", "http://localhost:4000"],
    ["  http://localhost:4000/ ", "http://localhost:4000"],
    ["https://example.com/reincarn8//", "https://example.com/reincarn8"],
    ["HTTP://LOCALHOST:4000", "http://localhost:4000"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeBaseUrl(input)).toBe(expected);
  });

  test.each([
    "",
    "localhost:4000",
    "ftp://example.com",
    "javascript:alert(1)",
    "http://example.com/?key=1",
    "http://example.com/#x",
    "http://user:pass@example.com",
  ])("%s is rejected", (input) => {
    expect(normalizeBaseUrl(input)).toBeNull();
  });
});
