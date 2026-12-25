import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test } from "vitest";

import { Dialog } from "./Dialog";
import { LanguageTabs, resetLanguage, useLanguage } from "./LanguageTabs";

function Tabs({ copy = true }: { copy?: boolean }) {
  const { language, onLanguage } = useLanguage();
  return (
    <LanguageTabs language={language} onLanguage={onLanguage}>
      <p>{language}</p>
      {copy && <button type="button">Copy</button>}
    </LanguageTabs>
  );
}

beforeEach(resetLanguage);

test("the arrow keys, Home and End choose a language, and Tab stops once", async () => {
  const user = userEvent.setup();
  render(<Tabs />);
  const [typescript, python] = [screen.getByRole("tab", { name: "TypeScript" }), screen.getByRole("tab", { name: "Python" })];

  await user.tab();
  expect(typescript).toHaveFocus();
  for (const [key, chosen] of [
    ["{ArrowRight}", python],
    ["{ArrowRight}", typescript],
    ["{ArrowLeft}", python],
    ["{Home}", typescript],
    ["{End}", python],
  ] as const) {
    await user.keyboard(key);
    expect(chosen, key).toHaveFocus();
    expect(chosen, key).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel"), key).toHaveTextContent(chosen === python ? "python" : "typescript");
  }

  // Not the browser's own shortcuts, such as Alt+Left for the page before.
  await user.keyboard("{Alt>}{ArrowLeft}{/Alt}");
  expect(python).toHaveFocus();

  // On to the panel, past the other tab, and back to the chosen one.
  await user.tab();
  expect(screen.getByRole("button", { name: "Copy" })).toHaveFocus();
  await user.tab({ shift: true });
  expect(python).toHaveFocus();
});

test("Tab stays in a dialog that ends with the tab not chosen", async () => {
  const user = userEvent.setup();
  render(
    <Dialog title="Code" onClose={() => {}}>
      <Tabs copy={false} />
    </Dialog>,
  );
  await user.tab();
  expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  await user.tab({ shift: true });
  expect(screen.getByRole("tab", { name: "TypeScript" })).toHaveFocus();
  await user.tab();
  expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
});
