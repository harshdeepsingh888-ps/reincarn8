import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";

import type { Person } from "../../api/account";
import { accountServer, ASHA, DEV, MAIN, NEW_LINES, project, refusal, signUpBy, type AccountServer } from "../../test/account-server";
import { memoryStorage, renderApp } from "../../test/helpers";

const RECENT = "2026-12-20T00:00:00.000Z";
const OWN = { id: MAIN, name: "Asha’s workspace", role: "owner" } as const;
const RAVIS = { id: "w-ravi", name: "Ravi and co", role: "member" } as const;

/** Asha on a server many teams share: her own workspace, and one she was invited to. */
const shared = (state: Parameters<typeof accountServer>[0] = {}) =>
  accountServer({
    user: ASHA,
    github: signUpBy("open"),
    workspaces: [OWN, RAVIS],
    projects: [project("default", RECENT), project("quiz-agent"), project("support-bot", null, RAVIS.id)],
    contents: { people: 2, projects: 2, runs: 1275, keys: 1 },
    ...state,
  });

function open(path: string, server: AccountServer) {
  return { user: userEvent.setup(), ...renderApp(path, { fetchImpl: server.fetchImpl, storage: memoryStorage() }) };
}

const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
const menu = () =>
  within(screen.getByRole("navigation", { name: "Main" }))
    .getAllByRole("link")
    .map(({ textContent }) => textContent);
const listed = () => within(screen.getByRole("main")).getAllByRole("listitem").map(({ textContent }) => textContent);

describe("Workspace", () => {
  test("is there only where people have workspaces of their own", async () => {
    const mine = open("/settings/workspace", shared());
    expect(await heading("Workspace settings")).toBeInTheDocument();
    expect(menu()).toEqual(["Traces", "Trends", "Tests", "API keys", "Alerts", "Shared runs", "Usage", "People", "Settings"]);
    expect(listed()).toEqual(["Asha’s workspaceOwner, open now", "Ravi and coMemberOpenLeave"]);
    mine.unmount();

    const { router } = open("/settings/workspace", accountServer({ user: ASHA }));
    expect(await heading("API keys")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/settings/keys");
    expect(menu()).not.toContain("Settings");
  });

  test("a new name shows wherever the workspace is named", async () => {
    const { user } = open("/settings/workspace", shared());
    await heading("Workspace settings");
    const name = screen.getByRole("textbox", { name: "Workspace name" });
    await user.clear(name);
    await user.type(name, " Rao Labs ");
    await user.click(button("Save"));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(name).toHaveValue("Rao Labs");
    expect(listed()[0]).toBe("Rao LabsOwner, open now");
    await user.click(button("Asha, your account"));
    expect(screen.getByText("Owner of Rao Labs")).toBeInTheDocument();
  });

  test("another one opens on its runs; there a member can rename and delete nothing", async () => {
    const { user, router } = open("/settings/workspace", shared());
    await heading("Workspace settings");
    await user.click(button("Open Ravi and co"));
    expect(await heading("Traces")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-support-bot");
    await router.navigate("/settings/workspace");
    await heading("Workspace settings");
    expect(menu()).toEqual(["Traces", "Trends", "Tests", "API keys", "Alerts", "Shared runs", "Usage", "Settings"]);
    expect(screen.queryByRole("textbox", { name: "Workspace name" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete the workspace" })).not.toBeInTheDocument();

    // Leaving the one that is open shows another.
    await user.click(button("Leave Ravi and co"));
    await user.click(within(await dialog("Leave Ravi and co?")).getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("You left Ravi and co.")).toHaveFocus();
    expect(listed()).toEqual(["Asha’s workspaceOwner, open now"]);
  });

  test("a new one starts with its first run", async () => {
    const server = shared();
    const { user } = open("/settings/workspace", server);
    await heading("Workspace settings");
    await user.click(button("New workspace"));
    await user.type(within(await dialog("New workspace")).getByRole("textbox", { name: "Name" }), "Client work");
    await user.click(button("Make the workspace"));
    expect(await heading("Record your first run")).toBeInTheDocument();
    expect(await screen.findByText(NEW_LINES)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue("p-new");
    expect(server.changes()).toEqual(["POST /api/workspaces", "POST /api/projects/p-new/keys"]);
  });

  test("the server's limit is said in the dialog", async () => {
    const server = shared();
    const { user } = open("/settings/workspace", server);
    await heading("Workspace settings");
    server.answers["/api/workspaces"] = () => refusal(409, "You own 10 workspaces, which is the most one person can.");
    await user.click(button("New workspace"));
    await user.type(within(await dialog("New workspace")).getByRole("textbox", { name: "Name" }), "One more");
    await user.click(button("Make the workspace"));
    expect(await screen.findByRole("alert")).toHaveTextContent("You own 10 workspaces");
  });

  test("deleting says how much goes, and wants the name, with whichever apostrophe a keyboard has", async () => {
    const server = shared();
    const { user } = open("/settings/workspace", server);
    await heading("Workspace settings");
    await user.click(button("Delete the workspace"));
    const asking = within(await dialog("Delete Asha’s workspace?"));
    expect(await asking.findByText(/Its 2 projects, 1,275 runs and 1 key are deleted for everyone in it/)).toBeInTheDocument();
    const typed = asking.getByRole("textbox", { name: "Type the workspace’s name to delete it" });
    expect(typed).toHaveFocus();
    await user.type(typed, "Asha");
    await user.click(asking.getByRole("button", { name: "Delete the workspace" }));
    expect(await asking.findByText("Type Asha’s workspace to delete it.")).toBeInTheDocument();
    expect(server.changes()).toEqual([]);
    await user.type(typed, "'s Workspace");
    await user.click(asking.getByRole("button", { name: "Delete the workspace" }));

    expect(await screen.findByText("Asha’s workspace is deleted.")).toBeInTheDocument();
    await waitFor(() => expect(listed()).toEqual(["Ravi and coMember, open now"]));
    expect(server.changes()).toEqual([`DELETE /api/workspaces/${MAIN}`]);
  });

  test("the only one stays, and can't be left", async () => {
    const only = open("/settings/workspace", shared({ workspaces: [OWN], projects: [project("default")] }));
    await heading("Workspace settings");
    expect(screen.queryByRole("button", { name: "Delete the workspace" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "delete your account" })).toHaveAttribute("href", "/settings/account");
    only.unmount();
    open("/settings/workspace", shared({ user: DEV, workspaces: [RAVIS], projects: [project("support-bot", null, RAVIS.id)] }));
    await heading("Workspace settings");
    expect(listed()).toEqual(["Ravi and coMember, open now"]);
  });
});

describe("people of a workspace", () => {
  const people: Person[] = [
    { ...ASHA, role: "owner", lastSeenAt: null, keys: 1 },
    { ...DEV, role: "member", lastSeenAt: null, keys: 0 },
  ];

  test("there are no passwords, so no links for new ones; an invite is to the workspace, and so is being removed", async () => {
    const { user } = open("/settings/people", shared({ people }));
    await heading("People");
    expect(screen.getByText("Everyone here can see every run in Asha’s workspace, and nothing in your others.")).toBeInTheDocument();
    await screen.findByRole("row", { name: /Dev Mehta/ });
    expect(screen.queryByRole("button", { name: /Reset link/ })).not.toBeInTheDocument();
    await user.click(button("Invite someone"));
    expect(await dialog("Send this link")).toHaveTextContent("It lets one person join Asha’s workspace. It works once, for 7 days");
    await user.click(button("Done"));
    await user.click(button("Remove Dev Mehta"));
    expect(await dialog("Remove Dev Mehta?")).toHaveTextContent("Dev stops seeing this workspace at once, and can’t come back without a new invite.");
  });
});

describe("the account of someone who signs in with GitHub", () => {
  test("shows who they are there, and has only the name to change", async () => {
    const server = shared();
    const { user } = open("/settings/account", server);
    await heading("Your account");
    expect(await screen.findByText("asha-rao")).toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Email" })).not.toBeInTheDocument();
    const name = screen.getByRole("textbox", { name: "Name others see" });
    await user.clear(name);
    await user.type(name, "Asha R");
    await user.click(button("Save"));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(server.sent("/api/account")).toEqual([{ name: "Asha R" }]);
  });

  test("can be deleted, with the workspaces they own", async () => {
    const server = shared();
    const { user, router } = open("/settings/account", server);
    await heading("Your account");
    expect(
      screen.getByText("Asha’s workspace is deleted with it, for everyone in it. Runs in workspaces of others stay with them."),
    ).toBeInTheDocument();
    await user.click(button("Delete your account"));
    const asking = within(await dialog("Delete your account?"));
    expect(await asking.findByText(/It is deleted now, with Asha’s workspace: 2 projects, 1,275 runs and 1 key/)).toBeInTheDocument();
    await user.click(asking.getByRole("button", { name: "Keep it" }));
    expect(server.changes()).toEqual([]);
    await user.click(button("Delete your account"));
    await user.click(within(await dialog("Delete your account?")).getByRole("button", { name: "Delete my account" }));
    expect(await heading("See where your agent went wrong")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Your account is deleted.");
    expect(server.changes()).toEqual(["DELETE /api/account"]);
    expect(router.state.location.pathname).toBe("/sign-in");
  });

  test("a member's own goes alone", async () => {
    open("/settings/account", shared({ user: DEV, workspaces: [RAVIS], projects: [project("support-bot", null, RAVIS.id)] }));
    await heading("Your account");
    expect(screen.getByText("Runs in workspaces of others stay with them.")).toBeInTheDocument();
  });
});
