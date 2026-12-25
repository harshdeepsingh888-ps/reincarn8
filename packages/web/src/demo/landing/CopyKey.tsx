import { useEffect, useState } from "react";

/** For a browser that refuses the clipboard API: selects the text in a field nobody sees and copies that. */
function copyByHand(text: string): boolean {
  const before = document.activeElement;
  const box = document.createElement("textarea");
  box.value = text;
  box.style.position = "fixed";
  box.style.opacity = "0";
  document.body.appendChild(box);
  box.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    box.remove();
    if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  }
}

/** Copies the text; false when the browser refuses. It never throws. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copyByHand(text);
  }
}

interface CopyKeyProps {
  text: string;
  /** What it copies, for screen readers. */
  label: string;
  /** What it says until it is pressed. */
  children: string;
  className?: string;
}

/**
 * A button that copies a command, and says for a moment whether it did. Its
 * name stays what it copies, so a status next to it tells screen readers.
 */
export function CopyKey({ text, label, children, className = "" }: CopyKeyProps) {
  const [copied, setCopied] = useState<{ ok: boolean } | null>(null);

  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  const result = copied === null ? null : copied.ok ? "Copied" : "Not copied";
  return (
    <>
      <button
        type="button"
        className={`key needs-js ${className}`.trim()}
        onClick={() => void copyText(text).then((ok) => setCopied({ ok }))}
        aria-label={label}
      >
        {result ?? children}
      </button>
      <span className="unseen" role="status">
        {result}
      </span>
    </>
  );
}
