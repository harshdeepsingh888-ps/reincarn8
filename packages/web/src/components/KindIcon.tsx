import type { SpanKind } from "../api/types";

interface KindStyle {
  letter: string;
  bar: string;
}

/**
 * Full class names, so Tailwind sees them. The same in both themes: the bars lie on the tape, which is always dark.
 * The letter's square has its bar's colour, light enough for ink on all five (6:1 or better).
 */
export const KIND_STYLES: Record<SpanKind, KindStyle> = {
  agent: {
    letter: "A",
    bar: "bg-[#a488f0]",
  },
  llm: {
    letter: "L",
    bar: "bg-cyan",
  },
  tool: {
    letter: "T",
    bar: "bg-go",
  },
  retrieval: {
    letter: "R",
    bar: "bg-emerald-300",
  },
  function: {
    letter: "F",
    bar: "bg-gray-300",
  },
};

export function kindStyle(kind: string): KindStyle {
  return KIND_STYLES[kind as SpanKind] ?? KIND_STYLES.function;
}

export function KindIcon({ kind }: { kind: string }) {
  const style = kindStyle(kind);
  return (
    <span
      title={kind}
      className={`inline-flex size-[18px] shrink-0 items-center justify-center font-sans text-[11px] leading-none font-bold text-ink ${style.bar}`}
    >
      <span aria-hidden="true">{style.letter}</span>
      <span className="sr-only">{kind}</span>
    </span>
  );
}
