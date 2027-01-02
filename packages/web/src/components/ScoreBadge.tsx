import type { RunScore } from "../api/types";

/** A thumb, up or down: a ✓ or ✕ says whether a run ended well, which is another thing. In line with the word after it. */
export function Thumb({ down }: { down: boolean }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={`inline h-3.5 w-3.5 flex-none fill-current align-[-2px] ${down ? "rotate-180" : ""}`}>
      <path d="M1 7h3v7.5H1zM5.3 7.2 8.3 1.3a1.6 1.6 0 0 1 2 1.9L9.7 6h3.5a1.7 1.7 0 0 1 1.65 2.1l-1.25 5a1.8 1.8 0 0 1-1.75 1.4H5.3z" />
    </svg>
  );
}

const WORDS: Record<RunScore, string> = { good: "Good", bad: "Bad" };

/** What someone or something thinks of a run. */
export function ScoreBadge({ score }: { score: RunScore }) {
  return (
    <span
      className={`text-xs font-semibold whitespace-nowrap ${
        score === "bad" ? "text-red-700 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"
      }`}
    >
      <Thumb down={score === "bad"} />{" "}
      {WORDS[score]}
    </span>
  );
}
