import { useMemo, useState } from "react";

import type { AlertForm, ListedAlert, Project } from "../../api/account";
import { useAlerts, useTrends } from "../../api/queries";
import { Ago } from "../../components/Ago";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/Dialog";
import { ErrorState } from "../../components/ErrorState";
import { PageHead } from "../../components/PageHead";
import { SelectField } from "../../components/SelectField";
import { FormProblem, TextField } from "../../components/TextField";
import type { SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { alertInWords } from "../../lib/alerts";
import { usePageTitle } from "../../lib/page-title";
import { trendTimes } from "../../lib/trends";
import { useForm } from "../../lib/use-form";
import { cell, fromMd, headCell, Loading, RowGone, SettingsTable } from "./parts";

type Open = { dialog: "make" } | { dialog: "delete"; alert: ListedAlert } | null;

/** Messages to Slack or Discord when runs of the workspace fail, are scored bad or cost too much. */
export function AlertsSection({ person: { workspace, project } }: { person: SignedInAccess }) {
  usePageTitle("Alerts");
  const { accountApi } = useConnection();
  const alerts = useAlerts(workspace.id);
  const [open, setOpen] = useState<Open>(null);
  const [done, setDone] = useState<string | null>(null);
  const owns = workspace.role === "owner";
  const show = (next: Open) => {
    setDone(null);
    setOpen(next);
  };

  return (
    <>
      <PageHead
        title="Alerts"
        action={
          owns && (
            <button type="button" onClick={() => show({ dialog: "make" })} className="key go">
              Add an alert
            </button>
          )
        }
      >
        A message in Slack or Discord when runs fail, are scored bad or cost too much, within a minute or two. While it goes on, you hear once an hour, or once a day.
        {!owns && " The owner of this workspace adds and deletes them."}
      </PageHead>
      {done !== null && <RowGone>{done}</RowGone>}
      {alerts.data !== undefined ? (
        alerts.data.length === 0 ? (
          <p className="py-8 text-gray-600 dark:text-gray-400">There is no alert, so nobody hears of runs that fail unless they look here.</p>
        ) : (
          <SettingsTable
            caption="Alerts of this workspace"
            head={
              <>
                <th scope="col" className={headCell}>Writes when</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Project</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Sends to</th>
                <th scope="col" className={`${headCell} ${fromMd}`}>Last message</th>
                {owns && (
                  <th scope="col" className="w-px">
                    <span className="sr-only">Delete</span>
                  </th>
                )}
              </>
            }
          >
            {alerts.data.map((alert) => (
              <AlertRow key={alert.id} alert={alert} onDelete={owns ? () => show({ dialog: "delete", alert }) : undefined} />
            ))}
          </SettingsTable>
        )
      ) : alerts.isError ? (
        <ErrorState title="Could not load the alerts" error={alerts.error} what="Alerts" onRetry={() => void alerts.refetch()} />
      ) : (
        <Loading />
      )}
      {open?.dialog === "make" && (
        <AddAlertDialog
          project={project}
          onClose={() => setOpen(null)}
          onMade={({ sendsTo }) => {
            setOpen(null);
            setDone(`The alert is on. Its first message is in ${sendsTo}.`);
            void alerts.refetch();
          }}
        />
      )}
      {open?.dialog === "delete" && (
        <ConfirmDialog
          title="Delete this alert?"
          confirm="Delete the alert"
          keep="Keep it"
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            try {
              await accountApi.deleteAlert(open.alert.id);
              setOpen(null);
              setDone("The alert is deleted.");
            } finally {
              // One that is deleted already is why it can fail.
              void alerts.refetch();
            }
          }}
        >
          <b className="[overflow-wrap:anywhere]">{alertInWords(open.alert)}</b>, in the project {open.alert.project}: {open.alert.sendsTo} no longer hears of it.
        </ConfirmDialog>
      )}
    </>
  );
}

function AlertRow({ alert, onDelete }: { alert: ListedAlert; onDelete?(): void }) {
  const last =
    alert.problem !== null ? (
      <span className="font-semibold text-red-700 dark:text-red-300">Did not get there. {alert.problem}</span>
    ) : alert.lastSentAt === null ? (
      "None yet"
    ) : (
      <Ago time={alert.lastSentAt} />
    );
  return (
    <tr>
      <th scope="row" className={`${cell} font-semibold [overflow-wrap:anywhere]`}>
        {alertInWords(alert)}
        <div className="mt-0.5 flex flex-col text-sm font-normal text-gray-600 md:hidden dark:text-gray-400">
          <span>
            {alert.project}, to {alert.sendsTo}
          </span>
          <span>Last message: {last}</span>
        </div>
      </th>
      <td className={`${cell} ${fromMd} min-w-28 [overflow-wrap:anywhere]`}>{alert.project}</td>
      <td className={`${cell} ${fromMd} min-w-32 [overflow-wrap:anywhere]`}>{alert.sendsTo}</td>
      <td className={`${cell} ${fromMd}`}>{last}</td>
      {onDelete !== undefined && (
        <td className="py-3 text-right">
          <button type="button" onClick={onDelete} aria-label={`Delete the alert: ${alertInWords(alert)}`} className="key small">
            Delete
          </button>
        </td>
      )}
    </tr>
  );
}

/** What the number is, by what is counted, and one to begin with. */
const AMOUNTS: Record<string, { label: string; first: string; hint?: string }> = {
  failed: { label: "At least how many", first: "1" },
  failedShare: { label: "At least what percent", first: "20", hint: "Counts once there are 10 runs." },
  cost: { label: "At least how many dollars", first: "5" },
  bad: { label: "At least how many", first: "1", hint: "Marked Bad here, or by a check in your code." },
};

const EMPTY: AlertForm = { metric: "failed", atLeast: "1", per: "hour", agent: "", webhookUrl: "" };

function AddAlertDialog({ project, onClose, onMade }: { project: Project; onClose(): void; onMade(alert: ListedAlert): void }) {
  const { accountApi } = useConnection();
  const [values, setValues] = useState(EMPTY);
  const set = (more: Partial<AlertForm>) => setValues((before) => ({ ...before, ...more }));
  const form = useForm(["atLeast", "webhookUrl"], async () => onMade(await accountApi.makeAlert(project.id, values)));
  // Whose names there are to choose from.
  const lately = useMemo(() => trendTimes({ since: "30d", from: null, to: null }, Date.now()), []);
  const agents = (useTrends(lately, null).data?.names ?? []).flatMap(({ name }) => (name === null ? [] : [name]));
  const amount = AMOUNTS[values.metric];

  return (
    <Dialog title="Add an alert" onClose={onClose}>
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField label="Write when" name="metric" value={values.metric} onChange={(metric) => set({ metric, atLeast: AMOUNTS[metric]?.first ?? "" })} first>
            <option value="failed">Runs fail</option>
            <option value="failedShare">A share of the runs fails</option>
            <option value="bad">Runs are scored bad</option>
            <option value="cost">The runs cost too much</option>
          </SelectField>
          <SelectField label="Agent" name="agent" value={values.agent} onChange={(agent) => set({ agent })}>
            <option value="">Every agent</option>
            {agents.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </SelectField>
          <TextField
            label={amount?.label ?? ""}
            name="atLeast"
            value={values.atLeast}
            onChange={(atLeast) => set({ atLeast })}
            autoComplete="off"
            hint={amount?.hint}
            problem={form.fieldProblems.atLeast}
          />
          <SelectField label="Within" name="per" value={values.per} onChange={(per) => set({ per })}>
            <option value="hour">An hour</option>
            <option value="day">A day</option>
          </SelectField>
        </div>
        <TextField
          label="Webhook address"
          name="webhookUrl"
          value={values.webhookUrl}
          onChange={(webhookUrl) => set({ webhookUrl })}
          autoComplete="off"
          hint={
            <>
              From Slack: your app’s page at api.slack.com/apps, then Incoming Webhooks. From Discord: Edit Channel, then Integrations, then
              Webhooks. Whoever has it can write there, so it is not shown again.
            </>
          }
          problem={form.fieldProblems.webhookUrl}
        />
        <p className="text-[15px] text-gray-600 dark:text-gray-400">
          It is about the project <b className="[overflow-wrap:anywhere]">{project.name}</b>. A first message goes there now, so you see that it works.
        </p>
        <div className="flex flex-wrap gap-3">
          <button type="submit" aria-disabled={form.busy} className="key go">
            {form.busy ? "Sending the first message…" : "Add the alert"}
          </button>
          <button type="button" onClick={onClose} className="key">
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}
