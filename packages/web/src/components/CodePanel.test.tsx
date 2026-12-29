import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";

import { CodePanel } from "./CodePanel";

const KEY = "at_4fQ9xT2b$&_-0123456789abcdefghijklmnopqrstuv";
const LINES = `REINCARN8_BASE_URL=https://app.example.com\nREINCARN8_API_KEY=${KEY}`;

function lines() {
  render(<CodePanel title=".env" text={LINES} copy="Copy both" copyLabel="Copy both lines" secret={KEY} />);
  return document.querySelector("pre") as HTMLPreElement;
}

/** What Ctrl+C puts on the clipboard with `selected` selected in the panel; null when the browser is left to it. */
function copied(pre: HTMLElement, selected: string): string | null {
  vi.spyOn(document, "getSelection").mockReturnValue({ toString: () => selected } as Selection);
  const setData = vi.fn();
  const event = createEvent.copy(pre, { clipboardData: { setData } });
  fireEvent(pre, event);
  expect(event.defaultPrevented).toBe(setData.mock.calls.length > 0);
  return (setData.mock.calls[0]?.[1] as string | undefined) ?? null;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a panel with an API key", () => {
  test("has only the key's start on the page until Show, and again after Hide", async () => {
    const user = userEvent.setup();
    const pre = lines();
    expect(pre).toHaveTextContent(/^REINCARN8_BASE_URL=https:\/\/app\.example\.com REINCARN8_API_KEY=at_4fQ9xT2b•{16}$/);
    expect(screen.getByRole("img", { name: "(the rest is hidden)" })).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("0123456789");

    await user.click(screen.getByRole("button", { name: "Show the key" }));
    expect(pre.textContent).toBe(LINES);
    await user.click(screen.getByRole("button", { name: "Hide the key" }));
    expect(document.body.innerHTML).not.toContain("0123456789");
  });

  test("copies all of it while it is hidden", async () => {
    const user = userEvent.setup();
    lines();
    await user.click(screen.getByRole("button", { name: "Copy both lines" }));
    expect(await navigator.clipboard.readText()).toBe(LINES);
    expect(document.body.innerHTML).not.toContain("0123456789");
  });

  test("gives the key in place of the dots to someone who selects the lines and copies them", () => {
    const pre = lines();
    expect(copied(pre, pre.textContent)).toBe(LINES);
    expect(copied(pre, "REINCARN8_BASE_URL=https://app.example.com")).toBeNull();
  });
});

test("a panel without a key has nothing to show or hide", () => {
  render(<CodePanel title="Link" text="https://app.example.com/join#a" copy="Copy" copyLabel="Copy the link" />);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(screen.getByText("https://app.example.com/join#a")).toBeInTheDocument();
});
