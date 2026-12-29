import type { IconName } from "../lib/sections";

/** Lines on an 18 × 18 grid, with the square ends of the keys' own icons. */
const LINES: Record<IconName | "docs" | "website" | "leave", string> = {
  traces: "M2 4h8M5 9h9M8 14h8",
  trends: "M2 16h14M4.5 13V9M9 13V3M13.5 13V6",
  tests: "M2.5 2.5h13v13h-13zM5.5 9l2.5 2.5 4.5-5",
  keys: "M10 8V3H3v5zM6.5 8v8M6.5 12h4M6.5 15.5h3",
  alerts: "M4 13V8a5 5 0 0 1 10 0v5M2 13h14M7.5 16h3",
  shared: "M8 3H3v12h12v-5M10.5 2.5h5v5M15 3 8.5 9.5",
  usage: "M2 13a7 7 0 1 1 14 0M9 13l3.5-4.5",
  people: "M6.5 8.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5zM1.5 15.5V12h10v3.5M12 3.4a2.75 2.75 0 0 1 0 4.7M14 12h2.5v3.5",
  settings: "M2 5h5M11 5h5M2 13h8M14 13h2M7 3h4v4H7zM10 11h4v4h-4z",
  docs: "M3 2.5h9.5a2 2 0 0 1 2 2v11H5a2 2 0 0 1-2-2zM3 13.5a2 2 0 0 1 2-2h9.5M6.5 6h4.5",
  website: "M9 16A7 7 0 1 0 9 2a7 7 0 0 0 0 14zM2 9h14M9 2c5 4.5 5 9.5 0 14M9 2c-5 4.5-5 9.5 0 14",
  leave: "M8 2.5H3v13h5M7 9h9M12.5 5.5 16 9l-3.5 3.5",
};

export function NavIcon({ name }: { name: keyof typeof LINES }) {
  return (
    <svg viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" className="size-[18px] flex-none">
      <path d={LINES[name]} />
    </svg>
  );
}
