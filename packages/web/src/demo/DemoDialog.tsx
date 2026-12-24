import type { ComponentProps } from "react";

import { Dialog as RealDialog } from "../components/Dialog";
import { NeedsServer } from "./NeedsServer";

/**
 * The demo's Dialog (swapped in by the demo build). Only "Replay from here"
 * and "Make this a test" open dialogs, and both need a server: each still
 * shows its commands, under a note that says so.
 */
export function Dialog({ children, ...props }: ComponentProps<typeof RealDialog>) {
  return (
    <RealDialog {...props}>
      <p
        role="note"
        className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
      >
        <NeedsServer />
      </p>
      {children}
    </RealDialog>
  );
}
