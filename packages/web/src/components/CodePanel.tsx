import { CopyButton } from "./CopyButton";

interface CodePanelProps {
  /** Where the text goes, or what it is. */
  title: string;
  text: string;
  /** What the button says, and what it copies for screen readers. */
  copy: string;
  copyLabel: string;
}

/** Something to take from the page: a command, a key or code, on ink in both themes. Long lines wrap. */
export function CodePanel({ title, text, copy, copyLabel }: CodePanelProps) {
  return (
    <div className="rounded-lg bg-ink px-[18px] pt-3 pb-4 text-paper dark:bg-[#25124f]">
      <div className="flex min-h-[34px] items-center justify-between gap-3">
        <span className="text-[13px] font-semibold text-[#cfc3ea]">{title}</span>
        <span className="on-ink">
          <CopyButton text={text} label={copyLabel}>
            {copy}
          </CopyButton>
        </span>
      </div>
      <pre className="mt-1.5 text-[13px] leading-[1.75] [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</pre>
    </div>
  );
}
