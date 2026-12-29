import { useId, useState } from "react";

import type { ProjectUsage } from "../../api/account";
import { useForgetRuns, useUsage } from "../../api/queries";
import { helpLinkClass } from "../../components/AuthPage";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ErrorState } from "../../components/ErrorState";
import { PageHead } from "../../components/PageHead";
import { isWholeServer, type SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { formatBytes } from "../../lib/format";
import { usePageTitle } from "../../lib/page-title";
import { SITE_URL } from "../../lib/site";
import { nextMonth, reachedLimit } from "../../lib/usage";
import { amount } from "../../lib/words";
import { PlanOfWorkspace, PlanPart } from "./PlanPart";
import { cell, DownloadRuns, fromMd, headCell, Loading, RowGone, SettingsTable } from "./parts";

const number = (value: number) => value.toLocaleString("en-US");

/** What the workspace recorded this month and what it keeps, against its limits where it has some. */
export function UsageSection({ person }: { person: SignedInAccess }) {
  const { workspace } = person;
  const isOwner = workspace.role === "owner";
  usePageTitle("Usage");
  const usage = useUsage(workspace.id);
  const [deleting, setDeleting] = useState<ProjectUsage | null>(null);
  const [gone, setGone] = useState<string | null>(null);

  return (
    <>
      <PageHead title="Usage">
        What {isWholeServer(person) ? "this server" : workspace.name} records and keeps. A step is one model call, tool call or other part of a run.
      </PageHead>
      {usage.data !== undefined ? (
        <>
          {usage.data.serverFull && (
            <p role="note" className="max-w-[640px] rounded-md bg-amber-100 px-3.5 py-2.5 text-[15px] text-amber-900 dark:bg-amber-950 dark:text-amber-100">
              This server has no room for more. New runs are recorded once whoever runs it has made some.
            </p>
          )}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(280px,100%),1fr))] gap-x-12 gap-y-8">
            <Meter
              value={usage.data.steps}
              most={usage.data.limits.steps}
              shown={number}
              what={usage.data.steps === 1 && usage.data.limits.steps === null ? "step this month" : "steps this month"}
            >
              {usage.data.limits.steps !== null && usage.data.steps >= usage.data.limits.steps
                ? `Used up: new runs are recorded from ${nextMonth(usage.data.month)}.`
                : `Counts from zero again on ${nextMonth(usage.data.month)}.`}
            </Meter>
            <Meter value={usage.data.bytes} most={usage.data.limits.bytes} shown={formatBytes} what="kept">
              {usage.data.limits.bytes !== null && usage.data.bytes >= usage.data.limits.bytes
                ? `Full: new runs are recorded once ${isOwner ? "you delete" : "the owner deletes"} some.`
                : usage.data.keptDays === null
                  ? `Runs are kept until ${isOwner ? "you delete" : "the owner deletes"} them.`
                  : `A run is deleted ${amount(usage.data.keptDays, "day")} after it started.`}
            </Meter>
          </div>
          {usage.data.paid !== null && (isOwner ? <PlanPart /> : <PlanOfWorkspace paid={usage.data.paid} name={workspace.name} />)}
          <section className="flex flex-col gap-2.5">
            <h2 className="text-[22px]">By project</h2>
            {gone !== null && <RowGone>{gone}</RowGone>}
            <SettingsTable
              caption="What each project recorded this month, and what it keeps"
              head={
                <>
                  <th scope="col" className={headCell}>Project</th>
                  <th scope="col" className={`${headCell} ${fromMd} text-right`}>Runs this month</th>
                  <th scope="col" className={`${headCell} ${fromMd} text-right`}>Steps this month</th>
                  <th scope="col" className={`${headCell} ${fromMd} text-right`}>Kept</th>
                  {isOwner && (
                    <th scope="col" className="w-px">
                      <span className="sr-only">Actions</span>
                    </th>
                  )}
                </>
              }
            >
              {usage.data.projects.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  onDelete={
                    isOwner
                      ? () => {
                          setGone(null);
                          setDeleting(project);
                        }
                      : undefined
                  }
                />
              ))}
            </SettingsTable>
          </section>
          <section className="flex max-w-[640px] flex-col items-start gap-3">
            <h2 className="text-[22px]">Take the runs with you</h2>
            <p className="text-gray-600 dark:text-gray-400">
              Every run of {isWholeServer(person) ? "this server" : workspace.name} in one file, with all it holds. Another Reincarn8 server can record
              them again from it.
            </p>
            <DownloadRuns workspace={workspace} />
          </section>
          {(usage.data.limits.steps !== null || usage.data.limits.bytes !== null) && (
            <section className="flex max-w-[640px] flex-col gap-2 border-t border-gray-200 pt-5 dark:border-gray-800">
              <h2 className="text-[22px]">{reachedLimit(usage.data) === null ? "When it’s full" : "While it’s full"}</h2>
              <p className="text-gray-600 dark:text-gray-400">
                Your agents keep working, and the runs you have stay. New ones are not recorded{" "}
                {usage.data.limits.steps === null
                  ? `until ${isOwner ? "you delete" : "the owner deletes"} some old ones.`
                  : usage.data.limits.bytes === null
                    ? "until the next month."
                    : `until the next month, or until ${isOwner ? "you delete" : "the owner deletes"} some old ones if it is the space that ran out.`}
              </p>
              {person.github !== null && (
                <p className="text-gray-600 dark:text-gray-400">
                  Need more?{" "}
                  <a href={`${SITE_URL}setup`} target="_blank" rel="noreferrer" className={helpLinkClass}>
                    Run Reincarn8 yourself
                  </a>
                  : it’s free, and you set the limits.
                </p>
              )}
            </section>
          )}
        </>
      ) : usage.isError ? (
        <ErrorState title="Could not load the usage" error={usage.error} what="The usage" onRetry={() => void usage.refetch()} />
      ) : (
        <Loading />
      )}
      {deleting !== null && <DeleteRunsDialog project={deleting} keptDays={usage.data?.keptDays ?? null} onClose={() => setDeleting(null)} onDeleted={setGone} />}
    </>
  );
}

interface MeterProps {
  value: number;
  /** Null for no limit: then there is nothing to measure it against. */
  most: number | null;
  shown(value: number): string;
  what: string;
  children: string;
}

/** The tape's colours, in stripes, as under the header. */
const TAPE = "linear-gradient(#fdb14f 20%, #ff8145 20% 40%, #f7564f 40% 60%, #c92a70 60% 80%, #6a35bd 80%)";

function Meter({ value, most, shown, what, children }: MeterProps) {
  const of = most === null ? "" : ` of ${shown(most)}`;
  return (
    <div className="flex flex-col gap-2.5">
      <p className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="font-title text-[30px] leading-tight font-extrabold [font-stretch:78%]">
          {shown(value)}
          <span className="text-gray-600 dark:text-gray-400">{of}</span>
        </span>{" "}
        <span className="text-[15px] font-semibold">{what}</span>
      </p>
      {most !== null && (
        <div aria-hidden="true" className="h-3.5 overflow-hidden rounded-sm bg-[var(--key)]">
          <div className="h-full" style={{ width: `${Math.min(100, (value / most) * 100)}%`, backgroundImage: TAPE }} />
        </div>
      )}
      <p className="text-sm text-gray-600 dark:text-gray-400">{children}</p>
    </div>
  );
}

function ProjectRow({ project, onDelete }: { project: ProjectUsage; onDelete: (() => void) | undefined }) {
  const { name, runs, steps, bytes } = project;
  return (
    <tr>
      <th scope="row" className={`${cell} font-semibold [overflow-wrap:anywhere]`}>
        {name}
        <div className="text-sm font-normal text-gray-600 md:hidden dark:text-gray-400">
          {amount(runs, "run")} and {amount(steps, "step")} this month, <span className="whitespace-nowrap">{formatBytes(bytes)} kept</span>
        </div>
      </th>
      <td className={`${cell} ${fromMd} text-right`}>{number(runs)}</td>
      <td className={`${cell} ${fromMd} text-right`}>{number(steps)}</td>
      <td className={`${cell} ${fromMd} text-right whitespace-nowrap`}>{formatBytes(bytes)}</td>
      {onDelete !== undefined && (
        <td className="py-3">
          <div className="flex justify-end">
            <button type="button" onClick={onDelete} aria-label={`Delete runs of ${name}`} className="key whitespace-nowrap">
              Delete runs
            </button>
          </div>
        </td>
      )}
    </tr>
  );
}

const AGES = [
  { days: 90, name: "Older than 90 days" },
  { days: 30, name: "Older than 30 days" },
  { days: 7, name: "Older than 7 days" },
  { days: 0, name: "Every run" },
];

interface DeleteRunsDialogProps {
  project: ProjectUsage;
  /** The server deletes older runs itself, so there are none to choose. */
  keptDays: number | null;
  onClose(): void;
  onDeleted(said: string): void;
}

function DeleteRunsDialog({ project, keptDays, onClose, onDeleted }: DeleteRunsDialogProps) {
  const { accountApi } = useConnection();
  const forgetRuns = useForgetRuns();
  const ages = AGES.filter((age) => keptDays === null || age.days < keptDays);
  const [days, setDays] = useState(() => (ages.find((age) => age.days === 30) ?? ages[0])?.days ?? 0);
  const id = useId();
  return (
    <ConfirmDialog
      title={`Delete runs of ${project.name}?`}
      confirm="Delete them"
      keep="Keep them"
      onClose={onClose}
      onConfirm={async () => {
        const deleted = await accountApi.deleteRuns(project.id, days);
        forgetRuns();
        onClose();
        onDeleted(
          deleted > 0
            ? `${amount(deleted, "run")} of ${project.name} ${deleted === 1 ? "is" : "are"} deleted.`
            : `${project.name} has no runs${days === 0 ? "" : ` older than ${days} days`}.`,
        );
      }}
      choice={
        <div className="flex max-w-[320px] flex-col gap-1.5">
          <label htmlFor={id} className="font-semibold">
            Which ones
          </label>
          <select
            id={id}
            value={days}
            onChange={(event) => setDays(Number(event.target.value))}
            className="h-11 rounded border border-gray-500 bg-white px-3 dark:bg-gray-900"
          >
            {ages.map((age) => (
              <option key={age.days} value={age.days}>
                {age.name}
              </option>
            ))}
          </select>
        </div>
      }
    >
      They go for everyone here, with their steps, and links to them stop working. You can’t undo this. It makes room; it gives back none of this month’s steps.
    </ConfirmDialog>
  );
}
