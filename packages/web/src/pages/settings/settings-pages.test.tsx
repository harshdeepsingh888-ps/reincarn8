import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { Person } from "../../api/account";
import { API_KEY_STORAGE_KEY } from "../../connection/storage";
import {
  accountServer,
  ASHA,
  DEV,
  listedKey,
  MAIN,
  NEW_KEY,
  NEW_LINES,
  NEW_TOKEN,
  PASSWORD,
  project,
  refusal,
  run,
  type AccountServer,
} from "../../test/account-server";
import { connectedStorage, memoryStorage, renderApp } from "../../test/helpers";

function open(path: string, server: AccountServer, storage = memoryStorage()) {
  return { user: userEvent.setup(), storage, ...renderApp(path, { fetchImpl: server.fetchImpl, storage }) };
}

const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
const inHeader = () => within(screen.getByRole("banner"));
const menu = () =>
  within(screen.getByRole("navigation", { name: "Main" }))
    .getAllByRole("link")
    .map(({ textContent }) => textContent);
const row = (name: RegExp) => screen.findByRole("row", { name });

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;
const owner: Person = { ...ASHA, role: "owner", lastSeenAt: ago(0), keys: 1 };
const member: Person = { ...DEV, role: "member", lastSeenAt: ago(3 * HOUR), keys: 0 };

describe("the way to Settings", () => {
  test("from the menu, to the keys of the project shown; the runs are the other way", async () => {
    const { user, router } = open("/", accountServer({ user: ASHA }));
    await heading("Traces");
    expect(inHeader().getByRole("link", { name: "Traces" })).toHaveAttribute("aria-current", "page");
    await user.click(inHeader().getByRole("link", { name: "API keys" }));

    expect(await heading("API keys")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings/keys");
    expect(inHeader().getByRole("link", { name: "API keys" })).toHaveAttribute("aria-current", "page");
    expect(inHeader().getByRole("link", { name: "Traces" })).not.toHaveAttribute("aria-current");
    await waitFor(() => expect(document.title).toBe("API keys · Reincarn8"));
    expect(menu()).toEqual(["Traces", "Trends", "Tests", "API keys", "Alerts", "Shared runs", "Usage", "People"]);
    await user.click(inHeader().getByRole("link", { name: "Traces" }));
    expect(await heading("Traces")).toBeInTheDocument();
  });

  test("the menu goes to the person's account, and /settings to the keys", async () => {
    const { user, router } = open("/settings", accountServer({ user: ASHA }));
    await heading("API keys");
    expect(router.state.location.pathname).toBe("/settings/keys");
    await user.click(button("Asha, your account"));
    await user.click(screen.getByRole("link", { name: "Your account" }));
    expect(await heading("Your account")).toBeInTheDocument();
    expect(screen.queryByText("Owner of this server")).not.toBeInTheDocument();
  });

  test("a member has no page about people, and the server is not asked for one", async () => {
    const server = accountServer({ user: DEV });
    const { router } = open("/settings/people", server);
    await heading("API keys");
    expect(router.state.location.pathname).toBe("/settings/keys");
    expect(menu()).toEqual(["Traces", "Trends", "Tests", "API keys", "Alerts", "Shared runs", "Usage"]);
    expect(server.calls.some(({ url }) => url.pathname === "/api/workspaces/w-main/people")).toBe(false);
  });

  test("someone in two workspaces: projects by workspace, and People only where they are the owner", async () => {
    const server = accountServer({
      user: ASHA,
      workspaces: [
        { id: MAIN, name: "Main", role: "owner" },
        { id: "w2", name: "Ravi and co", role: "member" },
      ],
      projects: [project("default"), project("quiz", null, "w2")],
      people: [owner, member],
    });
    const { user, router } = open("/settings/people", server);
    await heading("People");
    expect(screen.getByText("Everyone here can see every run in Main.")).toBeInTheDocument();
    const picker = screen.getByRole("combobox", { name: "Project" });
    const names = (group: string) =>
      within(within(picker).getByRole("group", { name: group })).getAllByRole("option").map(({ textContent }) => textContent);
    expect([names("Main"), names("Ravi and co")]).toEqual([["default"], ["quiz"]]);

    await user.selectOptions(picker, "quiz");
    await heading("API keys");
    expect(router.state.location.pathname).toBe("/settings/keys");
    expect(menu()).toEqual(["Traces", "Trends", "Tests", "API keys", "Alerts", "Shared runs", "Usage"]);
    await user.click(button("Asha, your account"));
    expect(screen.getByText("Member of Ravi and co")).toBeInTheDocument();

    // A new project goes into the workspace shown.
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), "New project…");
    const made = within(await dialog("New project in Ravi and co"));
    await user.type(made.getByRole("textbox", { name: "Name" }), "agents");
    await user.click(made.getByRole("button", { name: "Make the project" }));
    await waitFor(() => expect(server.changes()).toContain("POST /api/workspaces/w2/projects"));
    await waitFor(() => expect(router.state.location.pathname).toBe("/start"));
    expect(names("Ravi and co")).toEqual(["agents", "quiz"]);
  });

  test("with an API key there are the runs only, and the way out", async () => {
    const server = accountServer({ answers: { "/v1/traces": () => Response.json({ traces: [run()], nextCursor: null }) } });
    const { router } = open("/settings/keys", server, connectedStorage());
    await heading("Traces");
    expect(router.state.location.pathname).toBe("/");
    expect(menu()).toEqual(["Traces", "Trends", "Tests"]);
    await screen.findByRole("link", { name: "weather-agent" });
    expect(screen.queryByRole("link", { name: "Set up an agent" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
    expect(button("Disconnect")).toBeInTheDocument();
  });

  test("signed out: through signing in, and back; an address with nothing at it says so", async () => {
    const { user, router } = open("/settings/account", accountServer());
    await heading("Sign in");
    await user.type(screen.getByRole("textbox", { name: "Email" }), ASHA.email);
    await user.type(screen.getByLabelText("Password", { selector: "input" }), PASSWORD);
    await user.click(button("Sign in"));
    expect(await heading("Your account")).toBeInTheDocument();
    await router.navigate("/settings/nothing");
    expect(await heading("Page not found")).toBeInTheDocument();
  });
});

describe("API keys", () => {
  const keys = () => ({
    "p-default": [
      listedKey("laptop", { lastUsedAt: ago(2 * 60_000) }),
      listedKey("github-ci", { prefix: "at_Zk81mWcd", madeBy: DEV.name, canRevoke: false }),
      listedKey(null, { id: "k0", prefix: "at_0aRt77Lp", madeBy: null }),
    ],
  });

  test("each has its name, how it starts, who made it and when it was last used", async () => {
    open("/settings/keys", accountServer({ user: DEV, keys: keys() }));
    const laptop = within(await row(/^laptop/));
    expect(laptop.getAllByRole("cell").slice(0, 3).map(({ textContent }) => textContent)).toEqual([
      "at_4fQ9xT2b…",
      "Asha Rao",
      "2 min ago",
    ]);
    const unnamed = within(await row(/^No name/));
    expect(unnamed.getAllByRole("cell").slice(1, 3).map(({ textContent }) => textContent)).toEqual(["This server", "Never"]);
    // Someone else's, for a member.
    expect(within(await row(/^github-ci/)).queryByRole("button")).not.toBeInTheDocument();
    expect(laptop.getByRole("button", { name: "Revoke laptop" })).toBeInTheDocument();
    expect(unnamed.getByRole("button", { name: "Revoke at_0aRt77Lp…" })).toBeInTheDocument();
  });

  test("a new key is hidden until Show, and stays until it is put away on purpose", async () => {
    const server = accountServer({ user: ASHA });
    const { user, storage } = open("/settings/keys", server);
    expect(await screen.findByText(/This project has no key that works/)).toBeInTheDocument();
    await user.click(button("Make a key"));
    await dialog("Make a key");
    expect(screen.getByRole("textbox", { name: "Where will you use it?" })).toHaveFocus();
    await user.keyboard(" laptop ");
    await user.click(button("Make the key"));

    const made = await dialog("Copy your key now");
    expect(document.body.innerHTML).not.toContain(NEW_KEY);
    await user.click(within(made).getByRole("button", { name: "Show the key" }));
    expect(within(made).getByText(NEW_KEY)).toBeInTheDocument();
    expect(within(made).getByText("laptop")).toBeInTheDocument();
    expect(made).toHaveTextContent("REINCARN8_API_KEY is the key, and REINCARN8_BASE_URL is http://127.0.0.1:3000.");
    expect(server.sent("/api/projects/p-default/keys")).toEqual([{ name: " laptop " }]);
    // A click beside it, which would lose the key for good.
    await user.click(made.parentElement as HTMLElement);
    expect(screen.getByText(NEW_KEY)).toBeInTheDocument();
    await user.click(button("Done"));

    expect(screen.queryByText(NEW_KEY)).not.toBeInTheDocument();
    expect(button("Make a key")).toHaveFocus();
    expect(await row(/laptop/)).toBeInTheDocument();
    expect([...storage.data.values()].join()).not.toContain(NEW_KEY);
  });

  test("a name the server refuses is said at the field", async () => {
    const server = accountServer({
      user: ASHA,
      answers: {
        "/api/projects/p-default/keys": (_url, init) =>
          init.method === "POST" ? refusal(400, "Check the form.", { name: "Enter a name." }) : Response.json({ keys: [] }),
      },
    });
    const { user } = open("/settings/keys", server);
    await heading("API keys");
    await user.click(button("Make a key"));
    await user.click(button("Make the key"));
    expect(await screen.findByText("Enter a name.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Where will you use it?" })).toHaveFocus());
  });

  test("revoking asks first; then the row is gone, and what was done has the focus", async () => {
    const server = accountServer({ user: ASHA, keys: keys() });
    const { user } = open("/settings/keys", server);
    await row(/^laptop/);
    await user.click(button("Revoke laptop"));
    await dialog("Revoke laptop?");
    await user.click(button("Keep it"));
    expect(server.changes()).toEqual([]);
    expect(button("Revoke laptop")).toHaveFocus();

    await user.click(button("Revoke laptop"));
    await user.click(button("Revoke the key"));
    await waitFor(() => expect(screen.queryByRole("row", { name: /^laptop/ })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("laptop is revoked.")).toHaveFocus());
    expect(server.changes()).toEqual(["DELETE /api/keys/k-laptop"]);
  });

  test("a key someone else revoked meanwhile: the reason stays in the dialog, and the list is new", async () => {
    const server = accountServer({ user: ASHA, keys: keys() });
    server.answers["/api/keys/k-laptop"] = () => refusal(404, "This key has been revoked already.");
    const { user } = open("/settings/keys", server);
    await row(/^laptop/);
    server.keys = {};
    await user.click(button("Revoke laptop"));
    await user.click(button("Revoke the key"));
    expect(await within(await dialog("Revoke laptop?")).findByRole("alert")).toHaveTextContent("This key has been revoked already.");
    expect(button("Revoke the key")).toHaveFocus();
    await user.click(button("Keep it"));
    expect(await screen.findByText(/This project has no key that works/)).toBeInTheDocument();
  });

  test("another project's keys show in place of this one's, without leaving Settings", async () => {
    const server = accountServer({
      user: ASHA,
      projects: [project("default"), project("quiz")],
      keys: { ...keys(), "p-quiz": [listedKey("quiz-laptop")] },
    });
    const { user, router } = open("/settings/keys", server);
    await row(/^laptop/);
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), "quiz");
    expect(await row(/^quiz-laptop/)).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: /^laptop/ })).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings/keys");
  });

  test("the first run's key is not offered again once it is revoked", async () => {
    const server = accountServer({ setupNeeded: true });
    const { user, router } = open("/create-account#the-code", server);
    await heading("Create your account");
    await user.type(screen.getByRole("textbox", { name: "Your name" }), "Asha Rao");
    await user.type(screen.getByRole("textbox", { name: "Email" }), ASHA.email);
    await user.type(screen.getByLabelText("Password", { selector: "input" }), PASSWORD);
    await user.click(button("Create account"));
    expect(await screen.findByText(NEW_LINES)).toBeInTheDocument();

    await router.navigate("/settings/keys");
    await user.click(await screen.findByRole("button", { name: "Revoke first run" }));
    await user.click(button("Revoke the key"));
    await screen.findByText("first run is revoked.");
    await router.navigate("/start");
    await heading("Record your first run");
    expect(button("Make a key")).toBeInTheDocument();
    expect(screen.queryByText(NEW_LINES)).not.toBeInTheDocument();
  });

  test("a list that can't be loaded says why, and is asked for again", async () => {
    const server = accountServer({ user: ASHA, keys: keys() });
    server.answers["/api/projects/p-default/keys"] = () => refusal(503, "The database is starting.");
    const { user } = open("/settings/keys", server);
    expect(await screen.findByText("The database is starting.")).toBeInTheDocument();
    server.answers = {};
    await user.click(button("Retry"));
    expect(await row(/^laptop/)).toBeInTheDocument();
  });

  test("a session that ended leads to signing in, from a list and from a form", async () => {
    const ended = accountServer({ user: ASHA, answers: { "/api/projects/p-default/keys": () => refusal(401, "Sign in first") } });
    const list = open("/settings/keys", ended);
    expect(await heading("Sign in")).toBeInTheDocument();
    expect(screen.getByText("You were signed out. Sign in again to go on.")).toBeInTheDocument();
    list.unmount();

    const server = accountServer({ user: ASHA });
    const { user } = open("/settings/account", server);
    await heading("Your account");
    server.answers["/api/account"] = () => refusal(401, "Sign in first");
    await user.click(button("Save"));
    expect(await heading("Sign in")).toBeInTheDocument();
  });
});

describe("people", () => {
  const server = (state: Parameters<typeof accountServer>[0] = {}) =>
    accountServer({
      user: ASHA,
      people: [owner, member],
      invites: [{ id: "i1", createdAt: ago(HOUR), expiresAt: "2027-01-02T12:00:00.000Z" }],
      ...state,
    });

  test("who is here, with what role, since when; and the invites nobody used", async () => {
    open("/settings/people", server());
    const you = await row(/^Asha Rao \(you\)/);
    expect(within(you).getAllByRole("cell").map(({ textContent }) => textContent)).toEqual(["Owner", "Now", ""]);
    const dev = await row(/^Dev Mehta/);
    expect(within(dev).getAllByRole("cell").slice(0, 2).map(({ textContent }) => textContent)).toEqual(["Member", "3 h ago"]);
    expect(await row(/^Invite link/)).toHaveTextContent(/Made 1 h ago, works until Jan 2, 2027/);
  });

  test("an invite is a link to send, shown once", async () => {
    const there = server({ invites: [] });
    const { user } = open("/settings/people", there);
    await row(/^Asha Rao/);
    await user.click(button("Invite someone"));
    const shown = within(await dialog("Send this link"));
    expect(shown.getByText(`${window.location.origin}/join#${NEW_TOKEN}`)).toBeInTheDocument();
    // jsdom's page is at localhost, which another computer would take for itself.
    expect(shown.getByText(/opens only on this computer/)).toBeInTheDocument();
    await user.click(shown.getByRole("button", { name: "Done" }));
    expect(button("Invite someone")).toHaveFocus();
    expect(await row(/^Invite link/)).toBeInTheDocument();
    expect(there.changes()).toEqual(["POST /api/workspaces/w-main/invites"]);
  });

  test("an invite can be cancelled, and one that was used meanwhile says so", async () => {
    const there = server();
    const { user } = open("/settings/people", there);
    await row(/^Invite link/);
    there.answers["/api/workspaces/w-main/invites/i1"] = () => refusal(404, "This invite has been used or cancelled already.");
    await user.click(button("Cancel the invite"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This invite has been used or cancelled already.");
    there.answers = {};
    await user.click(button("Cancel the invite"));
    await waitFor(() => expect(screen.queryByRole("row", { name: /^Invite link/ })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("The invite is cancelled. Its link no longer works.")).toHaveFocus());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("a member gets a link for a new password, or is removed after a question; the owner has neither button", async () => {
    const there = server();
    const { user } = open("/settings/people", there);
    expect(within(await row(/^Asha Rao/)).queryByRole("button")).not.toBeInTheDocument();
    await user.click(button("Reset link for Dev Mehta"));
    expect(within(await dialog("Send Dev this link")).getByText(`${window.location.origin}/reset#${NEW_TOKEN}`)).toBeInTheDocument();
    await user.click(button("Done"));

    await user.click(button("Remove Dev Mehta"));
    const question = await dialog("Remove Dev Mehta?");
    expect(within(question).queryByRole("checkbox")).not.toBeInTheDocument();
    await user.click(within(question).getByRole("button", { name: "Remove Dev" }));
    await waitFor(() => expect(screen.queryByRole("row", { name: /^Dev Mehta/ })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByText("Dev Mehta is removed.")).toHaveFocus());
    expect(there.changes()).toEqual(["POST /api/workspaces/w-main/people/u2/reset-link", "DELETE /api/workspaces/w-main/people/u2"]);
  });

  test("the keys a member made keep working after they are removed, unless the owner says to revoke them too", async () => {
    const there = server();
    const { user } = open("/settings/people", there);
    await row(/^Dev Mehta/);
    // Made since the page was opened.
    there.people = [owner, { ...member, keys: 2 }];
    await user.click(button("Remove Dev Mehta"));
    const box = await within(await dialog("Remove Dev Mehta?")).findByRole("checkbox", { name: "Also revoke the 2 API keys Dev made" });
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription(/whoever has one can still read and send runs/);
    await user.click(button("Remove Dev"));
    await waitFor(() => expect(screen.getByText("Dev Mehta is removed.")).toHaveFocus());

    there.people = [owner, { ...member, keys: 1 }];
    await user.click(screen.getByRole("link", { name: "API keys" }));
    await user.click(screen.getByRole("link", { name: "People" }));
    await row(/^Dev Mehta/);
    await user.click(button("Remove Dev Mehta"));
    await user.click(await screen.findByRole("checkbox", { name: "Also revoke the API key Dev made" }));
    await user.click(button("Remove Dev"));
    await waitFor(() => expect(screen.getByText("Dev Mehta is removed, and the API keys they made are revoked.")).toHaveFocus());
    expect(there.changes()).toEqual(["DELETE /api/workspaces/w-main/people/u2", "DELETE /api/workspaces/w-main/people/u2?revokeKeys=true"]);
  });
});

describe("your account", () => {
  test("a new name and email are saved as the server keeps them, and the header has the name", async () => {
    const server = accountServer({ user: ASHA });
    const { user } = open("/settings/account", server);
    await heading("Your account");
    const name = screen.getByRole("textbox", { name: "Name" });
    const email = screen.getByRole("textbox", { name: "Email" });
    await user.clear(name);
    await user.type(name, "Usha Rao ");
    await user.clear(email);
    await user.type(email, "Usha@Example.com");
    await user.click(button("Save"));

    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(name).toHaveValue("Usha Rao");
    expect(email).toHaveValue("usha@example.com");
    expect(button("Usha, your account")).toBeInTheDocument();
    expect(server.sent("/api/account")).toEqual([{ name: "Usha Rao ", email: "Usha@Example.com" }]);
    await user.type(name, "!");
    expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
  });

  test("a new password needs the current one, and signs the other browsers out", async () => {
    const server = accountServer({ user: ASHA, otherSessions: { count: 2, lastUsedAt: ago(5 * HOUR) } });
    server.answers["/api/account/password"] = () =>
      refusal(400, "That isn't your current password.", { currentPassword: "That isn't your current password." });
    const { user } = open("/settings/account", server);
    const where = (await screen.findByRole("heading", { name: "Where you’re signed in" })).parentElement;
    await waitFor(() => expect(where).toHaveTextContent("This browser, and 2 others, last used 5 h ago. Each stays signed in for 30 days."));
    const current = screen.getByLabelText("Current password", { selector: "input" });
    const next = screen.getByLabelText("New password", { selector: "input" });
    await user.type(current, "not it");
    await user.type(next, PASSWORD);
    await user.click(button("Change password"));
    expect(await screen.findByText("That isn't your current password.")).toBeInTheDocument();
    await waitFor(() => expect(current).toHaveFocus());
    expect(next).toHaveValue(PASSWORD);

    server.answers = {};
    await user.click(button("Change password"));
    expect(await screen.findByText("Changed. Your other browsers are signed out.")).toBeInTheDocument();
    expect(current).toHaveValue("");
    expect(next).toHaveValue("");
    await waitFor(() => expect(where).toHaveTextContent("This browser. Each stays signed in for 30 days."));
  });

  test("signing out everywhere ends on signing in, and says so when it could not", async () => {
    const server = accountServer({ user: ASHA });
    server.answers["/api/sign-out-everywhere"] = () => refusal(503, "The database is starting.");
    const { user, storage } = open("/settings/account", server);
    await heading("Your account");
    await user.click(button("Sign out everywhere"));
    expect(await screen.findByRole("alert")).toHaveTextContent("The database is starting.");
    server.answers = {};
    await user.click(button("Sign out everywhere"));
    expect(await heading("Sign in")).toBeInTheDocument();
    expect(server.user).toBeNull();
    expect(storage.data.has(API_KEY_STORAGE_KEY)).toBe(false);
  });
});
