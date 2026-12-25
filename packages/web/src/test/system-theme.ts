import { vi } from "vitest";

/** The system's colour setting, for the rest of the test; `change` is its owner changing it. */
export function systemTheme(dark: boolean): { change(dark: boolean): void } {
  const original = window.matchMedia;
  const setting = Object.assign(original("(prefers-color-scheme: dark)"), { matches: dark });
  vi.spyOn(window, "matchMedia").mockImplementation((media) => (media === setting.media ? setting : original(media)));
  return {
    change(next) {
      Object.assign(setting, { matches: next });
      setting.dispatchEvent(new Event("change"));
    },
  };
}
