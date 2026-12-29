import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import landingHtml from "../../../landing.html?raw";
import themeScript from "../../../public/theme.js?raw";
import { REPO_URL } from "../../lib/repo";
import { THEME_KEY } from "../../lib/theme";
import { systemTheme } from "../../test/system-theme";
import { Landing } from "./Landing";
import css from "./landing.css?raw";
import { prerenderLanding } from "./prerender";

const BASE = "/reincarn8/";
/** The page as it is served, before its script: in a document of its own. */
const served = () => new DOMParser().parseFromString(prerenderLanding(landingHtml, BASE), "text/html");

/** Loads the page: the head's script sets the theme, then the prerendered markup is hydrated. */
function load() {
  // This is what sets the theme on a real visit.
  new Function(themeScript)();
  const container = document.createElement("div");
  container.innerHTML = served().getElementById("root")?.innerHTML ?? "";
  document.body.appendChild(container);
  const before = container.querySelector("h1");
  render(<Landing base={BASE} />, { container, hydrate: true });
  return { container, before };
}

const theme = () => document.documentElement.dataset.theme;

let sheet: HTMLStyleElement;
beforeEach(() => {
  // CSS chooses what each theme shows, so the page needs its stylesheet.
  sheet = document.createElement("style");
  sheet.textContent = css.slice(css.indexOf(":root {"));
  document.head.appendChild(sheet);
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeUnsaved;
});
afterEach(() => {
  sheet.remove();
  document.body.replaceChildren();
});

describe("the page as served", () => {
  test("has its text and its links before any script runs", () => {
    const { body } = served();
    expect(body.querySelector("h1")?.textContent).toBe("Your AI agent broke at step 7.Rewind to step 7.");
    expect(body.textContent).toContain("Put it in your own agent");
    expect(body.textContent).toContain("Test a real run in CI with no API key");
    const links = [...body.querySelectorAll("a")].map((link) => link.getAttribute("href") ?? "");
    // The viewer, from the header, the first screen and the end of the page.
    for (const name of ["Demo", "Open the demo", "Viewer demo"]) {
      const found = [...body.querySelectorAll("a")].filter((link) => link.textContent === name);
      expect(found.length, name).toBeGreaterThan(0);
      expect(new Set(found.map((link) => link.getAttribute("href"))), name).toEqual(new Set(["/reincarn8/traces"]));
    }
    // The way to a server of your own: from the header, the first screen, the samples and the end of the page.
    expect(links.filter((href) => href === "/reincarn8/setup")).toHaveLength(4);
    expect(links).toContain("/reincarn8/setup#offline");
    // Every link within the page has its section, and so has the setup page's to the samples.
    expect(body.querySelector("#install")).not.toBeNull();
    const anchors = links.filter((href) => href.startsWith("#"));
    expect(new Set(anchors)).toEqual(new Set(["#top", "#claude", "#fit"]));
    for (const href of anchors) {
      expect(body.querySelector(href), href).not.toBeNull();
    }
    const elsewhere = links.filter((href) => !/^(#|\/reincarn8\/)/.test(href));
    expect(elsewhere).toContain(REPO_URL);
    expect(elsewhere.filter((href) => !href.startsWith("https://"))).toEqual([]);
  });

  test("its pictures are the site's own, the closing one loaded when it is near", () => {
    const images = [...served().querySelectorAll("img")];
    expect(images.map((image) => [image.getAttribute("src"), image.getAttribute("loading")])).toEqual([
      ["/reincarn8/mark-216.webp", null],
      ["/reincarn8/mark-216.webp", null],
      ["/reincarn8/mark-600.webp", "lazy"],
    ]);
  });

  test("needs the one empty root of landing.html", () => {
    expect(() => prerenderLanding("<html></html>", BASE)).toThrow(/exactly one empty #root/);
  });

  test.each([false, true])("comes to life as it is, with the system's dark setting %s", (dark) => {
    systemTheme(dark);
    const errors = vi.spyOn(console, "error");
    const { container, before } = load();
    expect(before).not.toBeNull();
    // The same element: React kept the served markup and did not draw its own.
    expect(container.querySelector("h1")).toBe(before);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("the theme", () => {
  test("is the system's on a first visit, and nothing is saved until the visitor chooses", () => {
    systemTheme(true);
    load();
    expect(theme()).toBe("dark");
    expect(window.localStorage.getItem(THEME_KEY)).toBeNull();
    expect(screen.getByRole("button", { name: "Switch to light mode" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Switch to dark mode" })).toBeNull();
  });

  test("is then the visitor's choice, over the system's, on the next visit too", async () => {
    const user = userEvent.setup();
    systemTheme(false);
    load();
    expect(theme()).toBe("light");
    await user.click(screen.getByRole("button", { name: "Switch to dark mode" }));
    expect(theme()).toBe("dark");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("dark");

    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.themeUnsaved;
    new Function(themeScript)();
    expect(theme()).toBe("dark");
    await user.click(screen.getByRole("button", { name: "Switch to light mode" }));
    expect(window.localStorage.getItem(THEME_KEY)).toBe("light");
  });

  test("ignores a saved value that is not a theme", () => {
    systemTheme(true);
    window.localStorage.setItem(THEME_KEY, "purple");
    load();
    expect(theme()).toBe("dark");
  });

  test("works in a browser that refuses storage", async () => {
    const user = userEvent.setup();
    systemTheme(true);
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    load();
    expect(theme()).toBe("dark");
    await user.click(screen.getByRole("button", { name: "Switch to light mode" }));
    expect(theme()).toBe("light");
  });
});

describe("the run on tape", () => {
  test("each key changes the story, the cassette, the steps and the notes, and points to the next key", async () => {
    const user = userEvent.setup();
    load();
    const keys = within(screen.getByRole("group", { name: "Demo controls" })).getAllByRole("button");
    const steps = () => within(screen.getByRole("list", { name: "The nine steps of the run" })).getAllByRole("listitem");
    const expected = [
      ["It finished, and saved the wrong quiz", "operating systems", "ran", /got tangled at step 7/],
      ["Step 7 searched for the wrong word", "operating systems", "wrong word", /not “normalization”/],
      ["One line fixed, replayed from step 7", "databases", "live", /7 to 9 run again, with your fix/],
      ["The good run becomes a test", "databases", "recorded", /all nine play back/],
    ] as const;
    for (const [index, [title, got, seventh, note]] of expected.entries()) {
      await user.click(keys[index] as HTMLElement);
      expect(keys.map((key) => key.getAttribute("aria-pressed") === "true").indexOf(true)).toBe(index);
      expect(keys.map((key) => key.classList.contains("go")).indexOf(true)).toBe((index + 1) % 4);
      expect(screen.getAllByRole("heading", { level: 2 })[0]).toHaveTextContent(title);
      expect(screen.getByRole("img", { name: new RegExp(`Got: a quiz on ${got}\\.$`) })).toBeInTheDocument();
      expect(steps()).toHaveLength(9);
      expect(steps()[6]).toHaveTextContent(`7toolSearch the notes${seventh}`);
      expect(screen.getByText(note)).toBeInTheDocument();
    }
  });
});

describe("the phone's menu", () => {
  test("opens, and closes when one of its links is followed", async () => {
    const user = userEvent.setup();
    load();
    // jsdom has no width: the button is found by its class, as CSS hides it on a wide screen.
    const button = document.querySelector(".menubtn") as HTMLElement;
    expect(button).toHaveTextContent("Menu");
    expect(document.querySelector(".menu")).toBeNull();
    await user.click(button);
    expect(button).toHaveTextContent("Close");
    expect(button).toHaveAttribute("aria-expanded", "true");
    const links = [...document.querySelectorAll<HTMLElement>(".menu a")];
    const names = links.map((link) => link.textContent);
    expect(names).toEqual(["Sign in", "Demo", "Set it up", "Docs", "Claude Code", "Is it for you?", "GitHub"]);
    await user.click(links[4] as HTMLElement);
    expect(document.querySelector(".menu")).toBeNull();
    expect(button).toHaveAttribute("aria-expanded", "false");
  });
});

/** What a copy key's status, next to it, tells screen readers. */
const announced = (key: HTMLElement) => {
  const status = key.nextElementSibling as HTMLElement;
  expect(status).toHaveAttribute("role", "status");
  return status.textContent;
};

describe("the copy keys", () => {
  test("copy their command and say so for a moment", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      load();
      const key = screen.getByRole("button", { name: "Copy the Claude Code command" });
      expect(key).toHaveTextContent("Copy the command");
      expect(announced(key)).toBe("");
      await user.click(key);
      expect(await window.navigator.clipboard.readText()).toBe(
        "claude mcp add --env REINCARN8_API_KEY=at_your_key --transport stdio reincarn8 -- npx -y @reincarn8/mcp",
      );
      expect(key).toHaveTextContent("Copied");
      // Announced from outside the button, whose name does not change.
      expect(announced(key)).toBe("Copied");
      expect(key).toHaveAccessibleName("Copy the Claude Code command");
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(key).toHaveTextContent("Copy the command");
      expect(announced(key)).toBe("");
      // What the page shows is what it copies.
      expect(key.parentElement?.querySelector("pre")?.textContent).toBe(await window.navigator.clipboard.readText());
    } finally {
      vi.useRealTimers();
    }
  });

  test("a refused clipboard is no error: the key says it did not copy", async () => {
    const user = userEvent.setup();
    const errors = vi.spyOn(console, "error");
    load();
    vi.spyOn(window.navigator.clipboard, "writeText").mockRejectedValue(new DOMException("no", "NotAllowedError"));
    const [key] = screen.getAllByRole("button", { name: "Copy the Claude Code command" });
    await user.click(key as HTMLElement);
    expect(await within(key as HTMLElement).findByText("Not copied")).toBeInTheDocument();
    expect(announced(key as HTMLElement)).toBe("Not copied");
    expect(document.querySelector("textarea")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });
});
