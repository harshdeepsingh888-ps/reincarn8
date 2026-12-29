import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import { E2E_PORT, e2eEnabled, REPO_ROOT } from "./environment";
import { startServer, WEB_DIR, type RunningServer } from "./server";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

/** A second server on the same database, which signs people in with GitHub. */
const PORT = E2E_PORT + 1;
const BASE_URL = `http://localhost:${PORT}`;
test.use({ baseURL: BASE_URL });

let server: RunningServer;
test.beforeAll(async () => {
  server = await startServer(
    PORT,
    {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      REINCARN8_GITHUB_CLIENT_ID: "e2e",
      REINCARN8_GITHUB_CLIENT_SECRET: "e2e-secret",
      REINCARN8_PUBLIC_URL: BASE_URL,
    },
    pathToFileURL(path.join(WEB_DIR, "e2e", "fake-github.mjs")).href,
  );
});
test.afterAll(() => server?.stop());

/** GitHub's page, at its own address, which sends a browser back as this person once they agree. */
async function atGitHubAs(page: Page, login: string): Promise<void> {
  await page.context().unroute("https://github.com/**");
  await page.context().route("https://github.com/**", async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    const back = new URL(asked.get("redirect_uri") ?? "");
    back.search = new URLSearchParams({ code: login, state: asked.get("state") ?? "" }).toString();
    const no = new URL(back);
    no.search = new URLSearchParams({ error: "access_denied", state: asked.get("state") ?? "" }).toString();
    const attribute = (url: URL) => url.href.replaceAll("&", "&amp;");
    await route.fulfill({
      contentType: "text/html",
      body: `<title>GitHub</title><a href="${attribute(back)}">Authorize</a> <a href="${attribute(no)}">Cancel</a>`,
    });
  });
}

function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
      problems.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  return problems;
}

test("signing up with GitHub, a first run, an invite, a second workspace, and deleting it and the account", async ({ page, browser }) => {
  const problems = watch(page);

  // There and back, first turning back at GitHub.
  await atGitHubAs(page, "asha-rao");
  await page.goto("/");
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.getByRole("link", { name: "Cancel" }).click();
  await expect(page.getByRole("status")).toHaveText("You turned back at GitHub, so nothing has changed.");
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();

  // A new account opens on its first run, and what it says to copy records one.
  await expect(page.getByRole("heading", { name: "Record your first run" })).toBeVisible();
  const cookies = await page.context().cookies(BASE_URL);
  expect(cookies.map(({ name, httpOnly, sameSite }) => ({ name, httpOnly, sameSite }))).toEqual([
    { name: "reincarn8_session", httpOnly: true, sameSite: "Strict" },
  ]);
  const lines = await page.getByText(/^REINCARN8_BASE_URL=/).innerText();
  const example = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: path.join(REPO_ROOT, "examples", "basic-agent"),
    env: { ...process.env, ...Object.fromEntries(lines.trim().split("\n").map((line) => line.split("=") as [string, string])) },
    encoding: "utf8",
  });
  const traceId = /Trace ID: ([0-9a-f]{32})/.exec(example.stdout)?.[1];
  expect(traceId, example.stderr).toBeDefined();
  await expect(page.locator(`a[href="/traces/${traceId}"]`)).toBeVisible();

  // Out, and a link to the run leads over GitHub to the run.
  await page.getByRole("button", { name: "Asha, your account" }).click();
  await expect(page.getByText("Owner of Asha Rao’s workspace")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto(`/traces/${traceId}`);
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();
  await expect(page).toHaveURL(`${BASE_URL}/traces/${traceId}`);
  await expect(page.getByRole("tree", { name: "Spans" }).getByRole("treeitem")).toHaveCount(5);

  // A second workspace, and someone invited to it.
  await page.getByRole("banner").getByRole("link", { name: "Settings" }).click();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("button", { name: "New workspace" }).click();
  await page.getByRole("dialog").getByRole("textbox", { name: "Name" }).fill("Client’s shop");
  await page.getByRole("button", { name: "Make the workspace" }).click();
  await expect(page.getByRole("heading", { name: "Record your first run" })).toBeVisible();
  await page.goto("/settings/people");
  await page.getByRole("button", { name: "Invite someone" }).click();
  const invite = await page.getByRole("dialog", { name: "Send this link" }).locator("pre").innerText();
  await page.getByRole("button", { name: "Done" }).click();

  const other = await browser.newContext({ baseURL: BASE_URL });
  const theirs = await other.newPage();
  const theirProblems = watch(theirs);
  await atGitHubAs(theirs, "dev-m");
  await theirs.goto(invite);
  await expect(theirs.getByRole("heading", { name: "Asha invited you" })).toBeVisible();
  await expect(theirs.getByText("Client’s shop")).toBeVisible();
  await theirs.getByRole("button", { name: "Join with GitHub" }).click();
  await theirs.getByRole("link", { name: "Authorize" }).click();
  await expect(theirs.getByRole("heading", { name: "No runs here yet" })).toBeVisible();
  await theirs.getByRole("button", { name: "Dev, your account" }).click();
  await expect(theirs.getByText("Member of Client’s shop")).toBeVisible();

  // Deleted by its name, typed with a keyboard's apostrophe: it is gone, and so is the one who was only there.
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("button", { name: "Delete the workspace" }).click();
  const asking = page.getByRole("dialog", { name: "Delete Client’s shop?" });
  await expect(asking.getByText(/Its 1 project, 0 runs and 1 key are deleted/)).toBeVisible();
  await asking.getByRole("textbox").fill("client's shop");
  await asking.getByRole("button", { name: "Delete the workspace" }).click();
  await expect(page.getByText("Client’s shop is deleted.")).toBeVisible();
  await expect(page.getByRole("main").getByRole("listitem")).toHaveText([/Asha Rao’s workspace/]);
  await theirs.goto("/settings/account");
  await expect(theirs.getByRole("button", { name: "Continue with GitHub" })).toBeVisible();
  await other.close();

  // The account goes with everything in it.
  await page.getByRole("link", { name: "Your account", exact: true }).click();
  await page.getByRole("button", { name: "Delete your account" }).click();
  await expect(page.getByText(/It is deleted now, with Asha Rao’s workspace: 1 project, 1 run and 1 key/)).toBeVisible();
  await page.getByRole("button", { name: "Delete my account" }).click();
  await expect(page.getByRole("status")).toHaveText("Your account is deleted.");
  const key = /REINCARN8_API_KEY=(\S+)/.exec(lines)?.[1] ?? "";
  expect((await fetch(`${BASE_URL}/v1/traces`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);

  expect(problems).toEqual([]);
  expect(theirProblems).toEqual([]);
  expect(server.output()).not.toContain("e2e-secret");
});
