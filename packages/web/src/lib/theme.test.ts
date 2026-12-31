import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import indexHtml from "../../index.html?raw";
import landingHtml from "../../landing.html?raw";
import openHtml from "../../open.html?raw";
import setupHtml from "../../setup.html?raw";
import themeScript from "../../public/theme.js?raw";
import { systemTheme } from "../test/system-theme";
import { flipTheme, THEME_KEY } from "./theme";

/** public/theme.js as a page runs it, in its head. */
const loadPage = () => {
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeUnsaved;
  new Function(themeScript)();
};
const theme = () => document.documentElement.dataset.theme;

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeUnsaved;
  document.head.replaceChildren();
});

describe.each([
  ["the viewer", indexHtml],
  ["the landing page", landingHtml],
  ["the setup page", setupHtml],
  ["the page that opens the app", openHtml],
])("%s's page", (_name, html) => {
  test("sets the theme in its head, before the first paint, with no inline script", () => {
    const page = new DOMParser().parseFromString(html, "text/html");
    const scripts = [...page.querySelectorAll("script")];
    const [first] = scripts;
    expect(first?.parentElement).toBe(page.head);
    expect(first?.getAttribute("src")).toBe("/theme.js");
    // Classic: a module, a deferred or an async script would run after the first paint.
    expect(first?.getAttributeNames()).toEqual(["src"]);
    // The server's Content-Security-Policy, script-src 'self', runs files only.
    expect(scripts.map((script) => script.textContent)).toEqual(scripts.map(() => ""));
  });
});

describe("the theme before the first paint", () => {
  test.each([
    { saved: null, dark: false, shows: "light" },
    { saved: null, dark: true, shows: "dark" },
    { saved: "light", dark: true, shows: "light" },
    { saved: "dark", dark: false, shows: "dark" },
    { saved: "purple", dark: true, shows: "dark" },
  ])("is $shows with $saved saved and a dark system: $dark", ({ saved, dark, shows }) => {
    systemTheme(dark);
    if (saved !== null) window.localStorage.setItem(THEME_KEY, saved);
    document.head.innerHTML = '<meta name="color-scheme" content="light dark" />';
    loadPage();
    expect(theme()).toBe(shows);
    // The empty page before the stylesheet has the same colour.
    expect(document.querySelector("meta")?.content).toBe(shows);
    expect(window.localStorage.getItem(THEME_KEY)).toBe(saved);
  });

  test("is the system's where storage is refused, and the button's choice holds until the page is left", () => {
    const system = systemTheme(true);
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    loadPage();
    expect(theme()).toBe("dark");
    flipTheme();
    expect(theme()).toBe("light");
    system.change(false);
    system.change(true);
    expect(theme()).toBe("light");
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(theme()).toBe("light");
  });
});

describe("while a page is open", () => {
  test("it follows the system until the visitor chooses", () => {
    const system = systemTheme(false);
    loadPage();
    system.change(true);
    expect(theme()).toBe("dark");
    flipTheme();
    expect(window.localStorage.getItem(THEME_KEY)).toBe("light");
    system.change(false);
    system.change(true);
    expect(theme()).toBe("light");
  });

  test("going back to it takes the choice made on the page after it", () => {
    systemTheme(false);
    loadPage();
    window.localStorage.setItem(THEME_KEY, "dark");
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(theme()).toBe("dark");
  });
});
