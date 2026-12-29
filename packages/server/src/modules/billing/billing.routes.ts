import express, { type RequestHandler } from "express";

import { ForbiddenError, ValidationError } from "../../shared/errors";
import type { RouteTools } from "../accounts/accounts.routes";
import type { PlansService } from "./plans.service";
import { isFromPolar, readMessage } from "./polar";

/** What a server that sells a plan needs for it. */
export interface Billing {
  plans: PlansService;
  webhookSecret: string;
  productId: string;
}

/** Someone's own plan: nobody sees or changes another person's. */
export function addPlanRoutes({ router, requireUser }: RouteTools, { plans }: Billing): void {
  router.get("/plan", async (request, response) => {
    response.json(await plans.of((await requireUser(request)).user));
  });

  router.post("/plan/check", async (request, response) => {
    response.json(await plans.check((await requireUser(request)).user));
  });

  router.post("/plan/checkout", async (request, response) => {
    response.json({ url: await plans.checkout((await requireUser(request)).user) });
  });

  router.post("/plan/portal", async (request, response) => {
    response.json({ url: await plans.portal((await requireUser(request)).user) });
  });
}

/** Where Polar's webhook endpoint has to point. */
export const POLAR_WEBHOOK_PATH = "/webhooks/polar";

/** A state is a few kilobytes. */
const MAX_BODY = "256kb";

/**
 * Polar's messages. Anyone can send here, so nothing in one counts before its
 * signature does. Polar tries again after any answer but a 2xx, and stops
 * sending for good after ten messages that got none.
 */
export function polarMessages({ plans, webhookSecret, productId }: Billing): RequestHandler[] {
  return [
    // The bytes as they came, which is what was signed.
    express.raw({ type: () => true, limit: MAX_BODY, inflate: false }),
    async (request, response) => {
      const body: unknown = request.body;
      const bytes = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
      const headers = { id: request.get("webhook-id"), timestamp: request.get("webhook-timestamp"), signature: request.get("webhook-signature") };
      if (!isFromPolar(webhookSecret, headers, bytes)) {
        // Real ones land here too when the secret is wrong, and only the log can say so.
        console.warn("A message to /webhooks/polar was refused: its signature does not fit REINCARN8_POLAR_WEBHOOK_SECRET, or its time is not now.");
        throw new ForbiddenError("The signature does not fit");
      }
      let message: unknown;
      try {
        message = JSON.parse(bytes.toString());
      } catch {
        throw new ValidationError("The body is not JSON");
      }
      const state = readMessage(message, productId);
      if (state !== null) {
        await plans.noticed(state);
      }
      response.status(202).end();
    },
  ];
}
