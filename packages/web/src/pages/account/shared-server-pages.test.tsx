import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { API_KEY_STORAGE_KEY } from "../../connection/storage";
import { goTo } from "../../lib/go-to";
import { accountServer, ASHA, DEV, GITHUB_URL, GOOGLE_URL, listedKey, NEW_LINES, project, refusal, run, signUpBy, type AccountServer } from "../../test/account-server";
import { connectedStorage, memoryStorage, renderApp } from "../../test/helpers";

vi.mock("../../lib/go-to", () => ({ goTo: vi.fn() }));

beforeEach(() => {
  vi.mocked(goTo).mockClear();
  window.sessionStorage.clear();
});

const gitHubServer = (state: Parameters<typeof accountServer>[0] = {}) => accountServer({ shared: signUpBy("open"), ...state });

function open(path: string, server: AccountServer, storage = memoryStorage()) {
  return { user: userEvent.setup(), storage, ...renderApp(path, { fetchImpl: server.fetchImpl, storage }) };
}

const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const RECENT = "2026-12-20T00:00:00.000Z";

describe("signing in with GitHub", () => {
  test("one button, no password, and back to where the visitor was going", async () => {
    const server = gitHubServer({ projects: [project("default", RECENT)], runs: { "p-default": [run()] } });
    const { user, unmount } = open("/?status=error", server);
    expect(await heading("See where your agent went wrong")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Run it yourself" })).toHaveAttribute("href", "https://harshdeepsingh888-ps.github.io/reincarn8/setup");
    await user.click(button("Continue with GitHub"));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(GITHUB_URL));
    expect(server.sent("/api/github")).toEqual([{}]);
    unmount();

    // GitHub leads back to a new page, signed in.
    server.user = ASHA;
    const back = open("/sign-in", server);
    expect(await heading("Traces")).toBeInTheDocument();
    expect(back.router.state.location.pathname + back.router.state.location.search).toBe("/?status=error");
    expect(server.changes()).toEqual([]);
    back.unmount();

    // Only that once.
    const later = open("/sign-in", server);
    expect(await heading("Traces")).toBeInTheDocument();
    expect(later.router.state.location.search).toBe("");
  });

  test("what a person agrees to is linked under the button, where the server has such pages", async () => {
    const plain = open("/sign-in", gitHubServer());
    await heading("See where your agent went wrong");
    expect(screen.queryByText(/agree/)).not.toBeInTheDocument();
    plain.unmount();

    const pages = { termsUrl: "https://example.com/terms", privacyUrl: "https://example.com/privacy" };
    const both = open("/sign-in", gitHubServer({ shared: { ...signUpBy("open"), ...pages } }));
    expect(await screen.findByText(/^By going on/)).toHaveTextContent("By going on you agree to the terms and the privacy policy.");
    expect(screen.getByRole("link", { name: "terms" })).toHaveAttribute("href", "https://example.com/terms");
    expect(screen.getByRole("link", { name: "privacy policy" })).toHaveAttribute("href", "https://example.com/privacy");
    both.unmount();

    const invited = open("/sign-in", gitHubServer({ shared: { ...signUpBy("invited"), ...pages, privacyUrl: "javascript:alert(1)" } }));
    expect(await screen.findByText(/^By going on/)).toHaveTextContent("By going on you agree to the terms.");
    invited.unmount();

    open("/join#the-token", gitHubServer({ shared: { ...signUpBy("open"), ...pages, termsUrl: null } }));
    expect(await screen.findByText(/^What this server keeps/)).toHaveTextContent("What this server keeps about you is in its privacy policy.");
  });

  test("a kept address that is not a page of the viewer is not gone to", async () => {
    window.sessionStorage.setItem("reincarn8.destination", "//evil.example/");
    const { router } = open("/sign-in", gitHubServer({ user: ASHA, projects: [project("default", RECENT)] }));
    expect(await heading("Traces")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
  });

  test("someone new starts with their first run, and a key for it; someone with a key already does not get another", async () => {
    const server = gitHubServer({ user: ASHA });
    const first = open("/sign-in", server, connectedStorage());
    expect(await heading("Record your first run")).toBeInTheDocument();
    expect(screen.getByText(NEW_LINES)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Put these two lines where your agent runs" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Mask them" })).toHaveAttribute("href", expect.stringMatching(/docs\/python#hiding-secrets$/));
    expect(server.changes()).toEqual(["POST /api/projects/p-default/keys"]);
    // The person now, not the key this browser had.
    expect(first.storage.data.has(API_KEY_STORAGE_KEY)).toBe(false);
    first.unmount();

    server.keys["p-default"] = [listedKey("first run")];
    open("/sign-in", server);
    expect(await screen.findByRole("heading", { name: "No runs here yet" })).toBeInTheDocument();
    expect(server.changes()).toHaveLength(1);
  });

  test("when the key can't be made they still arrive", async () => {
    const server = gitHubServer({ user: ASHA, answers: { "/api/projects/p-default/keys": () => refusal(500, "Internal error.") } });
    open("/sign-in", server);
    expect(await screen.findByRole("heading", { name: "No runs here yet" })).toBeInTheDocument();
  });

  test.each([
    ["expired", "alert", /too long, or began in another tab/],
    ["email", "alert", /no verified email address of yours/],
    ["unreachable", "alert", /GitHub didn’t answer/],
    ["closed", "alert", /Only someone with an invite/],
    ["limited", "alert", /too many tries/],
    ["server", "alert", /Something went wrong here/],
    ["cancelled", "status", /You turned back at GitHub/],
  ])("sent back with %s: says why, and the button is still there", async (problem, role, words) => {
    open(`/sign-in?problem=${problem}&at=github`, gitHubServer());
    await heading("See where your agent went wrong");
    expect(screen.getByRole(role)).toHaveTextContent(words);
    expect(button("Continue with GitHub")).toBeInTheDocument();
  });

  test("a word it does not know says nothing, and a refusal takes the place of what was said", async () => {
    const strange = open("/sign-in?problem=constructor&at=github", gitHubServer());
    await heading("See where your agent went wrong");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    strange.unmount();

    const server = gitHubServer({ answers: { "/api/github": () => refusal(429, "Too many requests. Try again in 9 seconds.") } });
    const { user } = open("/sign-in?problem=expired&at=github", server);
    await heading("See where your agent went wrong");
    await user.click(button("Continue with GitHub"));
    expect(await screen.findByText("Too many requests. Try again in 9 seconds.")).toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(goTo).not.toHaveBeenCalled();
  });

  test("a server for the invited alone says so, and still takes a key", async () => {
    open("/", gitHubServer({ shared: signUpBy("invited") }));
    expect(await heading("Sign in")).toBeInTheDocument();
    expect(screen.getByText(/Ask someone who has a workspace here for an invite link/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open its runs without an account" })).toBeInTheDocument();
  });

  test("the pages about passwords lead to the button", async () => {
    for (const path of ["/create-account#code", "/forgot", "/reset#token"]) {
      const { unmount, router } = open(path, gitHubServer());
      expect(await heading("See where your agent went wrong")).toBeInTheDocument();
      expect(router.state.location.pathname).toBe("/sign-in");
      unmount();
    }
  });

  test("a session that ends while the page is open leads back to the button, with why", async () => {
    const server = gitHubServer({ user: ASHA, projects: [project("default", RECENT)] });
    const { router } = open("/settings/keys", server);
    await heading("API keys");
    server.user = null;
    server.answers["/api/account"] = () => refusal(401, "Sign in first.");
    await router.navigate("/settings/account");
    expect(await heading("See where your agent went wrong")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("You were signed out.");
  });
});

describe("signing in with Google", () => {
  const both = signUpBy("open", ["github", "google"]);

  test("beside GitHub: each button leads to its own, and says what is learned there", async () => {
    const server = accountServer({ shared: both });
    const { user } = open("/sign-in", server);
    await heading("See where your agent went wrong");
    expect(screen.getAllByRole("button", { name: /^Continue with/ }).map(({ textContent }) => textContent)).toEqual(["Continue with GitHub", "Continue with Google"]);
    expect(screen.getByText(/We can’t see/)).toHaveTextContent("GitHub or Google tells us your name and email address. We can’t see your code or your mail.");
    await user.click(button("Continue with Google"));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(GOOGLE_URL));
    expect(server.changes()).toEqual([]);
    expect(server.sent("/api/google")).toEqual([{}]);
  });

  test("alone, on a server that has only that", async () => {
    open("/sign-in", accountServer({ shared: signUpBy("open", ["google"]) }));
    await heading("See where your agent went wrong");
    expect(screen.queryByRole("button", { name: /GitHub/ })).not.toBeInTheDocument();
    expect(screen.getByText(/We can’t see/)).toHaveTextContent("Google tells us your name and email address. We can’t see your mail.");
  });

  test.each([
    ["google", "elsewhere", /it signs in with GitHub\. Go on with GitHub\. Then you can connect Google too/],
    ["github", "elsewhere", /it signs in with Google\. Go on with Google\. Then you can connect GitHub too/],
    ["google", "email", /^Google has not verified/],
    ["google", "unreachable", /^Google didn’t answer/],
  ])("sent back from %s with %s: names the right one", async (at, problem, words) => {
    open(`/sign-in?problem=${problem}&at=${at}`, accountServer({ shared: both }));
    await heading("See where your agent went wrong");
    expect(screen.getByRole("alert")).toHaveTextContent(words);
  });

  test("an invite goes along", async () => {
    const server = accountServer({ shared: both });
    const { user } = open("/join#the-token", server);
    await heading("Asha invited you");
    await user.click(button("Join with Google"));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(GOOGLE_URL));
    expect(server.sent("/api/google")).toEqual([{ invite: "the-token" }]);
  });
});

describe("how someone signs in, under Your account", () => {
  const state = { user: ASHA, shared: signUpBy("open", ["github", "google"]), projects: [project("default", RECENT)] };
  const row = (name: string) => within(screen.getByText(name, { selector: "li *" }).closest("li") ?? document.body);

  test("the other one is connected by going there", async () => {
    const server = accountServer(state);
    const { user, unmount } = open("/settings/account", server);
    expect(await heading("Your account")).toBeInTheDocument();
    expect(screen.getByText(/^You sign in with GitHub or Google/)).toBeInTheDocument();
    expect(await screen.findByText("asha-rao")).toBeInTheDocument();
    expect(row("Google").getByText("Not connected")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Disconnect/ })).not.toBeInTheDocument();
    await user.click(button("Connect Google"));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(GOOGLE_URL));
    expect(server.sent("/api/google")).toEqual([{ connect: true }]);
    unmount();

    server.signIns.push({ at: "google", as: "asha.private@gmail.com" });
    open("/settings/account?connected=google", server);
    expect(await screen.findByText("Google is connected. Either one signs you in now.")).toBeInTheDocument();
    expect(row("Google").getByText("asha.private@gmail.com")).toBeInTheDocument();
  });

  test("what the address says was connected is said only when it is", async () => {
    open("/settings/account?connected=google", accountServer(state));
    expect(await screen.findByText("asha-rao")).toBeInTheDocument();
    expect(screen.queryByText(/is connected/)).not.toBeInTheDocument();
  });

  test("one of two is disconnected once they say so, and the address is the other's then", async () => {
    const server = accountServer({ ...state, signIns: [{ at: "github", as: "asha-rao" }, { at: "google", as: "asha.private@gmail.com" }] });
    const { user, router } = open("/settings/account?connected=google", server);
    await user.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    const dialog = screen.getByRole("dialog", { name: "Disconnect GitHub?" });
    expect(within(dialog).getByText(/From then on you sign in with Google alone/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Disconnect it" }));
    expect(await screen.findByText("GitHub is disconnected.")).toBeInTheDocument();
    expect(await screen.findByText("Your address here is asha.private@gmail.com.")).toBeInTheDocument();
    expect(server.changes()).toEqual(["DELETE /api/account/github"]);
    expect(router.state.location.search).toBe("");
    expect(button("Connect GitHub")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Disconnect/ })).not.toBeInTheDocument();
  });

  test.each([
    ["taken", "alert", /That Google account opens another account here, so it was not connected to yours/],
    ["expired", "alert", /too long/],
    ["cancelled", "status", /You turned back at Google/],
  ])("back without it, with %s: says why", async (problem, role, words) => {
    open(`/settings/account?problem=${problem}&at=google`, accountServer(state));
    await heading("Your account");
    expect(screen.getAllByRole(role).map(({ textContent }) => textContent)).toContainEqual(expect.stringMatching(words));
  });

  test("where there is only GitHub, there is nothing to connect", async () => {
    open("/settings/account", gitHubServer({ user: ASHA, projects: [project("default", RECENT)] }));
    expect(await screen.findByText("asha-rao")).toBeInTheDocument();
    expect(screen.queryByText("Google")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Connect|Disconnect)/ })).not.toBeInTheDocument();
  });
});

describe("an invite to a workspace", () => {
  test("signed out: joins with GitHub, taking the invite along, and opens the workspace joined", async () => {
    const server = gitHubServer();
    const { user, unmount } = open("/join#the-token", server);
    expect(await heading("Asha invited you")).toBeInTheDocument();
    expect(screen.getByText("Asha Rao’s workspace")).toBeInTheDocument();
    await user.click(button("Join with GitHub"));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(GITHUB_URL));
    expect(server.sent("/api/github")).toEqual([{ invite: "the-token" }]);
    unmount();

    server.user = DEV;
    server.workspaces = [
      { id: "w-own", name: "Dev Mehta’s workspace", role: "owner" },
      { id: "w-asha", name: "Asha Rao’s workspace", role: "member" },
    ];
    server.projects = [project("mine", RECENT, "w-own"), project("empty", null, "w-asha"), project("quiz", RECENT, "w-asha")];
    server.runs = { "p-quiz": [run()] };
    open("/sign-in?joined=w-asha", server);
    expect(await screen.findByRole("link", { name: "weather-agent" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-quiz");
    await user.click(button("Dev, your account"));
    expect(screen.getByText("Member of Asha Rao’s workspace")).toBeInTheDocument();
  });

  test("signed in: joins as who they are, once they say so", async () => {
    const server = gitHubServer({ user: DEV, workspaces: [{ id: "w-main", name: "Dev’s", role: "owner" }] });
    const { user, router } = open("/join#the-token", server);
    expect(await heading("Asha invited you")).toBeInTheDocument();
    expect(screen.getByText(/Your own workspaces stay as they are/)).toBeInTheDocument();
    expect(server.sent("/api/join")).toEqual([]);
    await user.click(button("Join as Dev Mehta"));
    expect(await heading("Traces")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/");
    expect(server.sent("/api/join")).toEqual([{ token: "the-token" }]);
    const picker = screen.getByRole("combobox", { name: "Project" });
    expect(picker).toHaveValue("p-support-bot");
    expect(within(picker).getByRole("group", { name: "Asha Rao’s workspace" })).toBeInTheDocument();
  });

  test("signed in as the wrong one: GitHub asks which account, and the invite goes along", async () => {
    const server = gitHubServer({ user: DEV });
    const { user } = open("/join#the-token", server);
    await heading("Asha invited you");
    await user.click(button("Use another account"));
    await user.click(button("Join with GitHub"));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith(GITHUB_URL));
    expect(server.sent("/api/github")).toEqual([{ invite: "the-token" }]);
  });

  test("used meanwhile, or ended: says so to whoever is signed in, too", async () => {
    const server = gitHubServer({ user: DEV, answers: { "/api/join": () => refusal(404, "This link has ended.") } });
    const { user, unmount } = open("/join#the-token", server);
    await heading("Asha invited you");
    await user.click(button("Join as Dev Mehta"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This link has ended.");
    unmount();

    server.answers = { "/api/join/check": () => Response.json({ invitedBy: null, workspace: null }) };
    open("/join?problem=invite&at=github#the-token", server);
    expect(await heading("This invite has ended")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to your runs" })).toBeInTheDocument();
  });
});
