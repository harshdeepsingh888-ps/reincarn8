import type { WorkspaceLimits } from "../../config/limits";
import { LimitError } from "../../shared/errors";
import type { ProjectId } from "../tracing/types";
import type { ProjectUsage, Usage, UsageRepository } from "./usage.repo";

/** What the Usage page shows. */
export interface WorkspaceUsage extends Usage {
  /** As 2026-12. A month begins and ends in UTC. */
  month: string;
  /** Null for no limit. */
  limits: { steps: number | null; bytes: number | null };
  /** Whether its owner pays for more. Null on a server that sells no plan. */
  paid: boolean | null;
  /** After how many days a run is deleted; null for never. */
  keptDays: number | null;
  /** Whether the server has no room for anyone's runs. */
  serverFull: boolean;
  projects: ProjectUsage[];
}

export interface UsageService {
  of(workspaceId: string): Promise<WorkspaceUsage>;
  /**
   * Throws a LimitError when the workspace of this project has reached a
   * limit, or all of them together have. Absent when there is none, so that nothing is looked up.
   *
   * The batch that passes a limit is stored whole, and so are those that
   * came at the same moment: the limits keep a server from filling up, and
   * need not be exact. With `steps` false it looks only at the room: for what
   * is kept with a run and is no step of one.
   */
  checkRoom?: (projectId: ProjectId, options?: { steps?: boolean }) => Promise<void>;
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000).toLocaleString("en-US");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** For how long the sum over every workspace is good: it changes little in between, and takes longer than the other checks. */
const TOTAL_MS = 10_000;

export interface UsageServiceOptions {
  limits: WorkspaceLimits;
  /** Of a workspace whose owner pays, on a server that sells a plan. */
  paidLimits?: WorkspaceLimits | undefined;
  /** What all workspaces together can keep. A database that fills its disk takes nobody's sign-in either. */
  serverBytes?: number | null;
  keptDays: number | null;
  /** The same, for a workspace whose owner pays, or did until lately; null when that is no longer. */
  paidKeptDays?: number | null;
  now?: () => Date;
}

export function createUsageService(
  repository: UsageRepository,
  { limits: free, paidLimits, serverBytes = null, keptDays, paidKeptDays = null, now = () => new Date() }: UsageServiceOptions,
): UsageService {
  /** Someone who paid keeps the free limits on a server that has stopped selling. */
  const limitsFor = (paid: boolean) => (paid && paidLimits !== undefined ? paidLimits : free);
  let total: { full: boolean; until: number } = { full: false, until: 0 };

  async function serverIsFull(): Promise<boolean> {
    if (serverBytes === null) {
      return false;
    }
    if (now().getTime() >= total.until) {
      const bytes = await repository.bytesOfAll();
      const full = bytes >= serverBytes;
      if (full && !total.full) {
        console.warn(
          `The server is full: it keeps ${megabytes(bytes)} MB of runs, and REINCARN8_STORAGE_MB is ${megabytes(serverBytes)}. It stores no more spans until some runs are deleted.`,
        );
      }
      total = { full, until: now().getTime() + TOTAL_MS };
    }
    return total.full;
  }

  async function checkRoom(projectId: ProjectId, { steps: countsSteps = true }: { steps?: boolean } = {}): Promise<void> {
    if (await serverIsFull()) {
      throw new LimitError("SERVER_FULL", "This server has no room for more runs. It records again once whoever runs it has made some.");
    }
    if (free.steps === null && free.bytes === null) {
      return;
    }
    const { steps, bytes, paid } = await repository.ofWorkspaceWith(projectId);
    const limits = limitsFor(paid);
    if (countsSteps && limits.steps !== null && steps >= limits.steps) {
      const next = MONTHS[(now().getUTCMonth() + 1) % 12];
      throw new LimitError(
        "STEPS_USED_UP",
        `This workspace has recorded the ${limits.steps.toLocaleString("en-US")} steps it can in a month. It records again from 1 ${next}, UTC.`,
      );
    }
    if (limits.bytes !== null && bytes >= limits.bytes) {
      throw new LimitError(
        "STORAGE_FULL",
        `This workspace keeps ${megabytes(limits.bytes)} MB of runs, the most it can. ` +
          "It records again once some are deleted, which its owner can do under Usage.",
      );
    }
  }

  return {
    async of(workspaceId) {
      const [projects, serverFull, plan] = await Promise.all([
        repository.byProject(workspaceId),
        serverIsFull(),
        paidLimits === undefined ? null : repository.planOf(workspaceId),
      ]);
      const month = now().toISOString().slice(0, 7);
      const total = (of: keyof Usage) => projects.reduce((sum, project) => sum + project[of], 0);
      return {
        month,
        steps: total("steps"),
        bytes: total("bytes"),
        limits: limitsFor(plan?.paid ?? false),
        paid: plan?.paid ?? null,
        keptDays: plan?.keepsLonger === true && paidKeptDays !== null ? paidKeptDays : keptDays,
        serverFull,
        projects,
      };
    },
    ...(free.steps === null && free.bytes === null && serverBytes === null ? {} : { checkRoom }),
  };
}
