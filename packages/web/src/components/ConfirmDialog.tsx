import type { ReactNode } from "react";

import { useForm } from "../lib/use-form";
import { Dialog } from "./Dialog";
import { FormProblem } from "./TextField";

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
