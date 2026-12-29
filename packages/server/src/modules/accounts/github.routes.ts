import type { SignUp } from "../../config/github-settings";
import { describeError } from "../../middleware/error.middleware";
import { NotFoundError, RateLimitedError, UnauthorizedError } from "../../shared/errors";
import { isRecord } from "../../shared/validation";
import type { RouteTools } from "./accounts.routes";
import { LINK_ENDED, type AccountsService } from "./accounts.service";
import { fields, parseForm } from "./accounts.validation";
import type { EntryProblem, GitHubAccountsService } from "./github-accounts.service";
import { GitHubError, type GitHub, type GitHubProblem } from "./github";
import type { PeopleService } from "./people.service";
import { clearSessionCookie, sessionTokenOf } from "./session-cookie";
import { beginFlow, endFlow, type SignInFlow } from "./sign-in-flow";
import type { WorkspacesService } from "./workspaces.service";

/** Where GitHub sends people back to, on the server's public address. */
export const GITHUB_CALLBACK_PATH = "/api/github/callback";

/** Signing in with GitHub, instead of with a password. */
export interface GitHubSignIn {
  github: GitHub;
  accounts: GitHubAccountsService;
  /** The server's public address, which says whether browsers reach it over HTTPS. */
  publicUrl: string;
  signUp: SignUp;
  /** What people agree to by signing in; null for nothing. */
  termsUrl: string | null;
  privacyUrl: string | null;
}

/** Why someone came back from GitHub without being signed in, for the viewer to put in words. */
type Problem = EntryProblem | GitHubProblem | "cancelled" | "limited" | "server";

/**
 * What only a server that signs people in with GitHub has, which is one that
 * many teams share: the way there and back, and workspaces and accounts that
 * people make and delete themselves.
 */
export function addGitHubRoutes(
  { router, limits, requireUser, requireWorkspace, startSession }: RouteTools,
  { github, accounts: entries, publicUrl }: GitHubSignIn,
  { accounts, people, workspaces }: { accounts: AccountsService; people: PeopleService; workspaces: WorkspacesService },
): void {
  const secure = publicUrl.startsWith("https:");

  /**
   * Begins a sign-in: the page on GitHub to go to. A POST from the viewer's
   * own page, so that no other site can begin one, and an invite's token
   * stays out of addresses.
   */
  router.post("/github", async (request, response) => {
    const withInvite = isRecord(request.body) && Object.hasOwn(request.body, "invite");
    const invite = withInvite ? parseForm(request.body, { invite: fields.token }).invite : undefined;
    if (!withInvite) {
      parseForm(request.body, {});
    } else if (invite !== undefined) {
      await limits.attempt(request, undefined, async () => {
        if ((await people.inviteOf(invite)) === null) {
          throw new NotFoundError(LINK_ENDED);
        }
      });
    }
    const { state, verifier } = beginFlow(response, secure, invite);
    // Someone who is signed in here wants another account than the one GitHub would take.
    const chooseAccount = sessionTokenOf(request) !== undefined;
    response.json({ url: github.signInUrl(state, verifier, { chooseAccount }) });
  });

  const enter = async (code: string, { verifier, invite }: SignInFlow) => {
    try {
      return await entries.enter(await github.accountOf(code, verifier), invite);
    } catch (error) {
      // Counts as a wrong attempt: each one makes this server ask GitHub.
      throw error instanceof GitHubError && error.problem === "expired" ? new UnauthorizedError(error.message) : error;
    }
  };

  const problemOf = (error: unknown): Problem => {
    if (error instanceof UnauthorizedError) {
      return "expired";
    }
    if (error instanceof RateLimitedError) {
      return "limited";
    }
    if (error instanceof GitHubError) {
      if (error.problem === "unreachable") {
        console.error(`Signing in with GitHub failed: ${error.message}`);
      }
      return error.problem;
    }
    describeError(error);
    return "server";
  };

  /** The browser, back from GitHub. A page of the viewer is always the answer, never an address from the request. */
  router.get("/github/callback", async (request, response) => {
    const flow = endFlow(request, response, secure);
    const failed = (problem: Problem) =>
      // After the #, as in the link they came with.
      response.redirect(303, flow?.invite === undefined ? `/sign-in?problem=${problem}` : `/join?problem=${problem}#${flow.invite}`);
    if (flow === null) {
      failed("expired");
      return;
    }
    const { code, error } = request.query;
    if (typeof code !== "string" || code === "") {
      if (error !== "access_denied") {
        const reason = typeof error === "string" && /^[a-z_]{1,60}$/.test(error) ? error : "no code";
        console.error(`Signing in with GitHub failed: it sent someone back with ${reason}`);
      }
      failed(error === "access_denied" ? "cancelled" : "unreachable");
      return;
    }
    try {
      const entry = await limits.attempt(request, undefined, () => enter(code, flow));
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

  /** The name alone: the address is GitHub's to change. */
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
