import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import { E2E_PORT, e2eEnabled, REPO_ROOT } from "./environment";
import { startServer, WEB_DIR, type RunningServer } from "./server";

test.skip(!e2eEnabled(), "Set E2E=1 and TEST_DATABASE_URL to run the e2e tests.");

/** A second server on the same database, which signs people in with GitHub and with Google. */
const PORT = E2E_PORT + 1;
const BASE_URL = `http://localhost:${PORT}`;
const POLAR_SECRET = "whsec_of-the-e2e-tests";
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
      REINCARN8_GOOGLE_CLIENT_ID: "e2e.apps.googleusercontent.com",
      REINCARN8_GOOGLE_CLIENT_SECRET: "e2e-secret",
      REINCARN8_PUBLIC_URL: BASE_URL,
      // One run of the example.
      REINCARN8_WORKSPACE_STEPS_PER_MONTH: "5",
      REINCARN8_WORKSPACE_STORAGE_MB: "100",
      REINCARN8_TERMS_URL: "https://example.com/terms",
      REINCARN8_POLAR_ACCESS_TOKEN: "e2e",
      REINCARN8_POLAR_WEBHOOK_SECRET: POLAR_SECRET,
      REINCARN8_POLAR_PRODUCT_ID: "5f8e2b1c-1111-4111-8111-1234567890ab",
      REINCARN8_POLAR_SERVER: "sandbox",
      REINCARN8_PAID_STEPS_PER_MONTH: "200000",
      REINCARN8_PAID_STORAGE_MB: "5000",
      REINCARN8_RETENTION_DAYS: "14",
      REINCARN8_PAID_RETENTION_DAYS: "90",
    },
    pathToFileURL(path.join(WEB_DIR, "e2e", "fake-elsewhere.mjs")).href,
  );
});
test.afterAll(() => server?.stop());

/** GitHub's page and Google's, at their own addresses, which send a browser back as this person once they agree. */
async function elsewhereAs(page: Page, name: string): Promise<void> {
  const theirs = /^https:\/\/(github\.com|accounts\.google\.com)\//;
  await page.context().unroute(theirs);
  await page.context().route(theirs, async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    const back = new URL(asked.get("redirect_uri") ?? "");
    back.search = new URLSearchParams({ code: name, state: asked.get("state") ?? "" }).toString();
    const no = new URL(back);
    no.search = new URLSearchParams({ error: "access_denied", state: asked.get("state") ?? "" }).toString();
    const attribute = (url: URL) => url.href.replaceAll("&", "&amp;");
    await route.fulfill({
      contentType: "text/html",
      body: `<title>Elsewhere</title><a href="${attribute(back)}">Authorize</a> <a href="${attribute(no)}">Cancel</a>`,
    });
  });
}

/** Runs the example agent with the two lines the page of a first run has. */
async function runExample(page: Page): Promise<{ lines: string; output: string; traceId: string | undefined; again(): string }> {
  await page.getByRole("button", { name: "Show the key" }).click();
  const lines = await page.getByText(/^REINCARN8_BASE_URL=/).innerText();
  const run = () => {
    const { stdout, stderr } = spawnSync(process.execPath, ["--import", "tsx", "src/main.ts"], {
      cwd: path.join(REPO_ROOT, "examples", "basic-agent"),
      env: { ...process.env, ...Object.fromEntries(lines.trim().split("\n").map((line) => line.split("=") as [string, string])) },
      encoding: "utf8",
    });
    return `${stdout}${stderr}`;
  };
  const output = run();
  return { lines, output, traceId: /Trace ID: ([0-9a-f]{32})/.exec(output)?.[1], again: run };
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

test("signing up with GitHub, a first run, sharing it, connecting Google, an invite, a second workspace, and deleting it and the account", async ({ page, browser }) => {
  const problems = watch(page);

  // There and back, first turning back at GitHub.
  await elsewhereAs(page, "asha-rao");
  await page.goto("/");
  await expect(page.getByRole("link", { name: "terms" })).toHaveAttribute("href", "https://example.com/terms");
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
  const { lines, traceId, output } = await runExample(page);
  expect(traceId, output).toBeDefined();
  await expect(page.locator(`a[href="/traces/${traceId}"]`)).toBeVisible();

  // Shared, anyone with the link reads the run, with no account and no cookie, until the link is stopped.
  await page.goto(`/traces/${traceId}`);
  await page.getByRole("button", { name: "Share" }).click();
  await page.getByRole("button", { name: "Make a link" }).click();
  const shared = await page.getByRole("dialog", { name: "Share this run" }).locator("pre").innerText();
  expect(shared).toMatch(new RegExp(`^${BASE_URL}/shared/[\\w-]{22}$`));
  const visitor = await browser.newContext({ baseURL: BASE_URL });
  const seen = await visitor.newPage();
  const seenProblems = watch(seen);
  await seen.goto(shared);
  await seen.getByRole("tree", { name: "Spans" }).getByRole("treeitem", { name: /recovered/ }).click();
  await expect(seen.getByText("weather API timed out for Oslo", { exact: true })).toBeVisible();
  expect(await visitor.cookies()).toEqual([]);
  await page.getByRole("button", { name: "Stop sharing" }).click();
  await expect(page.getByText("The link has stopped working.")).toBeVisible();
  await seen.reload();
  await expect(seen.getByRole("heading", { name: "Nothing is shared here" })).toBeVisible();
  expect(seenProblems).toEqual([]);
  await visitor.close();
  await page.getByRole("button", { name: "Done" }).click();

  // An alert is on once Slack has its first message.
  await page.goto("/trends");
  await page.getByRole("link", { name: "Get a message when runs fail or cost too much" }).click();
  await page.getByRole("button", { name: "Add an alert" }).click();
  await page.getByLabel("Agent").selectOption("weather-agent");
  const address = page.getByLabel("Webhook address");
  await address.fill("https://hooks.slack.com/services/T0/B0/gone");
  await page.getByRole("button", { name: "Add the alert" }).click();
  await expect(page.getByText(/^The first message did not get there: Slack no longer takes messages/)).toBeVisible();
  await address.fill("https://hooks.slack.com/services/T0/B0/open");
  await page.getByRole("button", { name: "Add the alert" }).click();
  await expect(page.getByText("The alert is on. Its first message is in Slack.")).toBeVisible();
  await expect(page.getByRole("rowheader", { name: "A run of weather-agent fails" })).toBeVisible();

  // What the example's cassette test comes to in CI, sent as the replay-tests action sends it.
  const reports = await mkdtemp(path.join(tmpdir(), "reincarn8-e2e-"));
  const env = { ...process.env, ...Object.fromEntries(lines.trim().split("\n").map((line) => line.split("=") as [string, string])), REINCARN8_REPORT_DIR: reports, REINCARN8_RECORD: "none" };
  const inCi = (cwd: string, ...args: string[]) => {
    const { stdout, stderr } = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8" });
    return `${stdout}${stderr}`;
  };
  const tested = inCi(path.join(REPO_ROOT, "examples", "basic-agent"), "--import", "tsx", "--test", "test/weather.cassette.test.ts");
  const sent = inCi(REPO_ROOT, "actions/replay-tests/upload.mjs", reports);
  await rm(reports, { recursive: true, force: true });
  expect(sent, tested).toMatch(/^The results are at http/);
  await page.getByRole("link", { name: "Tests" }).first().click();
  await page.getByRole("row").nth(1).click();
  await expect(page.getByRole("heading", { name: "The test passed" })).toBeVisible();
  expect(sent).toContain(new URL(page.url()).pathname);
  await expect(page.getByRole("rowheader", { name: "weather" })).toBeVisible();

  // Out, and a link to the run leads over GitHub to the run.
  await page.getByRole("button", { name: "Asha, your account" }).click();
  await expect(page.getByText("Owner of Asha Rao’s workspace")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto(`/traces/${traceId}`);
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();
  await expect(page).toHaveURL(`${BASE_URL}/traces/${traceId}`);
  await expect(page.getByRole("tree", { name: "Spans" }).getByRole("treeitem")).toHaveCount(5);

  // Google does not open an account made with GitHub, until whoever has it connects the two.
  const signOut = async () => {
    await page.getByRole("button", { name: "Asha, your account" }).click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
  };
  await signOut();
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();
  await expect(page.getByRole("alert")).toContainText("it signs in with GitHub");
  await page.getByRole("button", { name: "Continue with GitHub" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();
  await page.getByRole("button", { name: "Asha, your account" }).click();
  await page.getByRole("link", { name: "Your account", exact: true }).click();
  await page.getByRole("button", { name: "Connect Google" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();
  await expect(page.getByText("Google is connected. Either one signs you in now.")).toBeVisible();
  await signOut();
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();
  await expect(page.getByRole("button", { name: "Asha, your account" })).toBeVisible();
  await page.goto(`/traces/${traceId}`);
  await expect(page.getByRole("tree", { name: "Spans" }).getByRole("treeitem")).toHaveCount(5);

  // A second workspace, and someone invited to it.
  await page.getByRole("banner").getByRole("link", { name: "Settings" }).click();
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
  await elsewhereAs(theirs, "dev-m");
  await theirs.goto(invite);
  await expect(theirs.getByRole("heading", { name: "Asha invited you" })).toBeVisible();
  await expect(theirs.getByText("Client’s shop")).toBeVisible();
  await theirs.getByRole("button", { name: "Join with GitHub" }).click();
  await theirs.getByRole("link", { name: "Authorize" }).click();
  await expect(theirs.getByRole("heading", { name: "No runs here yet" })).toBeVisible();
  await theirs.getByRole("button", { name: "Dev, your account" }).click();
  await expect(theirs.getByText("Member of Client’s shop")).toBeVisible();

  // Deleted by its name, typed with a keyboard's apostrophe: it is gone, and so is the one who was only there.
  await page.getByRole("banner").getByRole("link", { name: "Settings" }).click();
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
  await page.getByRole("button", { name: "Asha, your account" }).click();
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

test("a workspace that used its month up says so, and its owner takes the runs along and deletes them", async ({ page }) => {
  const problems = watch(page);
  await elsewhereAs(page, "dev-m");
  await page.goto("/");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.getByRole("link", { name: "Authorize" }).click();
  await expect(page.getByRole("heading", { name: "Record your first run" })).toBeVisible();
  const example = await runExample(page);
  const link = page.locator(`a[href="/traces/${example.traceId}"]`);
  await expect(link).toBeVisible();

  // Five steps were all there were: the agent works on, and is told why nothing is recorded.
  expect(example.again()).toContain("This workspace has recorded the 5 steps it can in a month.");
  await page.reload();
  const notice = page.getByRole("note", { name: "Limit reached" });
  await expect(notice).toContainText("The 5 steps of this month are used up.");
  await expect(page.getByRole("row")).toHaveCount(2);
  await notice.getByRole("link").click();
  await expect(page.getByText("5 of 5 steps this month")).toBeVisible();
  await expect(page.getByRole("row", { name: /^default/ })).toContainText(/1\s*5\s*[\d.]+ kB/);

  // More room, paid for at Polar, whose page sends the browser back before it says that they paid.
  await page.context().route("https://sandbox.polar.sh/**", async (route) => {
    const asked = new URL(route.request().url()).searchParams;
    await route.fulfill({ contentType: "text/html", body: `<title>Polar</title><a href="${asked.get("success")}">Pay</a> <a href="${asked.get("back")}">Back</a>` });
  });
  await page.getByRole("button", { name: "Upgrade for $9 a month" }).click();
  await page.getByRole("link", { name: "Pay" }).click();
  await expect(page.getByText("Thank you! It counts from now on.")).toBeVisible();
  await expect(page).toHaveURL("/settings/usage");
  await expect(page.getByText("5 of 200,000 steps this month")).toBeVisible();
  await expect(page.getByText("You’re on Reincarn8 Pro, which renews on Jan 28, 2027.")).toBeVisible();
  await page.getByRole("button", { name: "Manage the plan" }).click();
  await page.getByRole("link", { name: "Back" }).click();
  await expect(page.getByRole("button", { name: "Manage the plan" })).toBeVisible();

  // It ran out, as Polar tells the server.
  const message = JSON.stringify({ type: "customer.state_changed", timestamp: new Date().toISOString(), data: { id: "customer-of-dev-m@example.com", active_subscriptions: [] } });
  const at = String(Math.floor(Date.now() / 1000));
  const signature = `v1,${createHmac("sha256", POLAR_SECRET).update(`evt.${at}.${message}`).digest("base64")}`;
  const told = await fetch(`${BASE_URL}/webhooks/polar`, { method: "POST", body: message, headers: { "webhook-id": "evt", "webhook-timestamp": at, "webhook-signature": signature } });
  expect(told.status).toBe(202);
  await page.reload();
  await expect(page.getByRole("button", { name: "Upgrade for $9 a month" })).toBeVisible();
  await expect(page.getByText("5 of 5 steps this month")).toBeVisible();
  await expect(page.getByText("each run for 90 days")).toBeVisible();
  await expect(page.getByText(/^The runs that only your last plan kept are deleted on /)).toBeVisible();

  // All of them in one file, for another server.
  const downloading = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download the runs" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/ runs \d{4}-\d\d-\d\d\.jsonl$/);
  const runs = (await readFile(await download.path(), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(runs).toMatchObject([{ project: "default", spans: Array.from({ length: 5 }, () => ({ traceId: example.traceId })) }]);

  // One run from its own page, and what is left by its age.
  await page.goto(`/traces/${example.traceId}`);
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("dialog", { name: "Delete this run?" }).getByRole("button", { name: "Delete the run" }).click();
  await expect(page.getByRole("heading", { name: "No runs here yet" })).toBeVisible();
  await page.goto("/settings/usage");
  await expect(page.getByText("0 B of 100 MB kept")).toBeVisible();
  await expect(page.getByText("5 of 5 steps this month")).toBeVisible();
  await page.getByRole("button", { name: "Delete runs of default" }).click();
  await page.getByRole("combobox", { name: "Which ones" }).selectOption("Every run");
  await page.getByRole("button", { name: "Delete them" }).click();
  await expect(page.getByText("default has no runs.")).toBeVisible();
  expect(problems).toEqual([]);
});
