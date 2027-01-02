import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { useApiClient, useConnection } from "../connection/ConnectionProvider";
import { isSampleRun } from "../lib/sample-runs";
import { sumUp } from "../lib/scores";
import type { TrendTimes } from "../lib/trends";
import type { Contents, SharedRun } from "./account";
import type { RunScore, Score, SpanStatus, TraceOutline, TraceSummary } from "./types";

export const TRACE_PAGE_SIZE = 50;
export const LIVE_POLL_MS = 3000;

export interface TraceListFilter {
  status: SpanStatus | null;
  q: string;
  /** `q` is looked for in every step of the runs, not in their names. */
  inside?: boolean;
  /** When they started: at this time or later, and before that one. */
  from?: string | null;
  to?: string | null;
  /** Good or bad, or without a score. */
  score?: RunScore | "none" | null;
}

/** What the server is asked for. */
const asked = ({ status, q, inside = false, from, to, score }: TraceListFilter) => ({ status, ...(inside ? { contains: q } : { q }), from, to, score });

/** Every key starts with the client's scope, its server and project, so two connections never share data. */
export const queryKeys = {
  traceList: (scope: string, filter: TraceListFilter) =>
    ["traces", scope, "list", asked(filter)] as const,
  traceListHead: (scope: string, filter: TraceListFilter) =>
    ["traces", scope, "head", asked(filter)] as const,
  trends: (scope: string, times: TrendTimes, name: string | null) => ["traces", scope, "trends", times, name] as const,
  testRuns: (scope: string) => ["tests", scope, "list"] as const,
  testRun: (scope: string, id: string) => ["tests", scope, "run", id] as const,
  firstRun: (scope: string) => ["traces", scope, "first"] as const,
  traceOutline: (scope: string, traceId: string) =>
    ["traces", scope, "outline", traceId] as const,
  span: (scope: string, traceId: string, spanId: string) =>
    ["traces", scope, "span", traceId, spanId] as const,
  replays: (scope: string, traceId: string) => ["traces", scope, "replays", traceId] as const,
  scores: (scope: string, traceId: string) => ["traces", scope, "scores", traceId] as const,
  diff: (scope: string, base: string, head: string) => ["traces", scope, "diff", base, head] as const,
  pricing: (scope: string) => ["pricing", scope] as const,
  // Of the person signed in: signing out empties the cache.
  keys: (projectId: string) => ["account", "keys", projectId] as const,
  people: (workspaceId: string) => ["account", "people", workspaceId] as const,
  usage: (workspaceId: string) => ["account", "usage", workspaceId] as const,
  plan: ["account", "plan"] as const,
  link: (projectId: string, traceId: string) => ["account", "link", projectId, traceId] as const,
  sharedRuns: (workspaceId: string) => ["account", "shared runs", workspaceId] as const,
  alerts: (workspaceId: string) => ["account", "alerts", workspaceId] as const,
  account: ["account", "self"] as const,
  contents: (workspaceIds: readonly string[]) => ["account", "contents", ...workspaceIds] as const,
};

/** At most this many of a trace's replays are listed on its page. */
export const REPLAYS_PAGE_SIZE = 50;

/** The trace list, page by page through nextCursor. */
export function useTraceList(filter: TraceListFilter) {
  const client = useApiClient();
  return useInfiniteQuery({
    queryKey: queryKeys.traceList(client.scope, filter),
    queryFn: ({ pageParam, signal }) =>
      client.listTraces({ ...asked(filter), limit: TRACE_PAGE_SIZE, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    // While a new filter loads, keep showing (dimmed) the previous results
    // instead of flashing an empty page.
    placeholderData: keepPreviousData,
  });
}

/**
 * The first page, polled every few seconds while Live is on. TanStack
 * Query pauses the interval while the tab is hidden. The data stays
 * cached when Live is turned off, so arrived traces do not vanish.
 */
export function useTraceListHead(filter: TraceListFilter, live: boolean) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.traceListHead(client.scope, filter),
    queryFn: ({ signal }) =>
      client.listTraces({ ...asked(filter), limit: TRACE_PAGE_SIZE }, signal),
    enabled: live,
    refetchInterval: live ? LIVE_POLL_MS : false,
    refetchIntervalInBackground: false,
    staleTime: 0,
  });
}

/** What the project's runs came to over a while, as days and hours of this browser's time zone. */
export function useTrends(times: TrendTimes, name: string | null) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.trends(client.scope, times, name),
    queryFn: ({ signal }) => client.getTrends({ ...times, name, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, signal),
    placeholderData: keepPreviousData,
  });
}

/** What the project's cassette tests came to in CI, page by page. */
export function useTestRuns() {
  const client = useApiClient();
  return useInfiniteQuery({
    queryKey: queryKeys.testRuns(client.scope),
    queryFn: ({ pageParam, signal }) => client.listTestRuns(pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: ({ testRuns, more }) => (more ? testRuns.at(-1)?.id : undefined),
  });
}

export function useTestRun(id: string) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.testRun(client.scope, id),
    queryFn: ({ signal }) => client.getTestRun(id, signal),
    // What it came to does not change.
    staleTime: Infinity,
  });
}

/** Behind four sample runs, a run of the project's own is the fifth at most. */
const ENOUGH_TO_SEE_ONE = 5;
const isOwn = ({ traceId }: TraceSummary) => !isSampleRun(traceId);

/**
 * Whether the project has runs of its own: asked every few seconds until it does.
 * `before` is what is known until the server answers. `asked`: it has answered
 * since the page opened, so this is not what an earlier page was told.
 */
export function useHasRuns(before: boolean): { hasRuns: boolean; hasSamples: boolean; asked: boolean } {
  const client = useApiClient();
  const runs = useQuery({
    queryKey: queryKeys.firstRun(client.scope),
    queryFn: ({ signal }) => client.listTraces({ limit: ENOUGH_TO_SEE_ONE }, signal),
    refetchInterval: ({ state }) => (state.data?.traces.some(isOwn) === true ? false : LIVE_POLL_MS),
    staleTime: 0,
  });
  return {
    hasRuns: runs.data === undefined ? before : runs.data.traces.some(isOwn),
    hasSamples: runs.data?.traces.some((run) => !isOwn(run)) === true,
    asked: runs.isSuccess && runs.isFetchedAfterMount,
  };
}

/** The trace's tree without payloads: what the detail page draws. */
export function useTraceOutline(traceId: string, { enabled = true }: { enabled?: boolean } = {}) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.traceOutline(client.scope, traceId),
    queryFn: ({ signal }) => client.getTraceOutline(traceId, signal),
    enabled,
  });
}

/** The newest replays of a trace: the first page of ?replayOf=. */
export function useReplays(traceId: string) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.replays(client.scope, traceId),
    queryFn: ({ signal }) => client.listTraces({ limit: REPLAYS_PAGE_SIZE, replayOf: traceId }, signal),
  });
}

/** Whether a run was good, as people and programs say it. Those it has from useSetScores show without asking for them. */
export function useScores(traceId: string, { enabled }: { enabled: boolean }) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.scores(client.scope, traceId),
    queryFn: ({ signal }) => client.getScores(traceId, signal),
    enabled,
  });
}

/** Where a run is listed or counted by what its scores come to. */
const COUNT_SCORES: readonly unknown[] = ["list", "head", "replays", "trends"];

/** For after a run's scores changed, with all that it has now. */
export function useSetScores(traceId: string): (scores: Score[]) => void {
  const client = useApiClient();
  const queries = useQueryClient();
  return (scores) => {
    queries.setQueryData(queryKeys.scores(client.scope, traceId), scores);
    queries.setQueryData<TraceOutline>(
      queryKeys.traceOutline(client.scope, traceId),
      (outline) => outline && { ...outline, trace: { ...outline.trace, score: sumUp(scores) } },
    );
    // Read again when they next show.
    void queries.invalidateQueries({
      predicate: ({ queryKey }) => queryKey[0] === "traces" && COUNT_SCORES.includes(queryKey[2]),
      refetchType: "none",
    });
  };
}

/** head compared with base, span by span. */
export function useDiff(base: string, head: string) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.diff(client.scope, base, head),
    queryFn: ({ signal }) => client.getDiff(base, head, signal),
  });
}

/**
 * One span with its payloads, fetched when it is selected. A stored span
 * never changes (the server keeps the first copy it received), so it never
 * goes stale.
 */
export function useSpanDetail(traceId: string, spanId: string | null) {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.span(client.scope, traceId, spanId ?? ""),
    queryFn: ({ signal }) => client.getSpan(traceId, spanId ?? "", signal),
    enabled: spanId !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Which prices the server estimates costs from, for the tooltip of an
 * estimated cost. Fetched only where one is shown. A server from before
 * cost estimates answers 404: the tooltip then names no date.
 */
export function usePricing() {
  const client = useApiClient();
  return useQuery({
    queryKey: queryKeys.pricing(client.scope),
    queryFn: ({ signal }) => client.getPricing(signal),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** The API keys of a project that work. Asked again at each visit, as the lists below are: others change them, too. */
export function useKeys(projectId: string) {
  const { accountApi } = useConnection();
  return useQuery({ queryKey: queryKeys.keys(projectId), queryFn: () => accountApi.keys(projectId), staleTime: 0 });
}

/** The people in a workspace and the invites not used yet. For its owner. */
export function usePeople(workspaceId: string) {
  const { accountApi } = useConnection();
  return useQuery({ queryKey: queryKeys.people(workspaceId), queryFn: () => accountApi.people(workspaceId), staleTime: 0 });
}

/** What a workspace recorded and keeps, and its limits. A page that only wants to know whether it is full can do with an older answer. */
export function useUsage(workspaceId: string, { staleTime = 0 }: { staleTime?: number } = {}) {
  const { accountApi } = useConnection();
  return useQuery({ queryKey: queryKeys.usage(workspaceId), queryFn: () => accountApi.usage(workspaceId), staleTime });
}

/** How often Polar is asked whether someone who is back from paying did. */
const PAID_EVERY_MS = 3000;

/** The person's own plan. `untilPaid`: asked for at Polar, again and again until it is there. */
export function usePlan({ untilPaid }: { untilPaid: boolean }) {
  const { accountApi } = useConnection();
  const queries = useQueryClient();
  return useQuery({
    queryKey: queryKeys.plan,
    queryFn: async () => {
      const plan = await (untilPaid ? accountApi.checkPlan() : accountApi.plan());
      if (untilPaid && plan.paid) {
        // The limits it gives.
        void queries.invalidateQueries({ queryKey: ["account", "usage"] });
      }
      return plan;
    },
    staleTime: 0,
    refetchInterval: ({ state }) => (untilPaid && state.data?.paid !== true ? PAID_EVERY_MS : false),
  });
}

/** The link to a run; null while it is not shared. */
export function useLinkOf(projectId: string, traceId: string) {
  const { accountApi } = useConnection();
  return useQuery({ queryKey: queryKeys.link(projectId, traceId), queryFn: () => accountApi.linkOf(projectId, traceId), staleTime: 0 });
}

/** For after a run was shared, or its link stopped. */
export function useSetLinkOf(projectId: string, traceId: string): (link: SharedRun | null) => void {
  const queries = useQueryClient();
  return (link) => queries.setQueryData(queryKeys.link(projectId, traceId), link);
}

/** All that a workspace shares. */
export function useSharedRuns(workspaceId: string) {
  const { accountApi } = useConnection();
  return useQuery({ queryKey: queryKeys.sharedRuns(workspaceId), queryFn: () => accountApi.sharedRuns(workspaceId), staleTime: 0 });
}

/** The alerts of every project in a workspace. */
export function useAlerts(workspaceId: string) {
  const { accountApi } = useConnection();
  return useQuery({ queryKey: queryKeys.alerts(workspaceId), queryFn: () => accountApi.alerts(workspaceId), staleTime: 0 });
}

/** For after runs were deleted: no list, run or count from before is shown again. */
export function useForgetRuns(): () => void {
  const queries = useQueryClient();
  return () => {
    // Not what the page shows now: it is about to leave, or has none.
    queries.removeQueries({ queryKey: ["traces"], type: "inactive" });
    void queries.invalidateQueries({ queryKey: ["account", "usage"] });
  };
}

/**
 * For when runs came or went: every page reads them again, the one they are on
 * too. Whether there is a first run keeps its answer until the new one is in:
 * emptied, it would take the page that waits for one back to waiting.
 */
export function useReadRunsAgain(): () => Promise<void> {
  const queries = useQueryClient();
  return useCallback(async () => {
    void queries.invalidateQueries({ queryKey: ["account", "usage"] });
    await Promise.all([
      queries.resetQueries({ predicate: ({ queryKey }) => queryKey[0] === "traces" && queryKey[2] !== "first" }),
      queries.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === "traces" && queryKey[2] === "first" }),
    ]);
  }, [queries]);
}

/** The person's own account: how they sign in, and the other browsers where they are. */
export function useAccount() {
  const { accountApi } = useConnection();
  return useQuery({ queryKey: queryKeys.account, queryFn: () => accountApi.account(), staleTime: 0 });
}

/** How much is in some workspaces of the person's own, together. */
export function useContents(workspaceIds: readonly string[]) {
  const { accountApi } = useConnection();
  return useQuery({
    queryKey: queryKeys.contents(workspaceIds),
    queryFn: async () => {
      const all = await Promise.all(workspaceIds.map((id) => accountApi.contents(id)));
      const sum = (of: keyof Contents) => all.reduce((total, contents) => total + contents[of], 0);
      return { projects: sum("projects"), runs: sum("runs"), keys: sum("keys") };
    },
    staleTime: 0,
  });
}
