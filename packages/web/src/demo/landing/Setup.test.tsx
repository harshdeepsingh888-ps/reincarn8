import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";

import selfHosting from "../../../../../docs/SELF_HOSTING.md?raw";
import tsReadme from "../../../../sdk/README.md?raw";
import pythonReadme from "../../../../../python/README.md?raw";
import setupHtml from "../../../setup.html?raw";
import { prerenderSetup } from "./prerender";
import { Setup } from "./Setup";
import { FIRST_KEY, OFFLINE_FILES, offlineRecord } from "./setup-samples";

const BASE = "/reincarn8/";
const served = () => new DOMParser().parseFromString(prerenderSetup(setupHtml, BASE), "text/html");

/** Loads the page as a visitor with this browser gets it: the served markup, then hydrated. */
function load(userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)") {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
  const container = document.createElement("div");
  container.innerHTML = served().getElementById("root")?.innerHTML ?? "";
  document.body.appendChild(container);
  const before = container.querySelector("h1");
  render(<Setup base={BASE} />, { container, hydrate: true });
  return { container, before };
}

afterEach(() => document.body.replaceChildren());

/** The samples with this name that the page shows; the other choices' are in it too, hidden. */
const shown = (what: string) =>
  [...document.querySelectorAll<HTMLElement>(`pre[aria-label="${what}"]`)]
    .filter((sample) => sample.closest("[hidden]") === null)
    .map((sample) => sample.textContent ?? "");

describe("the page as served", () => {
  test("has every command and file before any script runs, for each system and language", () => {
    const text = served().body.textContent ?? "";
    for (const part of [
      "curl.exe -fsSLO https://harshdeepsingh888-ps.github.io/reincarn8/docker-compose.yml",
      "curl -fsSLO https://harshdeepsingh888-ps.github.io/reincarn8/docker-compose.yml",
      "docker compose up -d --wait",
      "docker compose logs server",
      "from reincarn8 import Reincarn8",
      'import { createReincarn8 } from "@reincarn8/sdk";',
      '$env:REINCARN8_API_KEY = "at_your_key"',
      "export REINCARN8_API_KEY=at_your_key",
    ]) {
      expect(text).toContain(part);
    }
  });

  test("every link within the page has its section, and the header leads back to the landing page's", () => {
    const { body } = served();
    const links = [...body.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href") ?? ""] as const);
    for (const [, href] of links.filter(([, href]) => href.startsWith("#"))) {
      expect(body.querySelector(href), href).not.toBeNull();
    }
    // The header's sections are the landing page's.
    expect(links).toContainEqual(["Claude Code", "/reincarn8/#claude"]);
    expect(links).toContainEqual(["See the lines to add", "/reincarn8/#install"]);
    expect(body.querySelector('header a[aria-current="page"]')?.textContent).toBe("Set it up");
  });

  test("comes to life as it is", () => {
    const errors = vi.spyOn(console, "error");
    const { container, before } = load();
    expect(before).not.toBeNull();
    expect(container.querySelector("h1")).toBe(before);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("the choices", () => {
  test("start with the visitor's system, and change every command", async () => {
    const user = userEvent.setup();
    load("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const system = within(screen.getByRole("group", { name: "Your system" }));
    expect(system.getByRole("button", { name: "macOS or Linux" })).toHaveAttribute("aria-pressed", "true");
    expect(shown("the commands that start the server")).toEqual([expect.stringMatching(/\ncurl -fsSLO /)]);
    expect(shown("the commands that run it")).toEqual(["export REINCARN8_API_KEY=at_your_key\n.venv/bin/python first_run.py"]);

    await user.click(system.getByRole("button", { name: "Windows" }));
    expect(shown("the commands that start the server")).toEqual([expect.stringMatching(/\ncurl\.exe -fsSLO /)]);
    expect(shown("the commands that run it")).toEqual([
      '$env:REINCARN8_API_KEY = "at_your_key"\n.venv\\Scripts\\python.exe first_run.py',
    ]);
  });

  test("a language chosen in one place holds in the other", async () => {
    const user = userEvent.setup();
    load();
    expect(shown("the script")).toEqual([expect.stringMatching(/^from reincarn8 import/)]);
    await user.click(
      within(screen.getByRole("group", { name: "The example’s language" })).getByRole("button", { name: "TypeScript" }),
    );
    expect(shown("the script")).toEqual([expect.stringMatching(/^import \{ createReincarn8 \}/)]);
    expect(shown("the example test")).toEqual([OFFLINE_FILES.typescript[1].text]);
    expect(shown("the command that checks your setup")).toEqual(["npx -y @reincarn8/cli doctor"]);
  });

  test("the copy key copies what is shown", async () => {
    const user = userEvent.setup();
    load();
    await user.click(screen.getByRole("button", { name: "Copy the commands that start the server" }));
    expect([await window.navigator.clipboard.readText()]).toEqual(shown("the commands that start the server"));
  });
});

/** The page repeats what the docs explain: a change to one must reach the other. */
describe("the samples", () => {
  const unix = (markdown: string) => markdown.replaceAll("\r\n", "\n");

  test("of the example without a server are the READMEs'", () => {
    for (const { text } of OFFLINE_FILES.python) expect(unix(pythonReadme)).toContain(`\n${text}\n`);
    for (const { text } of OFFLINE_FILES.typescript) expect(unix(tsReadme)).toContain(`\n${text}\n`);
    expect(pythonReadme).toContain("pytest --reincarn8-record=missing");
    expect(tsReadme).toContain(offlineRecord("windows", "typescript").text);
    expect(tsReadme).toContain(offlineRecord("unix", "typescript").text);
  });

  test("of the first key are the server's lines, as the docs have them", () => {
    for (const line of FIRST_KEY.replaceAll("at_…", "at_...").split("\n")) expect(selfHosting).toContain(line);
  });
});
