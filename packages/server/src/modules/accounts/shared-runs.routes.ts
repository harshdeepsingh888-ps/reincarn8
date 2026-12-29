import { gzipResponses } from "../../middleware/gzip-responses";
import { NotFoundError } from "../../shared/errors";
import { isSpanId, isTraceId } from "../tracing/span-validation";
import type { ProjectId, TraceId } from "../tracing/types";
import type { RouteTools } from "./accounts.routes";
import { idIn } from "./accounts.validation";
import type { SharedRunsService } from "./shared-runs.service";

function runIn({ params: { projectId, traceId } }: { params: { projectId: string; traceId: string } }): [ProjectId, TraceId] {
  if (!isTraceId(traceId)) {
    throw new NotFoundError("No run has this id");
  }
  return [idIn(projectId, "No project has this id"), traceId];
}

/** Links to runs: made and stopped by the people of the workspace, and read by anyone who has one. */
export function addSharedRunRoutes({ router, requireUser, requireWorkspace }: RouteTools, sharedRuns: SharedRunsService): void {
  const ofRun = "/projects/:projectId/traces/:traceId/link";

  router.get(ofRun, async (request, response) => {
    const { user } = await requireUser(request);
    response.json({ link: await sharedRuns.of(user, ...runIn(request)) });
  });

  router.post(ofRun, async (request, response) => {
    const { user } = await requireUser(request);
    response.json({ link: await sharedRuns.share(user, ...runIn(request)) });
  });

  router.delete(ofRun, async (request, response) => {
    const { user } = await requireUser(request);
    await sharedRuns.stop(user, ...runIn(request));
    response.status(204).end();
  });

  router.get("/workspaces/:workspaceId/shared-runs", async (request, response) => {
    response.json({ sharedRuns: await sharedRuns.list(await requireWorkspace(request)) });
  });

  // Without an account from here on. Two reads of the one run, and nothing else: not its replays, nor what it is a replay of.
  router.use("/shared", gzipResponses());

  router.get("/shared/:token", async (request, response) => {
    response.json(await sharedRuns.read(request.params.token));
  });

  router.get("/shared/:token/spans/:spanId", async (request, response) => {
    const { spanId } = request.params;
    if (!isSpanId(spanId)) {
      throw new NotFoundError("This run has no step with this id");
    }
    response.json({ span: await sharedRuns.readSpan(request.params.token, spanId) });
  });
}
