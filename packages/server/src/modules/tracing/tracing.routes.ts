import express, { Router, type RequestHandler } from "express";

import { requireSupportedEncoding } from "../../middleware/content-encoding";
import { requireProjectId } from "../auth/auth.middleware";
import { createTracingController, type TracingControllerDeps } from "./tracing.controller";
import type { ProjectId } from "./types";

export interface TracingRouterDeps extends TracingControllerDeps {
  /** Largest accepted POST /v1/spans body, measured after decompression. */
  ingestMaxBodyBytes: number;
  /** Throws when the project's workspace has no room for more. Absent on a server without limits. */
  checkRoom?: ((projectId: ProjectId) => Promise<void>) | undefined;
}

/** After authentication, and before the body is read. */
export function requireRoom({ checkRoom }: Pick<TracingRouterDeps, "checkRoom">): RequestHandler[] {
  if (checkRoom === undefined) {
    return [];
  }
  return [
    async (request, _response, next) => {
      await checkRoom(requireProjectId(request));
      next();
    },
  ];
}

/** Routes under /v1. The app mounts them behind the API-key middleware. */
export function createTracingRouter(deps: TracingRouterDeps): Router {
  const router = Router();
  const controller = createTracingController(deps);

  // Span batches carry whole LLM prompts and responses, far beyond
  // express.json's 100kb default, so this route gets its own parser and
  // limit. Oversized bodies become a 413 in the error middleware.
  router.post(
    "/spans",
    ...requireRoom(deps),
    requireSupportedEncoding,
    express.json({ limit: deps.ingestMaxBodyBytes }),
    controller.ingestSpans,
  );
  router.get("/traces", controller.listTraces);
  router.get("/traces/:traceId", controller.getTrace);
  router.get("/traces/:traceId/spans/:spanId", controller.getSpan);
  router.get("/traces/:traceId/cassette", controller.getCassette);
  router.get("/trends", controller.getTrends);
  router.get("/diff", controller.getDiff);
  router.get("/pricing", controller.getPricing);

  return router;
}
