import type { ReactNode } from "react";

/** The top of a page: its name, what it is about, and on the right what one does on it. */
export function PageHead({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className={`flex min-w-0 flex-col gap-1 ${children === undefined ? "flex-1" : "flex-[1_1_320px]"}`}>
        <h1 className="text-[28px]">{title}</h1>
        {children !== undefined && <p className="max-w-[72ch] text-[15px] text-gray-600 dark:text-gray-400">{children}</p>}
      </div>
      {action !== undefined && <div className="flex flex-wrap items-center gap-2">{action}</div>}
    </div>
  );
}
