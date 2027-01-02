import express, { Router } from "express";

import { requireSupportedEncoding } from "../../middleware/content-encoding";
import { NotFoundError } from "../../shared/errors";
import { isRecord } from "../../shared/validation";
import type { RouteTools } from "../accounts/accounts.routes";
import type { AccountsService } from "../accounts/accounts.service";
import { idIn } from "../accounts/accounts.validation";
import type { User } from "../accounts/accounts.repo";
import { requireProjectId } from "../auth/auth.middleware";
import { isTraceId } from "../tracing/span-validation";
import { TraceNotFoundError, type ProjectId, type TraceId } from "../tracing/types";
import type { UsageService } from "../usage/usage.service";
import { readScore, REVIEW } from "./score-validation";
import type { ScoresService } from "./scores.service";

/** A note of 2,000 characters, each of which JSON can write in 12. */
const MAX_BODY = "32kb";

function traceIdIn(value: string): TraceId {
  if (!isTraceId(value)) {
    throw new TraceNotFoundError(value);
  }
  return value;
}

export interface ScoresRouterDeps {
  scores: ScoresService;
  /** Absent: no limit on what a workspace keeps. */
  checkRoom?: UsageService["checkRoom"];
}

/** /v1/traces/:traceId/scores, behind the same authentication as the runs: a program's way to score them. */
export function createScoresRouter({ scores, checkRoom }: ScoresRouterDeps): Router {
  const router = Router();

  router.get("/:traceId/scores", async (request, response) => {
    response.json({ scores: await scores.of(requireProjectId(request), traceIdIn(request.params.traceId)) });
  });

  router.post("/:traceId/scores", requireSupportedEncoding, express.json({ limit: MAX_BODY }), async (request, response) => {
    const projectId = requireProjectId(request);
    const traceId = traceIdIn(request.params.traceId as string);
    const score = readScore(request.body);
    await checkRoom?.(projectId, { steps: false });
    response.json({ scores: await scores.set(projectId, traceId, score, null) });
  });

  router.delete("/:traceId/scores/:name", async (request, response) => {
    response.json({ scores: await scores.remove(requireProjectId(request), traceIdIn(request.params.traceId), request.params.name) });
  });

  return router;
}

/**
 * A signed-in person's own word on a run: its review. Everyone in the
 * workspace can give one; a run has one, the last.
 */
export function addReviewRoutes({ router, requireUser }: RouteTools, { scores, accounts }: { scores: ScoresService; accounts: Pick<AccountsService, "canReadProject"> }): void {
  const path = "/projects/:projectId/traces/:traceId/review";

  async function runOf(user: User, params: { projectId: string; traceId: string }): Promise<[ProjectId, TraceId]> {
    const noProject = "No project has this id";
    const projectId = idIn(params.projectId, noProject);
    if (!(await accounts.canReadProject(user, projectId))) {
      throw new NotFoundError(noProject);
    }
    return [projectId, traceIdIn(params.traceId)];
  }

  router.put(path, async (request, response) => {
    const { user } = await requireUser(request);
    const run = await runOf(user, request.params);
    const score = readScore(isRecord(request.body) ? { ...request.body, name: REVIEW } : request.body);
    response.json({ scores: await scores.set(...run, score, user) });
  });

  router.delete(path, async (request, response) => {
    const { user } = await requireUser(request);
    response.json({ scores: await scores.remove(...(await runOf(user, request.params)), REVIEW) });
  });
}
