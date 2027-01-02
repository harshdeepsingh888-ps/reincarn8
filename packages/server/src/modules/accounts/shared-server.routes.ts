import { PROVIDER_NAMES, PROVIDERS, type ProviderName, type SignUp } from "../../config/sign-in-settings";
import { describeError } from "../../middleware/error.middleware";
import { NotFoundError, RateLimitedError, UnauthorizedError } from "../../shared/errors";
import { isRecord } from "../../shared/validation";
import type { RouteTools } from "./accounts.routes";
import { LINK_ENDED, type AccountsService } from "./accounts.service";
import { fields, parseForm } from "./accounts.validation";
import type { EntryProblem, IdentitiesService } from "./identities.service";
import { ProviderError, type Provider, type ProviderProblem } from "./identity";
import type { PeopleService } from "./people.service";
import { clearSessionCookie, sessionTokenOf } from "./session-cookie";
import { beginFlow, endFlow, type Errand, type SignInFlow } from "./sign-in-flow";
import type { WorkspacesService } from "./workspaces.service";

/** Where GitHub or Google sends people back to, on the server's public address. */
export const callbackPath = (at: ProviderName) => `/api/${at}/callback`;

/** A server that many teams share: people sign in with GitHub or Google, instead of with a password. */
export interface SharedServer {
  /** At least one. */
  providers: Partial<Record<ProviderName, Provider>>;
  identities: IdentitiesService;
  /** The server's public address, which says whether browsers reach it over HTTPS. */
  publicUrl: string;
  signUp: SignUp;
  /** What people agree to by signing in; null for nothing. */
  termsUrl: string | null;
  privacyUrl: string | null;
}

/** Why someone came back without being signed in, or without the way in they wanted to add, for the viewer to put in words. */
type Problem = EntryProblem | ProviderProblem | "cancelled" | "limited" | "server" | "taken";

/**
 * What only a server that many teams share has: the way to GitHub or Google
 * and back, and workspaces and accounts that people make and delete
 * themselves.
 */
export function addSharedServerRoutes(tools: RouteTools, shared: SharedServer, services: { accounts: AccountsService; people: PeopleService; workspaces: WorkspacesService }): void {
  for (const at of PROVIDERS) {
    const provider = shared.providers[at];
    if (provider !== undefined) {
      addSignInRoutes(tools, at, provider, shared, services);
    }
  }
  addOwnRoutes(tools, shared, services);
}

/** There and back, for one of the two. */
function addSignInRoutes(
  { router, limits, requireUser, startSession }: RouteTools,
  at: ProviderName,
  provider: Provider,
  { identities, publicUrl }: SharedServer,
  { accounts, people }: { accounts: AccountsService; people: PeopleService },
): void {
  const secure = publicUrl.startsWith("https:");

  /**
   * Begins a sign-in: the page to go to. A POST from the viewer's own page,
   * so that no other site can begin one, and an invite's token stays out of
   * addresses. With `connect` it is for the account that is signed in.
   */
  router.post(`/${at}`, async (request, response) => {
    const errand: Errand = {};
    if (isRecord(request.body) && request.body.connect === true && Object.keys(request.body).length === 1) {
      errand.connect = (await requireUser(request)).sessionToken;
    } else if (isRecord(request.body) && Object.hasOwn(request.body, "invite")) {
      const { invite } = parseForm(request.body, { invite: fields.token });
      await limits.attempt(request, undefined, async () => {
        if ((await people.inviteOf(invite)) === null) {
          throw new NotFoundError(LINK_ENDED);
        }
      });
      errand.invite = invite;
    } else {
      parseForm(request.body, {});
    }
    const { state, verifier } = beginFlow(response, at, secure, errand);
    // Someone who is signed in here wants another account than the one they would get without a question.
    const chooseAccount = sessionTokenOf(request) !== undefined;
    response.json({ url: provider.signInUrl(state, verifier, { chooseAccount }) });
  });

  const identityOf = async (code: string, { verifier }: SignInFlow) => {
    try {
      return await provider.accountOf(code, verifier);
    } catch (error) {
      // Counts as a wrong attempt: each one makes this server ask GitHub or Google.
      throw error instanceof ProviderError && error.problem === "expired" ? new UnauthorizedError(error.message) : error;
    }
  };

  const failedToSignIn = (why: string) => console.error(`Signing in with ${PROVIDER_NAMES[at]} failed: ${why}`);

  const problemOf = (error: unknown): Problem => {
    if (error instanceof UnauthorizedError) {
      return "expired";
    }
    if (error instanceof RateLimitedError) {
      return "limited";
    }
    if (error instanceof ProviderError) {
      if (error.problem === "unreachable") {
        failedToSignIn(error.message);
      }
      return error.problem;
    }
    describeError(error);
    return "server";
  };

  /** The browser, back from there. A page of the viewer is always the answer, never an address from the request. */
  router.get(`/${at}/callback`, async (request, response) => {
    const flow = endFlow(request, response, at, secure);
    const failed = (problem: Problem) => {
      const query = `problem=${problem}&at=${at}`;
      if (flow?.connect !== undefined) {
        response.redirect(303, `/settings/account?${query}`);
      } else {
        // After the #, as in the link they came with.
        response.redirect(303, flow?.invite === undefined ? `/sign-in?${query}` : `/join?${query}#${flow.invite}`);
      }
    };
    if (flow === null) {
      failed("expired");
      return;
    }
    const { code, error } = request.query;
    if (typeof code !== "string" || code === "") {
      if (error !== "access_denied") {
        failedToSignIn(`it sent someone back with ${typeof error === "string" && /^[a-z_]{1,60}$/.test(error) ? error : "no code"}`);
      }
      failed(error === "access_denied" ? "cancelled" : "unreachable");
      return;
    }
    try {
      const identity = await limits.attempt(request, undefined, () => identityOf(code, flow));
      if (flow.connect !== undefined) {
        const user = await accounts.findUser(flow.connect);
        if (user === null) {
          failed("expired");
        } else if (await identities.connect(user, at, identity)) {
          response.redirect(303, `/settings/account?connected=${at}`);
        } else {
          failed("taken");
        }
        return;
      }
      const entry = await identities.enter(at, identity, flow.invite);
      if (entry.problem !== undefined) {
        failed(entry.problem);
        return;
      }
      await startSession(request, response, entry, secure);
      response.redirect(303, entry.joined === undefined ? "/sign-in" : `/sign-in?joined=${entry.joined}`);
    } catch (caught) {
      failed(problemOf(caught));
    }
  });
}

/** What people do with their own account and workspaces there. */
function addOwnRoutes(
  { router, limits, requireUser, requireWorkspace }: RouteTools,
  { identities }: SharedServer,
  { accounts, workspaces }: { accounts: AccountsService; workspaces: WorkspacesService },
): void {
  for (const at of PROVIDERS) {
    /** Also for one that this server no longer has: nobody gets in with it, and it can go. */
    router.delete(`/account/${at}`, async (request, response) => {
      const { user } = await requireUser(request);
      await identities.disconnect(user, at);
      response.status(204).end();
    });
  }

  /** The name alone: the address is GitHub's or Google's to change. */
  router.patch("/account", async (request, response) => {
    const { user } = await requireUser(request);
    response.json({ user: await accounts.updateAccount(user, parseForm(request.body, { name: fields.name })) });
  });

  router.delete("/account", async (request, response) => {
    const { user } = await requireUser(request);
    await workspaces.deleteAccount(user);
    clearSessionCookie(request, response);
    response.status(204).end();
  });

  router.post("/workspaces", async (request, response) => {
    const { user } = await requireUser(request);
    const { name } = parseForm(request.body, { name: fields.name });
    response.status(201).json({ workspace: await workspaces.make(user, name) });
  });

  /** How much is in a workspace, for whoever is about to delete it. */
  router.get("/workspaces/:workspaceId", async (request, response) => {
    response.json({ contents: await workspaces.contents(await requireWorkspace(request, { ownerOnly: true })) });
  });

  router.patch("/workspaces/:workspaceId", async (request, response) => {
    const workspaceId = await requireWorkspace(request, { ownerOnly: true });
    await workspaces.rename(workspaceId, parseForm(request.body, { name: fields.name }).name);
    response.status(204).end();
  });

  router.delete("/workspaces/:workspaceId", async (request, response) => {
    const workspaceId = await requireWorkspace(request, { ownerOnly: true });
    const { user } = await requireUser(request);
    await workspaces.delete(user, workspaceId);
    response.status(204).end();
  });

  router.post("/workspaces/:workspaceId/leave", async (request, response) => {
    const workspaceId = await requireWorkspace(request);
    const { user } = await requireUser(request);
    await workspaces.leave(user, workspaceId);
    response.status(204).end();
  });

  /** Joins as the person who is signed in. */
  router.post("/join", async (request, response) => {
    const { user } = await requireUser(request);
    const { token } = parseForm(request.body, { token: fields.token });
    response.json(await limits.attempt(request, undefined, () => workspaces.accept(user, token)));
  });
}
