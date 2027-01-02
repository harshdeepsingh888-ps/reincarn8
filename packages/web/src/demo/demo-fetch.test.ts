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

  it("says which runs were good or bad, and what was said about them", async () => {
    const data = demoFixture();
    data.traces = data.traces.map((trace) => ({ ...trace, score: trace.traceId === COST_ID ? "bad" : null }));
    const said = { name: "review", good: false, value: null, note: "It loops.", by: null, at: "2026-03-02T09:05:00.000Z" };
    data.scores = { [COST_ID]: { scores: [said] } };
    const client = createApiClient({ baseUrl: DEMO_SERVER_URL, apiKey: "demo" }, createDemoFetch(async () => data));
    const ids = async (score: "good" | "bad" | "none") => (await client.listTraces({ score })).traces.map(({ traceId }) => traceId);
    expect([await ids("bad"), await ids("good"), await ids("none")]).toEqual([[COST_ID], [], [REPLAY_ID, BASE_ID]]);
    expect([await client.getScores(COST_ID), await client.getScores(BASE_ID)]).toEqual([[said], []]);
  });

  it("finds a run by what one of its steps says, as the server does: the first step to end with it", async () => {
    const data = demoFixture();
    const step = (spanId: string, more: object) => ({ span: { spanId, name: "get_weather", kind: "tool", endTime: `2026-01-01T00:00:0${spanId.at(-1)}.000Z`, input: null, output: null, error: null, model: null, attributes: {}, ...more } });
    data.spans[COST_ID] = {
      a000000000000003: step("a000000000000003", { kind: "llm", input: { messages: ["clear over Oslo"] } }),
      a000000000000002: step("a000000000000002", { output: { text: `${"far away. ".repeat(20)}It is "clear" over\nOslo` } }),
    };
    // The run and its last call end together, and both have the answer.
    const answered = { endTime: "2026-01-01T00:00:04.000Z", output: "Take a coat" };
    data.spans[BASE_ID] = {
      a000000000000001: step("a000000000000001", { ...answered, name: "agent", sequence: 0, parentSpanId: null }),
      a000000000000002: step("a000000000000002", { ...answered, name: "answer", sequence: 1, parentSpanId: "a000000000000001" }),
    };
    data.spans[REPLAY_ID] = {};
    const client = createApiClient({ baseUrl: DEMO_SERVER_URL, apiKey: "demo" }, createDemoFetch(async () => data));
    const { traces } = await client.listTraces({ contains: " OVER oslo " });
    expect(traces.map(({ traceId, match }) => [traceId, match])).toEqual([
      [COST_ID, { spanId: "a000000000000002", name: "get_weather", kind: "tool", in: "output", text: expect.stringMatching(/^….{20,40}It is "clear" over Oslo"}$/) as string }],
    ]);
    expect((await client.listTraces({ contains: "a coat" })).traces.map(({ traceId, match }) => [traceId, match?.name])).toEqual([[BASE_ID, "answer"]]);
    expect((await client.listTraces({ contains: "nowhere" })).traces).toEqual([]);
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
