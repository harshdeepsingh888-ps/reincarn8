import type { SpanKind } from "../api/types";

interface KindStyle {
  letter: string;
  badge: string;
  bar: string;
}

/** Full class names, so Tailwind sees them. The same in both themes: the bars lie on the tape, which is always dark. */
export const KIND_STYLES: Record<SpanKind, KindStyle> = {
  agent: {
    letter: "A",
    badge: "bg-indigo-500 text-white",
    bar: "bg-[#a488f0]",
  },
  llm: {
    letter: "L",
    badge: "bg-cyan text-ink",
    bar: "bg-cyan",
  },
  tool: {
    letter: "T",
    badge: "bg-go text-ink",
    bar: "bg-go",
  },
  retrieval: {
    letter: "R",
    badge: "bg-emerald-300 text-ink",
    bar: "bg-emerald-300",
  },
  function: {
    letter: "F",
    badge: "bg-gray-300 text-ink",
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
      className={`inline-flex size-[18px] shrink-0 items-center justify-center font-sans text-[11px] leading-none font-bold ${style.badge}`}
    >
      <span aria-hidden="true">{style.letter}</span>
      <span className="sr-only">{kind}</span>
    </span>
  );
}
