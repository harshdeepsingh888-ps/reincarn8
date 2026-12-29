import type { RouteTools } from "./accounts.routes";
import type { AccountsService } from "./accounts.service";
import { fields, idIn, parseForm } from "./accounts.validation";
import type { PeopleService } from "./people.service";

/** What only a server that signs people in with a password has: the first account, passwords, and links that reset one. */
export function addPasswordRoutes(
  { router, limits, requireUser, requireWorkspace, startSession }: RouteTools,
  { accounts, people }: { accounts: AccountsService; people: PeopleService },
): void {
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

  router.post("/workspaces/:workspaceId/people/:personId/reset-link", async (request, response) => {
    const workspaceId = await requireWorkspace(request, { ownerOnly: true });
    response.status(201).json(await people.resetLink(workspaceId, idIn(request.params.personId, "No one here has this id")));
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
}
