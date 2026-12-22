import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";

import type { Signal } from "../api/types";
import { SignalsStrip } from "./SignalsStrip";

const SIGNALS: Signal[] = [
  {
    kind: "repeated_tool_call",
    spanIds: ["b2", "b3", "b4"],
    message: "get_weather was called 3 times in a row with the same input: the agent may be stuck in a loop.",
  },
  { kind: "provider_error", spanIds: ["b5"], message: "1 LLM call failed on the provider's rate limit (429): a provider failure, not the agent's mistake." },
  { kind: "a_newer_kind", spanIds: ["b6"], message: "Something a newer server flags." },
];

describe("the signals strip", () => {
  test("one chip per signal, with its message as the description and a count when it has several spans", () => {
    render(<SignalsStrip signals={SIGNALS} onSelect={() => {}} />);
    const strip = screen.getByRole("region", { name: "Signals" });
    const chips = within(strip).getAllByRole("button");
    expect(chips.map((chip) => chip.textContent)).toEqual(["Repeated tool call×3", "Provider error", "a newer kind"]);
    expect(chips[0]).toHaveAccessibleDescription(/called 3 times in a row/);
  });

  test("a click selects the signal's first span", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<SignalsStrip signals={SIGNALS} onSelect={onSelect} />);
    await user.click(screen.getByRole("button", { name: /Repeated tool call/ }));
    expect(onSelect).toHaveBeenCalledWith("b2");
  });

  test("nothing without signals, or from a server that sends none", () => {
    const { container, rerender } = render(<SignalsStrip signals={[]} onSelect={() => {}} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<SignalsStrip signals={undefined} onSelect={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});
