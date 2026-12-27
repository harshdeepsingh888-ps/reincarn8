import express, { Router, type Request, type Response } from "express";

import { notFoundHandler } from "../../middleware/error.middleware";
import { sameOriginOnly } from "../../middleware/same-origin";
import { ForbiddenError, NotFoundError, UnauthorizedError } from "../../shared/errors";
import { isUuid } from "../../shared/validation";
import { isTraceId } from "../tracing/span-validation";
import type { User } from "./accounts.repo";
import type { AccountsService, SignedIn } from "./accounts.service";
import { fieldError, fields, parseForm } from "./accounts.validation";
import type { KeysService } from "./keys.service";
import type { PeopleService } from "./people.service";
import { clearSessionCookie, sessionTokenOf, setSessionCookie } from "./session-cookie";
import { SignInLimits, type SignInLimitSettings } from "./sign-in-limits";

/** The largest form is a few hundred bytes. */
const MAX_BODY = "10kb";

export interface AccountsRouterDeps {
  accounts: AccountsService;
  keys: KeysService;
  people: PeopleService;
  /** The limit on wrong passwords, codes and links. Always on. */
  signInLimits?: SignInLimitSettings;
}

/** An id from the path, or a 404: what is not a UUID is no id of ours. */
function idIn(value: unknown, message: string): string {
  if (!isUuid(value)) {
    throw new NotFoundError(message);
  }
  return value;
}

/**
 * Routes under /api: what the viewer's own pages use to make accounts, sign
 * in and change settings. A person's session is their credential here, never
 * an API key. Only the server's own pages may call them, whatever
 * REINCARN8_CORS_ORIGINS says.
 */
export function createAccountsRouter({ accounts, keys, people, signInLimits }: AccountsRouterDeps): Router {
  const router = Router();
  const limits = new SignInLimits(signInLimits);

  router.use(sameOriginOnly, express.json({ limit: MAX_BODY }));

  /** The signed-in account and its session, or a 401. */
  const requireUser = async (request: Request): Promise<{ user: User; sessionToken: string }> => {
    const sessionToken = sessionTokenOf(request);
    const user = sessionToken === undefined ? null : await accounts.findUser(sessionToken);
    if (user === null || sessionToken === undefined) {
      throw new UnauthorizedError("Sign in first");
    }
    return { user, sessionToken };
  };

  const requireOwner = async (request: Request): Promise<void> => {
    if ((await requireUser(request)).user.role !== "owner") {
      throw new ForbiddenError("Only the owner of this server can do this.");
    }
  };

  /** Signs the browser in. A session it had until now, of this account or another, ends. */
  const startSession = async (request: Request, response: Response, { sessionToken }: SignedIn): Promise<void> => {
    const before = sessionTokenOf(request);
    if (before !== undefined) {
      await accounts.signOut(before);
    }
    setSessionCookie(request, response, sessionToken);
  };

  /** Who is signed in; and when nobody is, whether the server still has to be set up. */
  router.get("/session", async (request, response) => {
    const sessionToken = sessionTokenOf(request);
    const user = sessionToken === undefined ? null : await accounts.findUser(sessionToken);
    if (user === null) {
      clearSessionCookie(request, response);
    }
    response.json({ user, setupNeeded: user === null && (await accounts.setupNeeded()) });
  });

  router.post("/setup", async (request, response) => {
    const form = parseForm(request.body, {
      code: fields.code,
      name: fields.name,
      email: fields.email,
      password: fields.newPassword,
    });
    const signedIn = await limits.attempt(request, undefined, () => accounts.createOwner(form));
    await startSession(request, response, signedIn);
    response.status(201).json({ user: signedIn.user });
  });

  router.post("/sign-in", async (request, response) => {
    const form = parseForm(request.body, { email: fields.email, password: fields.password });
    const signedIn = await limits.attempt(request, form.email, () => accounts.signIn(form));
    await startSession(request, response, signedIn);
    response.json({ user: signedIn.user });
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
    response.json({ user, otherSessions: await accounts.otherSessions(user, sessionToken) });
  });

  router.patch("/account", async (request, response) => {
    const { user } = await requireUser(request);
    const form = parseForm(request.body, { name: fields.name, email: fields.email });
    response.json({ user: await accounts.updateAccount(user, form) });
  });

  router.post("/account/password", async (request, response) => {
    const { user, sessionToken } = await requireUser(request);
    const form = parseForm(request.body, { currentPassword: fields.currentPassword, newPassword: fields.newPassword });
    await limits.attempt(request, user.email, () => accounts.changePassword(user, sessionToken, form));
    response.status(204).end();
  });

  /** Before the form is shown: whether the link the person opened still works. */
  router.post("/reset/check", async (request, response) => {
    const { token } = parseForm(request.body, { token: fields.token });
    response.json({ works: await accounts.resetLinkWorks(token) });
  });

  router.post("/reset", async (request, response) => {
    const form = parseForm(request.body, { token: fields.token, password: fields.newPassword });
    const signedIn = await limits.attempt(request, undefined, () => accounts.resetPassword(form));
    await startSession(request, response, signedIn);
    response.json({ user: signedIn.user });
  });

  /** Every project on the server: an account sees them all. */
  router.get("/projects", async (request, response) => {
    await requireUser(request);
    response.json({ projects: await accounts.listProjects() });
  });

  router.post("/projects", async (request, response) => {
    await requireUser(request);
    const { name } = parseForm(request.body, { name: fields.name });
    response.status(201).json({ project: await accounts.addProject(name) });
  });

  /** Which project a run is in: a link to one does not say. */
  router.get("/traces/:traceId", async (request, response) => {
    await requireUser(request);
    const { traceId } = request.params;
    const projectId = isTraceId(traceId) ? await accounts.findProjectOfTrace(traceId) : null;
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

  router.get("/people", async (request, response) => {
    await requireOwner(request);
    response.json(await people.list());
  });

  router.delete("/people/:personId", async (request, response) => {
    await requireOwner(request);
    const personId = idIn(request.params.personId, "No one here has this id");
    // In the address, not a body: what is on the way may drop a DELETE's body, and the keys would silently live on.
    const { revokeKeys = "false" } = request.query;
    if (revokeKeys !== "true" && revokeKeys !== "false") {
      throw fieldError("revokeKeys", "Must be true or false.");
    }
    await people.remove(personId, { revokeKeys: revokeKeys === "true" });
    response.status(204).end();
  });

  router.post("/people/:personId/reset-link", async (request, response) => {
    await requireOwner(request);
    response.status(201).json(await people.resetLink(idIn(request.params.personId, "No one here has this id")));
  });

  router.post("/invites", async (request, response) => {
    await requireOwner(request);
    response.status(201).json(await people.invite());
  });

  router.delete("/invites/:inviteId", async (request, response) => {
    await requireOwner(request);
    await people.cancelInvite(idIn(request.params.inviteId, "No invite has this id"));
    response.status(204).end();
  });

  /** Before the form is shown: who invited, or null when the link no longer works. */
  router.post("/join/check", async (request, response) => {
    const { token } = parseForm(request.body, { token: fields.token });
    response.json({ invitedBy: await people.invitedBy(token) });
  });

  router.post("/join", async (request, response) => {
    const form = parseForm(request.body, {
      token: fields.token,
      name: fields.name,
      email: fields.email,
      password: fields.newPassword,
    });
    const signedIn = await limits.attempt(request, undefined, () => people.join(form));
    await startSession(request, response, signedIn);
    response.status(201).json({ user: signedIn.user });
  });

  // Here, so that no /api path reaches what the app mounts later: CORS, above all.
  router.use(notFoundHandler);

  return router;
}
