import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import { API_KEY_STORAGE_KEY, PROJECT_STORAGE_KEY, SERVER_URL_STORAGE_KEY } from "../../connection/storage";
import { accountServer, ASHA, DEV, NEW_KEY, NEW_LINES, PASSWORD, project, refusal, run, type AccountServer } from "../../test/account-server";
import { connectedStorage, memoryStorage, renderApp } from "../../test/helpers";

function open(path: string, server: AccountServer, storage = memoryStorage()) {
  return { user: userEvent.setup(), storage, ...renderApp(path, { fetchImpl: server.fetchImpl, storage }) };
}

const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });

async function fill(user: ReturnType<typeof userEvent.setup>, fields: Record<string, string>) {
  for (const [label, text] of Object.entries(fields)) {
    await user.type(screen.getByRole("textbox", { name: label }), text);
  }
}

const typePassword = (user: ReturnType<typeof userEvent.setup>, label: string, text = PASSWORD) =>
  user.type(screen.getByLabelText(label, { selector: "input" }), text);

describe("the way in, without a key in this browser", () => {
  test("a server nobody owns yet opens on creating the account, and asks for the code its link would have", async () => {
    const { router } = open("/traces/abc?span=1", accountServer({ setupNeeded: true }));

    expect(await heading("Create your account")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/create-account");
    expect(screen.getByRole("textbox", { name: "Setup code" })).toHaveFocus();
    await waitFor(() => expect(document.title).toBe("Create your account · Reincarn8"));
  });

  test("a server with accounts opens on signing in, then goes where the visitor was going", async () => {
    const server = accountServer({ runs: { "p-default": [run()] } });
    const { router, user, storage } = open("/?status=error", server);

    expect(await heading("Sign in")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/sign-in");
    await fill(user, { Email: ASHA.email });
    await typePassword(user, "Password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await heading("Traces")).toBeInTheDocument();
    expect(router.state.location.pathname + router.state.location.search).toBe("/?status=error");
    expect(server.sent("/api/sign-in")).toEqual([{ email: ASHA.email, password: PASSWORD }]);
    // Nothing that signs a person in is kept where a script could read it.
    expect([...storage.data.values()].join()).not.toContain(PASSWORD);
    expect(storage.data.has(API_KEY_STORAGE_KEY)).toBe(false);
  });

  test("a key saved in this browser still opens the runs, and nobody is asked who they are", async () => {
    const server = accountServer({ setupNeeded: true, answers: { "/v1/traces": () => Response.json({ traces: [run()], nextCursor: null }) } });
    open("/", server, connectedStorage());

    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(server.calls.some(({ url }) => url.pathname.startsWith("/api/"))).toBe(false);
  });

  test("the other way in keeps where the visitor was going", async () => {
    const { router, user } = open("/diff?base=a&head=b", accountServer());
    await user.click(await screen.findByRole("link", { name: "Open its runs without an account" }));
    expect(router.state.location.pathname).toBe("/connect");
    expect(router.state.location.state).toEqual({ from: "/diff?base=a&head=b" });
    await user.click(screen.getByRole("link", { name: "Sign in" }));
    expect(await heading("Sign in")).toBeInTheDocument();
    expect(router.state.location.state).toEqual({ from: "/diff?base=a&head=b" });
  });

  test("a server that does not answer is said to be that, and asked again", async () => {
    const server = accountServer({ user: ASHA, answers: { "/api/session": () => refusal(503, "The database is starting.") } });
    const { user } = open("/", server);

    expect(await heading("The server didn’t answer")).toBeInTheDocument();
    expect(screen.getByText("The database is starting.")).toBeInTheDocument();
    server.answers = {};
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await heading("Traces")).toBeInTheDocument();
  });

  test("signing in and creating the account lead to each other when the other is the one to show, and past both once signed in", async () => {
    const early = open("/sign-in", accountServer({ setupNeeded: true }));
    expect(await heading("Create your account")).toBeInTheDocument();
    early.unmount();
    const late = open("/create-account#code", accountServer());
    expect(await heading("Sign in")).toBeInTheDocument();
    late.unmount();
    open("/sign-in", accountServer({ user: ASHA }));
    expect(await heading("Traces")).toBeInTheDocument();
  });
});

describe("creating the owner's account", () => {
  test("from the link in the log: no code to type, then a key and the first run", async () => {
    const server = accountServer({ setupNeeded: true });
    const { router, user, storage } = open("/create-account#the-code", server, connectedStorage());

    await heading("Create your account");
    expect(screen.queryByRole("textbox", { name: "Setup code" })).not.toBeInTheDocument();
    await fill(user, { "Your name": "Asha Rao", Email: ASHA.email });
    await typePassword(user, "Password");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await heading("Record your first run")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/start");
    expect(server.sent("/api/setup")).toEqual([{ code: "the-code", name: "Asha Rao", email: ASHA.email, password: PASSWORD }]);
    expect(server.sent("/api/projects/p-default/keys")).toEqual([{ name: "first run" }]);
    expect(screen.getByText(NEW_LINES)).toBeInTheDocument();
    // From now on the person, not the key this browser had; and the new key is only on the page.
    expect(storage.data.has(API_KEY_STORAGE_KEY)).toBe(false);
    expect([...storage.data.values()]).not.toContain(NEW_KEY);
  });

  test("on a server that has runs already: straight to them, with no key made", async () => {
    const server = accountServer({
      setupNeeded: true,
      projects: [project("default"), project("quiz", "2026-12-20T00:00:00.000Z")],
      runs: { "p-quiz": [run()] },
    });
    const { user } = open("/create-account#the-code", server);
    await heading("Create your account");
    await fill(user, { "Your name": "Asha", Email: ASHA.email });
    await typePassword(user, "Password");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-quiz");
    expect(server.calls.some(({ url }) => url.pathname.endsWith("/keys"))).toBe(false);
  });

  test("what the server refuses is said at its field, which takes the focus", async () => {
    const server = accountServer({
      setupNeeded: true,
      answers: { "/api/setup": () => refusal(400, "Check the form.", { password: "Use at least 12 characters." }) },
    });
    const { user } = open("/create-account#the-code", server);
    await heading("Create your account");
    await typePassword(user, "Password", "short");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    const password = screen.getByLabelText("Password", { selector: "input" });
    await waitFor(() => expect(password).toHaveFocus());
    expect(password).toBeInvalid();
    expect(password).toHaveAccessibleDescription("Use at least 12 characters.");
    expect(password).toHaveValue("short");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("a code that no longer works is asked for, and the whole link can be pasted", async () => {
    const server = accountServer({
      setupNeeded: true,
      answers: { "/api/setup": () => refusal(400, "Check the form.", { code: "That code has ended." }) },
    });
    const { user } = open("/create-account#old", server);
    await heading("Create your account");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    const code = await screen.findByRole("textbox", { name: "Setup code" });
    expect(code).toHaveAccessibleDescription("That code has ended.");
    server.answers = {};
    await user.type(code, " http://localhost:4000/create-account#new-code ");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await heading("Record your first run");
    expect(server.sent("/api/setup").at(-1)).toMatchObject({ code: "new-code" });
  });
});

describe("signing in", () => {
  test("a wrong password is said once, keeps the email, and hands it to the page about a lost one", async () => {
    const server = accountServer({ answers: { "/api/sign-in": () => refusal(401, "That email and password don't match an account here.") } });
    const { user } = open("/sign-in", server);
    await heading("Sign in");
    await fill(user, { Email: ASHA.email });
    await typePassword(user, "Password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("That email and password don't match an account here.");
    expect(screen.getByRole("textbox", { name: "Email" })).toHaveValue(ASHA.email);
    await user.click(screen.getByRole("link", { name: "Forgot your password?" }));
    expect(await heading("Forgot your password?")).toBeInTheDocument();
    expect(screen.getByText(`docker compose exec server npm run users:reset -- --email ${ASHA.email}`)).toBeInTheDocument();
  });

  test("only a plain address goes in the command to copy", async () => {
    const { user } = open("/sign-in", accountServer());
    await heading("Sign in");
    await fill(user, { Email: "a@b.c; rm -rf ~" });
    await user.click(screen.getByRole("link", { name: "Forgot your password?" }));
    expect(await screen.findByText(/users:reset/)).toHaveTextContent(/--email you@example\.com$/);
  });

  test("a password can be shown and hidden again", async () => {
    const { user } = open("/sign-in", accountServer());
    await heading("Sign in");
    await typePassword(user, "Password", "abc");
    const password = screen.getByLabelText("Password", { selector: "input" });
    expect(password).toHaveAttribute("type", "password");
    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(password).toHaveAttribute("type", "text");
    await user.click(screen.getByRole("button", { name: "Hide password" }));
    expect(password).toHaveAttribute("type", "password");
  });

  test("a session that ends while the page is open leads back here, with why, and then on", async () => {
    const server = accountServer({ user: ASHA, runs: { "p-default": [run()] } });
    const { user, router } = open("/", server);
    await screen.findByRole("link", { name: "weather-agent" });

    server.user = null;
    await user.click(screen.getByRole("button", { name: "Failed" }));
    expect(await heading("Sign in")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("You were signed out. Sign in again to go on.");
    await fill(user, { Email: ASHA.email });
    await typePassword(user, "Password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await heading("Traces")).toBeInTheDocument();
    expect(router.state.location.search).toBe("?status=error");
  });

  test("a revoked key still leads to Connect, not here", async () => {
    const { router } = open("/", accountServer(), connectedStorage());
    expect(await screen.findByLabelText("Server URL")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/connect");
    expect(screen.getByRole("alert")).toHaveTextContent(/key/);
  });
});

describe("an invite", () => {
  test("names who sent it, and makes a member's account", async () => {
    const server = accountServer({ runs: { "p-default": [run()] } });
    const { user } = open("/join#invite-token", server);

    expect(await heading("Asha invited you")).toBeInTheDocument();
    expect(server.sent("/api/join/check")).toEqual([{ token: "invite-token" }]);
    await fill(user, { "Your name": "Dev Mehta", Email: DEV.email });
    await typePassword(user, "Password");
    await user.click(screen.getByRole("button", { name: "Join" }));

    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
    expect(server.sent("/api/join")).toEqual([{ token: "invite-token", name: "Dev Mehta", email: DEV.email, password: PASSWORD }]);
  });

  test("one that has ended, or that lost its token on the way, says what to do", async () => {
    const ended = open("/join#old", accountServer({ answers: { "/api/join/check": () => Response.json({ invitedBy: null, workspace: null }) } }));
    expect(await heading("This invite has ended")).toBeInTheDocument();
    ended.unmount();
    const server = accountServer();
    open("/join", server);
    expect(await heading("This invite has ended")).toBeInTheDocument();
    expect(server.sent("/api/join/check")).toEqual([]);
  });

  test("a check that fails does not write the invite off", async () => {
    const server = accountServer({ answers: { "/api/join/check": () => refusal(429, "Too many requests.") } });
    const { user } = open("/join#invite-token", server);
    expect(await heading("Couldn’t check this link")).toBeInTheDocument();
    server.answers = {};
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await heading("Asha invited you")).toBeInTheDocument();
  });

  test("opened by someone signed in, it is for someone else, or for them once they sign out", async () => {
    const { user } = open("/join#invite-token", accountServer({ user: ASHA }));
    expect(await heading("This is an invite")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign out and use it here" }));
    expect(await heading("Asha invited you")).toBeInTheDocument();
  });

  test("another link pasted over an ended one is asked about afresh", async () => {
    const server = accountServer({ answers: { "/api/join/check": () => Response.json({ invitedBy: null, workspace: null }) } });
    const { router } = open("/join#old", server);
    await heading("This invite has ended");
    server.answers = {};
    await router.navigate("/join#fresh");
    expect(await heading("Asha invited you")).toBeInTheDocument();
    expect(server.sent("/api/join/check")).toEqual([{ token: "old" }, { token: "fresh" }]);
  });
});

describe("a reset link", () => {
  test("takes a new password and signs in", async () => {
    const server = accountServer();
    const { user, router } = open("/reset#reset-token", server);
    await heading("Choose a new password");
    await typePassword(user, "New password");
    await user.click(screen.getByRole("button", { name: "Save and sign in" }));

    expect(await heading("Traces")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    expect(server.sent("/api/reset")).toEqual([{ token: "reset-token", password: PASSWORD }]);
  });

  test("one that has ended says how to get another", async () => {
    const { user } = open("/reset#old", accountServer({ answers: { "/api/reset/check": () => Response.json({ works: false }) } }));
    expect(await heading("This link has ended")).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "How to get one" }));
    expect(await heading("Forgot your password?")).toBeInTheDocument();
  });
});

describe("the first run", () => {
  test("shows the lines to add, and turns into the list when a run arrives", async () => {
    const server = accountServer({ user: ASHA });
    const { user, router } = open("/start", server);

    await heading("Record your first run");
    expect(screen.getByRole("tab", { name: "Python", selected: true })).toBeInTheDocument();
    expect(screen.getByRole("tabpanel")).toHaveTextContent("wrap_openai(OpenAI(), reincarn8=r8)");
    await user.click(screen.getByRole("tab", { name: "TypeScript" }));
    expect(screen.getByRole("tabpanel")).toHaveTextContent("wrapOpenAI(new OpenAI())");
    expect(screen.getByRole("link", { name: "See the docs" })).toHaveAttribute(
      "href",
      "https://harshdeepsingh888-ps.github.io/reincarn8/docs/typescript",
    );

    server.runs["p-default"] = [run()];
    expect(await screen.findByRole("link", { name: "weather-agent" }, { timeout: 5000 })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
  });

  test("after a reload the key is gone from the page, and another can be made", async () => {
    const server = accountServer({ user: ASHA });
    const { user } = open("/start", server);
    await heading("Record your first run");
    expect(screen.queryByText(NEW_LINES)).not.toBeInTheDocument();

    server.answers["/api/projects/p-default/keys"] = () => refusal(500, "Internal error.");
    await user.click(screen.getByRole("button", { name: "Make a key" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not make a key. Try again.");
    server.answers = {};
    await user.click(screen.getByRole("button", { name: "Make a key" }));
    expect(await screen.findByText(NEW_LINES)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(NEW_KEY);
    await user.click(screen.getByRole("button", { name: "Copy both lines" }));
    expect(await navigator.clipboard.readText()).toBe(`REINCARN8_BASE_URL=http://127.0.0.1:3000\nREINCARN8_API_KEY=${NEW_KEY}`);
  });

  test("a project with runs keeps the page, for its next agent: a key of its own, and no wait", async () => {
    const server = accountServer({ user: ASHA, runs: { "p-default": [run()] } });
    const { user, router } = open("/", server);
    await screen.findByRole("link", { name: "weather-agent" });
    await user.click(screen.getByRole("link", { name: "Set up an agent" }));

    expect(await heading("Set up another agent")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/start");
    expect(screen.getByText("pip install reincarn8")).toBeInTheDocument();
    expect(screen.queryByText(/Waiting for your first run/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Make a key" }));
    expect(await screen.findByText(NEW_LINES)).toBeInTheDocument();
    expect(server.sent("/api/projects/p-default/keys")).toEqual([{ name: "another agent" }]);

    await user.click(screen.getByRole("link", { name: "Go to your runs" }));
    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
  });

  test("a run that came while the page was closed does not send its reader away", async () => {
    const server = accountServer({ user: ASHA });
    const { user, router } = open("/start", server);
    await heading("Record your first run");
    await user.click(screen.getByRole("link", { name: "Go to the empty list" }));
    await screen.findByRole("heading", { name: "No runs here yet" });

    server.runs["p-default"] = [run()];
    await user.click(screen.getByRole("link", { name: "Record your first run" }));
    expect(await heading("Set up another agent")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/start");
  });

  test("with an API key the empty list says what to do, so this page is not needed", async () => {
    const server = accountServer({ answers: { "/v1/traces": () => Response.json({ traces: [], nextCursor: null }) } });
    const { router } = open("/start", server, connectedStorage());
    expect(await screen.findByRole("heading", { name: "Send your first trace" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
  });
});

describe("the header of someone signed in", () => {
  const two = () =>
    accountServer({
      user: ASHA,
      projects: [project("default", "2026-12-20T00:00:00.000Z"), project("quiz")],
      runs: { "p-default": [run()] },
    });

  test("changes the project, and remembers it", async () => {
    const { user, storage } = open("/", two());
    await screen.findByRole("link", { name: "weather-agent" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), "quiz");

    expect(await screen.findByRole("heading", { name: "No runs here yet" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "weather-agent" })).not.toBeInTheDocument();
    expect(storage.data.get(PROJECT_STORAGE_KEY)).toBe("p-quiz");
    await user.click(screen.getByRole("link", { name: "Record your first run" }));
    expect(await heading("Record your first run")).toBeInTheDocument();
  });

  test("makes a project, with a key for it", async () => {
    const server = two();
    const { user } = open("/", server);
    await user.selectOptions(await screen.findByRole("combobox", { name: "Project" }), "New project…");
    const dialog = screen.getByRole("dialog", { name: "New project" });
    server.answers["/api/workspaces/w-main/projects"] = () => refusal(400, "Check the form.", { name: "There is a project with this name." });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "agents");
    await user.click(within(dialog).getByRole("button", { name: "Make the project" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveAccessibleDescription("There is a project with this name."),
    );

    server.answers = {};
    await user.click(within(dialog).getByRole("button", { name: "Make the project" }));
    expect(await heading("Record your first run")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-agents");
    expect(screen.getByText(NEW_LINES)).toBeInTheDocument();
    expect(server.sent("/api/projects/p-agents/keys")).toHaveLength(1);
  });

  test("on a phone all of it is behind one key, and closes once a project is chosen", async () => {
    const { user } = open("/", two());
    await user.click(await screen.findByRole("button", { name: "Menu" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Project" }), "quiz");
    expect(await screen.findByRole("heading", { name: "No runs here yet" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "false");
  });

  test("says who is signed in, and signs them out", async () => {
    const server = two();
    const { user } = open("/", server);
    const button = await screen.findByRole("button", { name: "Asha, your account" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    await user.click(button);
    expect(screen.getByText("asha@example.com")).toBeInTheDocument();
    expect(screen.getByText("Owner of this server")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByText("asha@example.com")).not.toBeInTheDocument();
    expect(button).toHaveFocus();

    await user.click(button);
    server.answers["/api/sign-out"] = () => refusal(500, "Internal error.");
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("you are still signed in");
    server.answers = {};
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await heading("Sign in")).toBeInTheDocument();
    expect(server.user).toBeNull();
    // They chose to: nothing to explain.
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  test("a key saved for another server does not show this server's person", async () => {
    const server = accountServer({ user: ASHA, answers: { "/v1/traces": () => Response.json({ traces: [run()], nextCursor: null }) } });
    const storage = memoryStorage({ [SERVER_URL_STORAGE_KEY]: "http://other.test", [API_KEY_STORAGE_KEY]: "at_other" });
    open("/", server, storage);
    expect(await screen.findByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
  });
});
