import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface DialogProps {
  title: string;
  onClose(): void;
  children: ReactNode;
  /** Shown under the title and read as the dialog's description. */
  description?: ReactNode;
  /** For what is shown only once: a click beside the dialog does not close it. */
  keepOpen?: boolean;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea, select, [tabindex]:not([tabindex="-1"])';

/**
 * A modal dialog: focus moves into it when it opens (to its field with autoFocus, if one has it), Tab stays inside it,
 * Escape or a click on the backdrop (unless `keepOpen`) closes it, and focus goes back to what
 * had it before. Built by hand because jsdom has no HTMLDialogElement.showModal.
 *
 * It is rendered at the end of the page's body: inside what opened it, it
 * could be under the app's header, as in the span panel, whose sticky
 * heading is a layer below that header.
 */
export function Dialog({ title, description, keepOpen = false, onClose, children }: DialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [before] = useState(() => document.activeElement);

  useEffect(() => {
    // Not `before` alone: a dialog this one took the place of has only now given the focus back.
    const active = document.activeElement;
    const inside = dialogRef.current?.contains(active) === true;
    const opener = inside ? before : active;
    if (!inside) {
      dialogRef.current?.focus();
    }
    return () => {
      // The body has the focus when nothing does: nothing to give it back to.
      if (opener instanceof HTMLElement && opener !== document.body) {
        opener.focus();
      }
    };
  }, [before]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab" || dialogRef.current === null) {
      return;
    }
    // Without what Tab passes over, such as the tab of the language not chosen.
    const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(({ tabIndex }) => tabIndex >= 0);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (first === undefined || last === undefined) {
      event.preventDefault();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === dialogRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-gray-950/60 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !keepOpen) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description === undefined ? undefined : descriptionId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="max-h-[90vh] w-full max-w-2xl overflow-auto rounded-lg border border-gray-200 bg-white p-5 shadow-xl outline-none dark:border-gray-800 dark:bg-gray-950"
      >
        <div className="flex items-start gap-3">
          <h2 id={titleId} className="min-w-0 break-words text-[20px]">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="ml-auto rounded px-2 text-lg leading-none text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            ×
          </button>
        </div>
        {description !== undefined && (
          <div id={descriptionId} className="mt-2 text-sm text-gray-600 dark:text-gray-400">
            {description}
          </div>
        )}
        <div className="mt-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
