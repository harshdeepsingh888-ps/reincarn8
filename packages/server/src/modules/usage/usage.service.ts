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
  projects: ProjectUsage[];
}

export interface UsageService {
  of(workspaceId: string): Promise<WorkspaceUsage>;
  /**
   * Throws a LimitError when the workspace of this project has reached a
   * limit. Absent when there is none, so that nothing is looked up.
   *
   * The batch that passes a limit is stored whole, and so are those that
   * came at the same moment: the limits keep a server from filling up, and
   * need not be exact.
   */
  checkRoom?: (projectId: ProjectId) => Promise<void>;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function createUsageService(
  repository: UsageRepository,
  { limits, keptDays, now = () => new Date() }: { limits: WorkspaceLimits; keptDays: number | null; now?: () => Date },
): UsageService {
  async function checkRoom(projectId: ProjectId): Promise<void> {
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
        `This workspace keeps ${(limits.bytes / 1_000_000).toLocaleString("en-US")} MB of runs, the most it can. ` +
          "It records again once some are deleted, which its owner can do in Settings, under Usage.",
      );
    }
  }

  return {
    async of(workspaceId) {
      const projects = await repository.byProject(workspaceId);
      const month = now().toISOString().slice(0, 7);
      const total = (of: keyof Usage) => projects.reduce((sum, project) => sum + project[of], 0);
      return { month, steps: total("steps"), bytes: total("bytes"), limits, keptDays, projects };
    },
    ...(limits.steps === null && limits.bytes === null ? {} : { checkRoom }),
  };
}
