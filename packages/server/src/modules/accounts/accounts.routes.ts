import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

import express, { Router, type Request, type Response } from "express";

import { PROVIDERS } from "../../config/sign-in-settings";
import { notFoundHandler } from "../../middleware/error.middleware";
import { GZIP_LEVEL } from "../../middleware/gzip-responses";
import { sameOriginOnly } from "../../middleware/same-origin";
import { ForbiddenError, NotFoundError, UnauthorizedError } from "../../shared/errors";
import type { AlertsService } from "../alerts/alerts.service";
import { MAX_RETENTION_DAYS } from "../retention/retention";
import type { SamplesService } from "../samples/samples.service";
import { addReviewRoutes } from "../scores/scores.routes";
import type { ScoresService } from "../scores/scores.service";
import { isTraceId } from "../tracing/span-validation";
import { addPlanRoutes, type Billing } from "../billing/billing.routes";
import type { UsageService } from "../usage/usage.service";
import type { User } from "./accounts.repo";
import type { AccountsService, SignedIn } from "./accounts.service";
import { fieldError, fields, idIn, parseForm } from "./accounts.validation";
import { addAlertRoutes } from "./alerts.routes";
import type { KeysService } from "./keys.service";
import { addPasswordRoutes } from "./password.routes";
import type { PeopleService } from "./people.service";
import type { RunsService } from "./runs.service";
import { clearSessionCookie, sessionTokenOf, setSessionCookie } from "./session-cookie";
import { addSharedRunRoutes } from "./shared-runs.routes";
import { addSharedServerRoutes, type SharedServer } from "./shared-server.routes";
import type { SharedRunsService } from "./shared-runs.service";
import { SignInLimits, type SignInLimitSettings } from "./sign-in-limits";
import type { WorkspacesService } from "./workspaces.service";

/** The largest form is a few hundred bytes. */
const MAX_BODY = "10kb";

export interface AccountsRouterDeps {
  accounts: AccountsService;
  keys: KeysService;
  people: PeopleService;
  workspaces: WorkspacesService;
  runs: RunsService;
  samples: SamplesService;
  sharedRuns: SharedRunsService;
  scores: ScoresService;
  usage: Pick<UsageService, "of">;
  alerts: AlertsService;
  /** Set, people sign in with GitHub or Google. Absent, with a password. */
  shared?: SharedServer | undefined;
  /** Set, the server sells a paid plan. */
  billing?: Billing | undefined;
  /** The limit on wrong passwords, codes and links. Always on. */
  signInLimits?: SignInLimitSettings;
}

/** What the routes of one way to sign in share with the rest. */
export interface RouteTools {
  router: Router;
  /** On guesses: of passwords, codes and links. */
  limits: SignInLimits;
  /** The signed-in account and its session, or a 401. */
  requireUser(request: Request): Promise<{ user: User; sessionToken: string }>;
  /**
   * The workspace in the path, for someone who is in it; its owner alone,
   * with ownerOnly. To anyone else it does not exist.
   */
  requireWorkspace(request: Request, options?: { ownerOnly?: boolean }): Promise<string>;
  /**
   * Signs the browser in. A session it had until now, of this account or
   * another, ends. `secure`: see setSessionCookie.
   */
  startSession(request: Request, response: Response, signedIn: SignedIn, secure?: boolean): Promise<void>;
}

/**
 * Routes under /api: what the viewer's own pages use to make accounts, sign
 * in and change settings. A person's session is their credential here, never
 * an API key. Only the server's own pages may call them, whatever
 * REINCARN8_CORS_ORIGINS says.
 */
export function createAccountsRouter({ accounts, keys, people, workspaces, runs, samples, sharedRuns, scores, usage, alerts, shared, billing, signInLimits }: AccountsRouterDeps): Router {
  const router = Router();
  const limits = new SignInLimits(signInLimits);

  router.use(sameOriginOnly, express.json({ limit: MAX_BODY }));

  const requireUser: RouteTools["requireUser"] = async (request) => {
    const sessionToken = sessionTokenOf(request);
    const user = sessionToken === undefined ? null : await accounts.findUser(sessionToken);
    if (user === null || sessionToken === undefined) {
      throw new UnauthorizedError("Sign in first");
    }
    return { user, sessionToken };
  };

  const requireWorkspace: RouteTools["requireWorkspace"] = async (request, { ownerOnly = false } = {}) => {
    const { user } = await requireUser(request);
    const noWorkspace = "No workspace has this id";
    const workspaceId = idIn(request.params.workspaceId, noWorkspace);
    const role = await accounts.roleIn(user, workspaceId);
    if (role === null) {
      throw new NotFoundError(noWorkspace);
    }
    if (ownerOnly && role !== "owner") {
      throw new ForbiddenError("Only the owner of this workspace can do this.");
    }
    return workspaceId;
  };

  const startSession: RouteTools["startSession"] = async (request, response, { sessionToken }, secure) => {
    const before = sessionTokenOf(request);
    if (before !== undefined) {
      await accounts.signOut(before);
    }
    setSessionCookie(request, response, sessionToken, secure);
  };

  const tools = { router, limits, requireUser, requireWorkspace, startSession };
  if (shared === undefined) {
    addPasswordRoutes(tools, { accounts, people });
  } else {
    addSharedServerRoutes(tools, shared, { accounts, people, workspaces });
  }
  addSharedRunRoutes(tools, sharedRuns);
  addReviewRoutes(tools, { scores, accounts });
  addAlertRoutes(tools, alerts, shared?.publicUrl);
  if (billing !== undefined) {
    addPlanRoutes(tools, billing);
  }

  /**
   * Who is signed in; and when nobody is, whether the server still has to be
   * set up. `shared`: how people sign in, null for with a password.
   */
  router.get("/session", async (request, response) => {
    const sessionToken = sessionTokenOf(request);
    const user = sessionToken === undefined ? null : await accounts.findUser(sessionToken);
    if (user === null) {
      clearSessionCookie(request, response);
    }
    response.json({
      user,
      setupNeeded: user === null && shared === undefined && (await accounts.setupNeeded()),
      shared:
        shared === undefined
          ? null
          : { signInWith: PROVIDERS.filter((at) => shared.providers[at] !== undefined), signUp: shared.signUp, termsUrl: shared.termsUrl, privacyUrl: shared.privacyUrl },
    });
  });

  router.post("/sign-out", async (request, response) => {
    const sessionToken = sessionTokenOf(request);
    if (sessionToken !== undefined) {
      await accounts.signOut(sessionToken);
    }
    clearSessionCookie(request, response);
    response.status(204).end();
  });

  router.post("/sign-out-everywhere", async (request, response) => {
    const { user } = await requireUser(request);
    await accounts.signOutEverywhere(user);
    clearSessionCookie(request, response);
    response.status(204).end();
  });

  router.get("/account", async (request, response) => {
    const { user, sessionToken } = await requireUser(request);
    response.json({
      user,
      otherSessions: await accounts.otherSessions(user, sessionToken),
      ...(shared === undefined ? {} : { signIns: await shared.identities.waysOf(user) }),
    });
  });

  /** The person's workspaces, with what they are in each, and every project in them. */
  router.get("/workspaces", async (request, response) => {
    const { user } = await requireUser(request);
    response.json(await accounts.workspacesOf(user));
  });

  router.post("/workspaces/:workspaceId/projects", async (request, response) => {
    const workspaceId = await requireWorkspace(request);
    const { name } = parseForm(request.body, { name: fields.name });
    response.status(201).json({ project: await accounts.addProject(workspaceId, name) });
  });

  /** What the workspace recorded this month, what it keeps, and the most it can. */
  router.get("/workspaces/:workspaceId/usage", async (request, response) => {
    response.json(await usage.of(await requireWorkspace(request)));
  });

  /** Every run of the workspace, in one file: see runsFile. */
  router.get("/workspaces/:workspaceId/runs.jsonl", async (request, response) => {
    const { user } = await requireUser(request);
    await runs.download(user, await requireWorkspace(request), async (name, lines) => {
      // With the ' of a keyboard, for whoever types the name in a command.
      response.attachment(`${name.replaceAll("’", "'")} runs ${new Date().toISOString().slice(0, 10)}.jsonl`);
      response.type("application/x-ndjson").vary("Accept-Encoding");
      const text = Readable.from(lines, { highWaterMark: 1 });
      try {
        if (request.acceptsEncodings("gzip", "identity") === "gzip") {
          response.setHeader("Content-Encoding", "gzip");
          await pipeline(text, createGzip({ level: GZIP_LEVEL }), response);
        } else {
          await pipeline(text, response);
        }
      } catch (error) {
        // The browser went away, or the person cancelled it.
        if (!(error instanceof Error && "code" in error && error.code === "ERR_STREAM_PREMATURE_CLOSE")) {
          throw error;
        }
      }
    });
  });

  router.delete("/projects/:projectId/traces/:traceId", async (request, response) => {
    const { user } = await requireUser(request);
    const projectId = idIn(request.params.projectId, "No project has this id");
    const { traceId } = request.params;
    if (!isTraceId(traceId)) {
      throw new NotFoundError("No run has this id");
    }
    await runs.delete(user, projectId, traceId);
    response.status(204).end();
  });

  /** With ?olderThanDays, in the address for the reason revokeKeys below is. 0 deletes every run. */
  router.delete("/projects/:projectId/traces", async (request, response) => {
    const { user } = await requireUser(request);
    const projectId = idIn(request.params.projectId, "No project has this id");
    const { olderThanDays } = request.query;
    if (typeof olderThanDays !== "string" || !/^\d{1,5}$/.test(olderThanDays) || Number(olderThanDays) > MAX_RETENTION_DAYS) {
      throw fieldError("olderThanDays", `Must be a whole number from 0 to ${MAX_RETENTION_DAYS}.`);
    }
    response.json(await runs.deleteOlderThan(user, projectId, Number(olderThanDays)));
  });

  router.post("/projects/:projectId/sample-runs", async (request, response) => {
    const { user } = await requireUser(request);
    await samples.load(user, idIn(request.params.projectId, "No project has this id"));
    response.status(204).end();
  });

  router.delete("/projects/:projectId/sample-runs", async (request, response) => {
    const { user } = await requireUser(request);
    await samples.delete(user, idIn(request.params.projectId, "No project has this id"));
    response.status(204).end();
  });

  /** Which project a run is in: a link to one does not say. */
  router.get("/traces/:traceId", async (request, response) => {
    const { user } = await requireUser(request);
    const { traceId } = request.params;
    const projectId = isTraceId(traceId) ? await accounts.findProjectOfTrace(user, traceId) : null;
    if (projectId === null) {
      throw new NotFoundError("No project has this trace");
    }
    response.json({ projectId });
  });

  router.get("/projects/:projectId/keys", async (request, response) => {
    const { user } = await requireUser(request);
    const projectId = idIn(request.params.projectId, "No project has this id");
    response.json({ keys: await keys.list(user, projectId) });
  });

  router.post("/projects/:projectId/keys", async (request, response) => {
    const { user } = await requireUser(request);
    const projectId = idIn(request.params.projectId, "No project has this id");
    const { name } = parseForm(request.body, { name: fields.name });
    const { key, listed } = await keys.make(user, projectId, name);
    response.status(201).json({ key, listed });
  });

  router.delete("/keys/:keyId", async (request, response) => {
    const { user } = await requireUser(request);
    await keys.revoke(user, idIn(request.params.keyId, "No key has this id"));
    response.status(204).end();
  });

  router.get("/workspaces/:workspaceId/people", async (request, response) => {
    response.json(await people.list(await requireWorkspace(request, { ownerOnly: true })));
  });

  router.delete("/workspaces/:workspaceId/people/:personId", async (request, response) => {
    const workspaceId = await requireWorkspace(request, { ownerOnly: true });
    const personId = idIn(request.params.personId, "No one here has this id");
    // In the address, not a body: what is on the way may drop a DELETE's body, and the keys would silently live on.
    const { revokeKeys = "false" } = request.query;
    if (revokeKeys !== "true" && revokeKeys !== "false") {
      throw fieldError("revokeKeys", "Must be true or false.");
    }
    await people.remove(workspaceId, personId, { revokeKeys: revokeKeys === "true" });
    response.status(204).end();
  });

  router.post("/workspaces/:workspaceId/invites", async (request, response) => {
    response.status(201).json(await people.invite(await requireWorkspace(request, { ownerOnly: true })));
  });

  router.delete("/workspaces/:workspaceId/invites/:inviteId", async (request, response) => {
    const workspaceId = await requireWorkspace(request, { ownerOnly: true });
    await people.cancelInvite(workspaceId, idIn(request.params.inviteId, "No invite has this id"));
    response.status(204).end();
  });

  /** Before the form is shown: who invited to what, or nulls when the link no longer works. */
  router.post("/join/check", async (request, response) => {
    const { token } = parseForm(request.body, { token: fields.token });
    response.json((await people.inviteOf(token)) ?? { invitedBy: null, workspace: null });
  });

  // Here, so that no /api path reaches what the app mounts later: CORS, above all.
  router.use(notFoundHandler);

  return router;
}
