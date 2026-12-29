import express, { Router } from "express";

import { requireSupportedEncoding } from "../../middleware/content-encoding";
import { NotFoundError, ValidationError } from "../../shared/errors";
import { isUuid, parseListLimit } from "../../shared/validation";
import { requireProjectId } from "../auth/auth.middleware";
import { readTestRun } from "./test-run-validation";
import type { TestRunsService } from "./test-runs.service";

/** 500 tests, whose failures are cut after this is read. */
const MAX_BODY = "2mb";

/** /v1/test-runs, behind the same authentication as the runs. */
export function createTestRunsRouter(testRuns: TestRunsService): Router {
  const router = Router();

  router.post("/", requireSupportedEncoding, express.json({ limit: MAX_BODY }), async (request, response) => {
    response.status(201).json(await testRuns.add(requireProjectId(request), readTestRun(request.body)));
  });

  router.get("/", async (request, response) => {
    const { limit, before = "" } = request.query;
    if (before !== "" && !isUuid(before)) {
      throw new ValidationError("before must be the id of a test run of this project");
    }
    response.json(await testRuns.list(requireProjectId(request), { limit: parseListLimit(limit), before: before === "" ? null : before }));
  });

  router.get("/:testRunId", async (request, response) => {
    if (!isUuid(request.params.testRunId)) {
      throw new NotFoundError("No test run has this id in this project");
    }
    response.json(await testRuns.get(requireProjectId(request), request.params.testRunId));
  });

  return router;
}
