import { describe, expect, it, vi } from "vitest";

import { createApiClient } from "../api/client";
import { BASE_ID, COST_ID, demoFixture, REPLAY_ID } from "../test/fixtures/demo-data";
import { createDemoFetch } from "./demo-fetch";
import { DEMO_SERVER_URL } from "./demo-links";

const get = (fetchImpl: ReturnType<typeof createDemoFetch>, path: string) =>
  fetchImpl(`${DEMO_SERVER_URL}${path}`, { method: "GET" });

describe("the demo's fetch", () => {
  it("lists the runs as GET /v1/traces does: newest first, filtered, a page at a time", async () => {
    const client = createApiClient(
      { baseUrl: DEMO_SERVER_URL, apiKey: "demo" },
      createDemoFetch(async () => demoFixture()),
    );
    const ids = async (params: Parameters<typeof client.listTraces>[0]) =>
      (await client.listTraces(params)).traces.map((trace) => trace.traceId);

    expect(await ids({})).toEqual([REPLAY_ID, BASE_ID, COST_ID]);
    expect(await ids({ status: "error" })).toEqual([BASE_ID]);
    expect(await ids({ q: "  RESEARCH " })).toEqual([COST_ID]);
    expect(await ids({ replayOf: BASE_ID })).toEqual([REPLAY_ID]);

    const first = await client.listTraces({ limit: 2 });
    expect(first.traces.map((trace) => trace.traceId)).toEqual([REPLAY_ID, BASE_ID]);
    expect(first.nextCursor).toBe("2");
    const second = await client.listTraces({ limit: 2, cursor: first.nextCursor });
    expect(second.traces.map((trace) => trace.traceId)).toEqual([COST_ID]);
    expect(second.nextCursor).toBeNull();
  });

  it("answers a run's outline, its spans, the recorded diff and the prices, and 404 for anything else", async () => {
    const fetchImpl = createDemoFetch(async () => demoFixture());
    const answer = async (path: string) => {
      const response = await get(fetchImpl, path);
      return { status: response.status, body: (await response.json()) as unknown };
    };

    expect(await answer(`/v1/traces/${BASE_ID}?payloads=false`)).toEqual({ status: 200, body: { outline: BASE_ID } });
    expect(await answer(`/v1/traces/${BASE_ID}/spans/b000000000000002`)).toEqual({
      status: 200,
      body: { span: "get_weather" },
    });
    expect(await answer(`/v1/diff?base=${BASE_ID}&head=${REPLAY_ID}`)).toEqual({
      status: 200,
      body: { diff: "base to replay" },
    });
    expect(await answer("/v1/pricing")).toEqual({ status: 200, body: { tableDate: "2026-12-14" } });

    for (const path of [
      "/v1/traces/f0000000000000000000000000000000",
      `/v1/traces/${BASE_ID}/spans/f000000000000000`,
      `/v1/diff?base=${REPLAY_ID}&head=${BASE_ID}`,
      "/v1/spans",
      "/health",
    ]) {
      expect((await answer(path)).status, path).toBe(404);
    }
  });

  it("loads the runs once, and answers 503 when they cannot be loaded, trying again next time", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(demoFixture());
    const fetchImpl = createDemoFetch(load);

    const failed = await get(fetchImpl, "/v1/pricing");
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      error: { code: "DEMO_DATA", message: "The demo's recorded runs could not be loaded." },
    });
    expect((await get(fetchImpl, "/v1/pricing")).status).toBe(200);
    expect((await get(fetchImpl, "/v1/traces")).status).toBe(200);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
