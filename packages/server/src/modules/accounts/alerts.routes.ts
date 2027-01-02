import type { Request } from "express";

import type { AlertRule } from "../alerts/alert";
import type { AlertsService } from "../alerts/alerts.service";
import { MAX_NAME_LENGTH } from "../tracing/span-validation";
import type { RouteTools } from "./accounts.routes";
import { fieldError, idIn, parseForm } from "./accounts.validation";

const oneOf =
  (...values: readonly string[]) =>
  (value: unknown) =>
    typeof value === "string" && values.includes(value) ? { value } : { problem: `Must be one of ${values.join(", ")}.` };

const MAX_ADDRESS_LENGTH = 500;

const form = {
  metric: oneOf("failed", "failedShare", "cost", "bad"),
  per: oneOf("hour", "day"),
  atLeast: (value: unknown) => (typeof value === "string" && /^\d{1,7}(\.\d{1,4})?$/.test(value.trim()) && Number(value) > 0 ? { value: value.trim() } : { problem: "Enter a number over 0." }),
  /** Empty for every one. */
  agent: (value: unknown) => (typeof value === "string" && value.length <= MAX_NAME_LENGTH && !value.includes("\u0000") ? { value } : { problem: "Choose one of the agents." }),
  webhookUrl: (value: unknown) =>
    typeof value === "string" && value.trim() !== "" && value.length <= MAX_ADDRESS_LENGTH ? { value: value.trim() } : { problem: "Paste the address that Slack or Discord gave you." },
};

function readRule(metric: AlertRule["metric"], text: string): number {
  const atLeast = Number(text);
  if ((metric === "failed" || metric === "bad") && !Number.isInteger(atLeast)) {
    throw fieldError("atLeast", "Enter a whole number of runs.");
  }
  if (metric === "failedShare" && atLeast > 100) {
    throw fieldError("atLeast", "Enter at most 100%.");
  }
  return atLeast;
}

/** Where the person has the web UI open, which only their browser knows; null when nothing says. */
function openedAt(request: Request): string | null {
  const origin = request.get("origin");
  return origin !== undefined && /^https?:\/\/[^/\s]{1,255}$/.test(origin) && URL.canParse(origin) ? origin : null;
}

/** `publicUrl`: the server's own address, if a setting says it. */
export function addAlertRoutes({ router, requireUser, requireWorkspace }: RouteTools, alerts: AlertsService, publicUrl: string | undefined): void {
  router.get("/workspaces/:workspaceId/alerts", async (request, response) => {
    response.json({ alerts: await alerts.list(await requireWorkspace(request)) });
  });

  router.post("/projects/:projectId/alerts", async (request, response) => {
    const { user } = await requireUser(request);
    const projectId = idIn(request.params.projectId, "No project has this id");
    // First, so that a form with mistakes says nothing about a project of someone else's.
    await alerts.requireOwner(user, projectId);
    const { metric, per, atLeast, agent, webhookUrl } = parseForm(request.body, form) as { metric: AlertRule["metric"]; per: AlertRule["per"] } & Record<"atLeast" | "agent" | "webhookUrl", string>;
    const alert = await alerts.make(user, projectId, {
      metric,
      per,
      atLeast: readRule(metric, atLeast),
      agent: agent === "" ? null : agent,
      webhookUrl,
      viewerUrl: publicUrl ?? openedAt(request),
    });
    response.status(201).json({ alert });
  });

  router.delete("/alerts/:alertId", async (request, response) => {
    const { user } = await requireUser(request);
    await alerts.delete(user, idIn(request.params.alertId, "No alert has this id"));
    response.status(204).end();
  });
}
