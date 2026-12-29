import { useEffect, useRef, type ReactNode } from "react";

import type { Contents } from "../../api/account";
import { helpLinkClass } from "../../components/AuthPage";
import { CodePanel } from "../../components/CodePanel";
import { Dialog } from "../../components/Dialog";
import { FormProblem } from "../../components/TextField";
import { formatRelativeTime, formatTimestamp } from "../../lib/format";
import { SITE_URL } from "../../lib/site";
import { useForm } from "../../lib/use-form";
import { useNow } from "../../lib/use-now";
import { amount, listed } from "../../lib/words";

/** A section's name, what it is about, and its main button. */
export function SectionHead({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="flex flex-[1_1_320px] flex-col gap-1.5">
        <h1 className="text-[28px] sm:text-[32px]">{title}</h1>
        <p className="max-w-[62ch] text-[15px] text-gray-600 dark:text-gray-400">{children}</p>
      </div>
      {action}
    </div>
  );
}

/** One thing in a section, with a line over it. */
export function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex max-w-[460px] flex-col gap-4 border-t border-gray-200 pt-5 dark:border-gray-800">
      <h2 className="text-[22px]">{title}</h2>
      {children}
    </section>
  );
}

/** Said beside the button that did it, and read out. Rendered empty before, so that screen readers notice the change. */
export function Done({ children }: { children: string }) {
  return (
    <span role="status" className="text-[15px] font-semibold text-emerald-700 dark:text-emerald-400">
      {children}
    </span>
  );
}

/** What a section's list says while there is none to show. */
export function Loading() {
  return (
    <p role="status" className="py-8 text-sm text-gray-600 dark:text-gray-400">
      Loading…
    </p>
  );
}

/**
 * What was just done to a row that is gone, with the button that did it: it
 * takes the focus, which would be nowhere, and so is read out.
 */
export function RowGone({ children }: { children: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => ref.current?.focus(), [children]);
  return (
    <p ref={ref} tabIndex={-1} className="text-[15px] font-semibold text-emerald-700 outline-none dark:text-emerald-400">
      {children}
    </p>
  );
}

/** A time in words, in full on hover. Never ahead of now, should the server's clock be. */
export function Ago({ time }: { time: string }) {
  const now = Math.max(useNow(), Date.parse(time));
  return (
    <time dateTime={time} title={formatTimestamp(time)}>
      {formatRelativeTime(time, now)}
    </time>
  );
}

/** The cells of a settings table. Below md what is in the other columns goes under the name. */
export const headCell = "py-2.5 pr-3 font-semibold";
export const cell = "py-3 pr-3";
export const fromMd = "hidden md:table-cell";

export function SettingsTable({ caption, head, children }: { caption: string; head: ReactNode; children: ReactNode }) {
  return (
    <table className="w-full text-left text-[15px]">
      <caption className="sr-only">{caption}</caption>
      <thead className="border-b-[3px] border-ink text-[13px] text-gray-600 dark:border-gray-300 dark:text-gray-400">
        <tr>{head}</tr>
      </thead>
      <tbody className="divide-y divide-gray-200 border-b border-gray-200 dark:divide-gray-800 dark:border-gray-800">{children}</tbody>
    </table>
  );
}

/** What is deleted with a workspace: how much, once the server has said. */
export function inWords(contents: Omit<Contents, "people"> | undefined): string {
  return contents === undefined
    ? "every project, run and key"
    : listed([amount(contents.projects, "project"), amount(contents.runs, "run"), amount(contents.keys, "key")]);
}

interface ConfirmDialogProps {
  title: string;
  /** What will happen, for someone who has to decide. */
  children: ReactNode;
  /** Something more to decide, under it. */
  choice?: ReactNode;
  confirm: string;
  keep: string;
  onConfirm(): Promise<void>;
  onClose(): void;
}

/** Asks before something that can't be undone. */
export function ConfirmDialog({ title, children, choice, confirm, keep, onConfirm, onClose }: ConfirmDialogProps) {
  const form = useForm([], onConfirm);
  return (
    <Dialog title={title} onClose={onClose}>
      <form ref={form.ref} onSubmit={form.onSubmit} className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <p className="text-gray-600 dark:text-gray-400">{children}</p>
        {choice}
        <div className="flex flex-wrap gap-3">
          <button type="submit" aria-disabled={form.busy} className="key fail">
            {confirm}
          </button>
          <button type="button" onClick={onClose} className="key">
            {keep}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Addresses that mean the computer the browser is on, to every computer. */
const THIS_COMPUTER = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/;

/** A link to send to someone, shown once. */
export function LinkDialog({ title, path, token, children, onClose }: { title: string; path: string; token: string; children: ReactNode; onClose(): void }) {
  const { origin, hostname } = window.location;
  return (
    <Dialog title={title} onClose={onClose} keepOpen>
      <div className="flex flex-col gap-4">
        <p className="text-gray-600 dark:text-gray-400">{children}</p>
        <CodePanel title="Link" text={`${origin}${path}#${token}`} copy="Copy" copyLabel="Copy the link" />
        {THIS_COMPUTER.test(hostname) && (
          <p className="text-[15px] text-gray-600 dark:text-gray-400">
            It has the address of this page, <code>{hostname}</code>, which opens only on this computer. To let others in, see{" "}
            <a href={`${SITE_URL}docs/self-hosting`} target="_blank" rel="noreferrer" className={helpLinkClass}>
              Self-hosting
            </a>
            .
          </p>
        )}
        <div>
          <button type="button" onClick={onClose} className="key go">
            Done
          </button>
        </div>
      </div>
    </Dialog>
  );
}
