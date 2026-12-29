import type { TraceMatch } from "../api/types";

/** Every place `text` has `sought`, whatever the case: the parts between and the parts that are it, in turn. */
export function splitAt(text: string, sought: string): string[] {
  const escaped = sought.trim().replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/\s+/g, "\\s+");
  return escaped === "" ? [text] : text.split(new RegExp(`(${escaped})`, "i"));
}

/** Under a run's name in a search: which of its steps has the text, where, and what it says around it. */
export function MatchLine({ match, sought }: { match: TraceMatch; sought: string }) {
  return (
    <p className="mt-1 line-clamp-5 text-[13px] font-normal whitespace-normal text-gray-600 wrap-anywhere md:line-clamp-2 dark:text-gray-400">
      <span className="font-semibold">
        {match.in === "name" ? match.kind : match.name}
        {match.in === "name" ? " step" : `, ${match.in}`}:
      </span>{" "}
      {splitAt(match.text, sought).map((part, index) =>
        index % 2 === 1 ? (
          <mark key={index} className="rounded-sm bg-amber-200 px-0.5 text-ink dark:bg-amber-400">
            {part}
          </mark>
        ) : (
          part
        ),
      )}
    </p>
  );
}
