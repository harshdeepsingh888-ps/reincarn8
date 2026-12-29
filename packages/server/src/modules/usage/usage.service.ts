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
   * need not be exact.
   */
  checkRoom?: (projectId: ProjectId) => Promise<void>;
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000).toLocaleString("en-US");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** For how long the sum over every workspace is good: it changes little in between, and takes longer than the other checks. */
const TOTAL_MS = 10_000;

export interface UsageServiceOptions {
  limits: WorkspaceLimits;
  /** What all workspaces together can keep. A database that fills its disk takes nobody's sign-in either. */
  serverBytes?: number | null;
  keptDays: number | null;
  now?: () => Date;
}

export function createUsageService(
  repository: UsageRepository,
  { limits, serverBytes = null, keptDays, now = () => new Date() }: UsageServiceOptions,
): UsageService {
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

  async function checkRoom(projectId: ProjectId): Promise<void> {
    if (await serverIsFull()) {
      throw new LimitError("SERVER_FULL", "This server has no room for more runs. It records again once whoever runs it has made some.");
    }
    if (limits.steps === null && limits.bytes === null) {
      return;
    }
    const { steps, bytes } = await repository.ofWorkspaceWith(projectId);
    if (limits.steps !== null && steps >= limits.steps) {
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
          "It records again once some are deleted, which its owner can do in Settings, under Usage.",
      );
    }
  }

  return {
    async of(workspaceId) {
      const [projects, serverFull] = await Promise.all([repository.byProject(workspaceId), serverIsFull()]);
      const month = now().toISOString().slice(0, 7);
      const total = (of: keyof Usage) => projects.reduce((sum, project) => sum + project[of], 0);
      return { month, steps: total("steps"), bytes: total("bytes"), limits, keptDays, serverFull, projects };
    },
    ...(limits.steps === null && limits.bytes === null && serverBytes === null ? {} : { checkRoom }),
  };
}
