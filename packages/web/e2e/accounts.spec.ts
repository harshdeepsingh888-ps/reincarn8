import { spawnSync } from "node:child_process";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { E2E_BASE_URL, e2eEnabled, REPO_ROOT } from "./environment";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

const EMAIL = "asha@example.com";
const PASSWORD = "a long enough passphrase";

/** What the page logged that it should not have: an error, or something the server's policy blocked. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    // The browser logs each refused request itself; these tests send some on purpose.
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
      problems.push(`console: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  return problems;
}

async function signIn(page: Page, password: string): Promise<void> {
  await page.getByRole("textbox", { name: "Email" }).fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("the owner's account, a project's first run, signing out and in, and someone who joins and is removed", async ({ page, browser }) => {
  const problems = watch(page);

  // The link in the server's log makes the owner's account.
  await page.goto(process.env.E2E_SETUP_LINK ?? "");
  await page.getByRole("textbox", { name: "Your name" }).fill("Asha Rao");
  await page.getByRole("textbox", { name: "Email" }).fill(EMAIL);
  await page.getByLabel("Password", { exact: true }).fill("short");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByLabel("Password", { exact: true })).toBeFocused();
  await expect(page.getByText("Use at least 12 characters.")).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();

  // This server has runs already, so it opens on them. A new project has none.
  await expect(page.getByRole("heading", { name: "Traces" })).toBeVisible();
  const cookies = await page.context().cookies();
  expect(cookies.map(({ httpOnly, sameSite }) => ({ httpOnly, sameSite }))).toEqual([{ httpOnly: true, sameSite: "Strict" }]);
  const picker = page.getByRole("combobox", { name: "Project" });
  await picker.selectOption("New project…");
  const name = `signed-in-${Date.now()}`;
  await page.getByRole("dialog").getByRole("textbox", { name: "Name" }).fill(name);
  await page.getByRole("button", { name: "Make the project" }).click();

  // Its key records a run, which the page waits for.
  await expect(page.getByRole("heading", { name: "Record your first run" })).toBeVisible();
  await page.getByRole("button", { name: "Show the key" }).click();
  const apiKey = /REINCARN8_API_KEY=(\S+)/.exec(await page.getByText(/^REINCARN8_BASE_URL=/).innerText())?.[1] ?? "";
  const example = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: path.join(REPO_ROOT, "examples", "basic-agent"),
    env: { ...process.env, REINCARN8_API_KEY: apiKey, REINCARN8_BASE_URL: E2E_BASE_URL },
    encoding: "utf8",
  });
  const traceId = /Trace ID: ([0-9a-f]{32})/.exec(example.stdout)?.[1];
  expect(traceId, example.stderr).toBeDefined();
  await expect(page.locator(`a[href="/traces/${traceId}"]`)).toBeVisible();

  // Out, and a link to the run leads through signing in to the run, whichever project was open last.
  await page.getByRole("button", { name: "Asha, your account" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`/traces/${traceId}`);
  await signIn(page, "not the password at all");
  await expect(page.getByRole("alert")).toHaveText("That email and password don't match an account here.");
  await signIn(page, PASSWORD);
  await expect(page.getByRole("tree", { name: "Spans" }).getByRole("treeitem")).toHaveCount(5);
  await expect(picker.locator("option:checked")).toHaveText(name);

  // It ended well and was wrong all the same, which a person can say; the list finds it by that.
  await page.getByRole("button", { name: "Bad" }).click();
  await page.getByRole("textbox", { name: "Marked as bad. What was wrong?" }).fill("It is the weather of yesterday.");
  await page.getByRole("button", { name: "Save the note" }).click();
  await expect(page.getByText(/^Bad, says Asha Rao, just now: It is the weather of yesterday\.$/)).toBeVisible();
  await page.goto("/?score=good");
  await expect(page.getByRole("button", { name: "Clear filters" })).toBeVisible();
  await page.getByRole("combobox", { name: "Filter by score" }).selectOption("bad");
  await expect(page.getByRole("row", { name: /weather-agent/ })).toContainText("Bad");
  await page.goto("/trends");
  await expect(page.getByRole("link", { name: "See the 1 bad" })).toBeVisible();

  // The menu has the key that recorded the run, and where to make an invite.
  await page.getByRole("banner").getByRole("link", { name: "API keys" }).click();
  await expect(page.getByRole("row", { name: /^first run/ }).getByRole("cell", { name: "just now", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "People" }).click();
  await page.getByRole("button", { name: "Invite someone" }).click();
  const invite = await page.getByRole("dialog", { name: "Send this link" }).locator("pre").innerText();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("row", { name: /^Invite link/ })).toBeVisible();

  // Someone else joins with it, in a browser of their own.
  const other = await browser.newContext();
  const theirs = await other.newPage();
  const theirProblems = watch(theirs);
  await theirs.goto(invite);
  await expect(theirs.getByRole("heading", { name: "Asha invited you" })).toBeVisible();
  await theirs.getByRole("textbox", { name: "Your name" }).fill("Dev Mehta");
  await theirs.getByRole("textbox", { name: "Email" }).fill("dev@example.com");
  await theirs.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await theirs.getByRole("button", { name: "Join" }).click();
  await expect(theirs.getByRole("heading", { name: "Traces" })).toBeVisible();
  await theirs.getByRole("button", { name: "Dev, your account" }).click();
  await expect(theirs.getByText("Member of this server")).toBeVisible();

  // They make a key, which opens the project's runs.
  await theirs.getByRole("banner").getByRole("link", { name: "API keys" }).click();
  await theirs.getByRole("button", { name: "Make a key" }).click();
  await theirs.getByRole("textbox", { name: "Where will you use it?" }).fill("dev-laptop");
  await theirs.getByRole("button", { name: "Make the key" }).click();
  await theirs.getByRole("button", { name: "Show the key" }).click();
  const theirKey = await theirs.getByRole("dialog").getByText(/^at_[\w-]{20,}$/).innerText();
  await theirs.getByRole("button", { name: "Done" }).click();
  const readWithTheirKey = async () => (await fetch(`${E2E_BASE_URL}/v1/traces`, { headers: { authorization: `Bearer ${theirKey}` } })).status;
  expect(await readWithTheirKey()).toBe(200);

  // On a phone it is all behind one key. A tap on a line opens its page, also with the account open below it.
  await theirs.setViewportSize({ width: 390, height: 844 });
  await expect(theirs.getByRole("link", { name: "Usage" })).toBeHidden();
  await theirs.getByRole("button", { name: "Menu" }).click();
  await theirs.getByRole("button", { name: "Dev, your account" }).click();
  await expect(theirs.getByRole("button", { name: "Sign out" })).toBeVisible();
  await theirs.getByRole("link", { name: "Usage" }).click();
  await expect(theirs.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
  await expect(theirs.getByRole("link", { name: "Usage" })).toBeHidden();
  await theirs.setViewportSize({ width: 1280, height: 720 });

  // Removed, they are out at the next thing they ask for, and so is the key.
  await page.reload();
  await page.getByRole("button", { name: "Remove Dev Mehta" }).click();
  await page.getByRole("checkbox", { name: "Also revoke the API key Dev made" }).check();
  await page.getByRole("button", { name: "Remove Dev", exact: true }).click();
  await expect(page.getByText("Dev Mehta is removed, and the API keys they made are revoked.")).toBeFocused();
  expect(await readWithTheirKey()).toBe(401);
  await theirs.getByRole("button", { name: "Dev, your account" }).click();
  await theirs.getByRole("link", { name: "Your account" }).click();
  await expect(theirs.getByText("You were signed out. Sign in again to go on.")).toBeVisible();
  await other.close();

  expect(problems).toEqual([]);
  expect(theirProblems).toEqual([]);
});
