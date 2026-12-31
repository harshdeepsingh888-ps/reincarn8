import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import openHtml from "../../../open.html?raw";
import { ASK_EVERY_MS, ASK_FOR_MS } from "./ask-until-awake";
import { Open } from "./Open";
import { prerenderOpen } from "./prerender";

const BASE = "/reincarn8/";
const served = () => new DOMParser().parseFromString(prerenderOpen(openHtml, BASE), "text/html");

/** The pictures that the page asked for; jsdom loads none. */
let asked: HTMLImageElement[];
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const answer = (picture: HTMLImageElement | undefined) => act(() => picture?.onload?.(new Event("load")));

/** Loads the page as a visitor gets it: the served markup, then hydrated. */
function load() {
  const go = vi.fn();
  const container = document.createElement("div");
  container.innerHTML = served().getElementById("root")?.innerHTML ?? "";
  document.body.appendChild(container);
  return { go, ...render(<Open base={BASE} go={go} />, { container, hydrate: true }) };
}

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  vi.stubGlobal("Image", function () {
    const picture = document.createElement("img");
    asked.push(picture);
    return picture;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

test("the page as served has a link to the app, for a browser without JavaScript, and search engines leave it out", () => {
  const page = served();
  expect(page.querySelector("main a")?.getAttribute("href")).toBe("https://reincarn8.onrender.com/");
  expect(page.querySelectorAll("h1")).toHaveLength(1);
  expect(page.querySelector('meta[name="robots"]')?.getAttribute("content")).toBe("noindex");
});

describe("the page that opens the app", () => {
  test("goes on as soon as an app that is awake answers, without saying that it slept", () => {
    const { go } = load();
    expect(asked.map((picture) => new URL(picture.src).origin + new URL(picture.src).pathname)).toEqual([
      "https://reincarn8.onrender.com/icon-180.png",
    ]);
    pass(600);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Opening Reincarn8");
    expect(go).not.toHaveBeenCalled();
    answer(asked[0]);
    expect(go).toHaveBeenCalledTimes(1);
    pass(ASK_FOR_MS * 2);
    expect(asked).toHaveLength(1);
  });

  test("asks a sleeping app again every few seconds, says so, and goes on once, whichever request is answered", () => {
    const { go } = load();
    pass(ASK_EVERY_MS * 3);
    expect(screen.getByRole("status")).toHaveTextContent(/^The server is waking up/);
    expect(asked).toHaveLength(4);
    // Each has an address of its own, so that no answer comes from the browser's cache.
    expect(new Set(asked.map((picture) => picture.src)).size).toBe(4);
    answer(asked[2]);
    answer(asked[3]);
    expect(go).toHaveBeenCalledTimes(1);
    pass(ASK_FOR_MS);
    expect(asked).toHaveLength(4);
  });

  test("gives up after two minutes, and Try again starts over", () => {
    const { go, container } = load();
    expect(container.querySelector(".turning")).not.toBeNull();
    pass(ASK_FOR_MS);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("The server does not answer");
    expect(container.querySelector(".turning")).toBeNull();
    const before = asked.length;
    pass(ASK_FOR_MS);
    expect(asked).toHaveLength(before);

    act(() => screen.getByRole("button", { name: "Try again" }).click());
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Opening Reincarn8");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(asked).toHaveLength(before + 1);
    answer(asked.at(-1));
    expect(go).toHaveBeenCalledTimes(1);
  });

  test("an answer that comes after the two minutes still opens the app", () => {
    const { go } = load();
    pass(ASK_FOR_MS + 5_000);
    answer(asked.at(-1));
    expect(go).toHaveBeenCalledTimes(1);
  });

  test("asks no more once a visitor has left it", () => {
    const { go, unmount } = load();
    unmount();
    pass(ASK_FOR_MS);
    answer(asked[0]);
    expect(asked).toHaveLength(1);
    expect(go).not.toHaveBeenCalled();
  });
});
