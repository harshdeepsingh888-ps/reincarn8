import { useId, useState } from "react";

import type { Invite, Person } from "../../api/account";
import { usePeople } from "../../api/queries";
import { Ago } from "../../components/Ago";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ErrorState } from "../../components/ErrorState";
import { PageHead } from "../../components/PageHead";
import { FormProblem } from "../../components/TextField";
import { isWholeServer, type SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { formatDate } from "../../lib/format";
import { firstName } from "../../lib/label-name";
import { usePageTitle } from "../../lib/page-title";
import { PATHS } from "../../lib/paths";
import { useAction } from "../../lib/use-form";
import { cell, fromMd, headCell, LinkDialog, Loading, RowGone, SettingsTable } from "./parts";

type Open =
  | { dialog: "invite"; token: string }
  | { dialog: "reset"; person: Person; token: string }
  | { dialog: "remove"; person: Person }
  | null;

/** Who is in the workspace, and the invites that were not used yet. For its owner. */
export function PeopleSection({ person: signedIn }: { person: SignedInAccess }) {
  const { user, workspaces, workspace } = signedIn;
  const where = isWholeServer(signedIn) ? "on this server" : `in ${workspace.name}`;
  /** Whoever signs in with GitHub has no password to lose, and may well have an account already. */
  const withGitHub = signedIn.github !== null;
  usePageTitle("People");
  const { accountApi } = useConnection();
  const people = usePeople(workspace.id);
  const action = useAction();
  const [open, setOpen] = useState<Open>(null);
  const [gone, setGone] = useState<string | null>(null);

  const act = (does: () => Promise<void>) => {
    setGone(null);
    action.run(does);
  };

  const invite = () =>
    act(async () => {
      setOpen({ dialog: "invite", token: await accountApi.invite(workspace.id) });
      void people.refetch();
    });

  const makeResetLink = (person: Person) =>
    act(async () => setOpen({ dialog: "reset", person, token: await accountApi.makeResetLink(workspace.id, person.id) }));

  const cancelInvite = ({ id }: Invite) =>
    act(async () => {
      try {
        await accountApi.cancelInvite(workspace.id, id);
        setGone("The invite is cancelled. Its link no longer works.");
      } finally {
        // An invite that is gone already is why it can fail.
        void people.refetch();
      }
    });

  return (
    <>
      <PageHead
        title="People"
        action={
          <button type="button" onClick={invite} aria-disabled={action.busy} className="key go">
            Invite someone
          </button>
        }
      >
        Everyone here can see every run {where}{withGitHub && workspaces.length > 1 && ", and nothing in your others"}.
      </PageHead>
      <FormProblem>{action.problem}</FormProblem>
      {gone !== null && <RowGone>{gone}</RowGone>}
      {people.data !== undefined ? (
        <SettingsTable
          caption={`People ${where}, and invites that were not used yet`}
          head={
            <>
              <th scope="col" className={headCell}>Name</th>
              <th scope="col" className={`${headCell} ${fromMd}`}>Role</th>
              <th scope="col" className={`${headCell} ${fromMd}`}>Last here</th>
              <th scope="col" className="w-px">
                <span className="sr-only">Actions</span>
              </th>
            </>
          }
        >
          {people.data.people.map((person) => (
            <PersonRow
              key={person.id}
              person={person}
              you={person.id === user.id}
              busy={action.busy}
              onReset={withGitHub ? undefined : () => makeResetLink(person)}
              onRemove={() => {
                setGone(null);
                setOpen({ dialog: "remove", person });
                // They may have made a key since the list was loaded.
                void people.refetch();
              }}
            />
          ))}
          {people.data.invites.map((unused) => (
            <InviteRow key={unused.id} invite={unused} busy={action.busy} onCancel={() => cancelInvite(unused)} />
          ))}
        </SettingsTable>
      ) : people.isError ? (
        <ErrorState title="Could not load the people" error={people.error} what="People" onRetry={() => void people.refetch()} />
      ) : (
        <Loading />
      )}
      <div className="flex flex-wrap gap-x-8 gap-y-5 pt-2">
        <Role name="An owner">adds and removes people, deletes runs, and makes and revokes every key.</Role>
        <Role name="A member">sees, replays and compares runs, and makes and revokes their own keys.</Role>
      </div>
      {open?.dialog === "invite" && (
        <LinkDialog title="Send this link" path={PATHS.join} token={open.token} onClose={() => setOpen(null)}>
          It lets one person {withGitHub ? `join ${workspace.name}` : "make an account"}. It works once, for 7 days, and is shown only now.
        </LinkDialog>
      )}
      {open?.dialog === "reset" && (
        <LinkDialog
          title={`Send ${firstName(open.person.name)} this link`}
          path={PATHS.reset}
          token={open.token}
          onClose={() => setOpen(null)}
        >
          It lets {firstName(open.person.name)} choose a new password. It works once, for an hour, and is shown only now.
        </LinkDialog>
      )}
      {open?.dialog === "remove" && (
        <RemoveDialog
          withGitHub={withGitHub}
          person={people.data?.people.find(({ id }) => id === open.person.id) ?? open.person}
          onClose={() => setOpen(null)}
          onRemove={async (revokeKeys) => {
            try {
              await accountApi.removePerson(workspace.id, open.person.id, { revokeKeys });
              setOpen(null);
              setGone(`${open.person.name} is removed${revokeKeys ? ", and the API keys they made are revoked" : ""}.`);
            } finally {
              void people.refetch();
            }
          }}
        />
      )}
    </>
  );
}

interface RemoveDialogProps {
  person: Person;
  withGitHub: boolean;
  onRemove(revokeKeys: boolean): Promise<void>;
  onClose(): void;
}

function RemoveDialog({ person, withGitHub, onRemove, onClose }: RemoveDialogProps) {
  const id = useId();
  const [revokeKeys, setRevokeKeys] = useState(false);
  const first = firstName(person.name);
  const made = person.keys === 1 ? "the API key" : `the ${person.keys} API keys`;
  return (
    <ConfirmDialog
      title={`Remove ${person.name}?`}
      confirm={`Remove ${first}`}
      keep={`Keep ${first}`}
      onClose={onClose}
      onConfirm={() => onRemove(revokeKeys && person.keys > 0)}
      choice={
        person.keys > 0 && (
          <div className="flex items-start gap-3">
            <input
              id={id}
              type="checkbox"
              checked={revokeKeys}
              onChange={(event) => setRevokeKeys(event.target.checked)}
              aria-describedby={`${id}-why`}
              className="mt-1 size-4 shrink-0"
            />
            <div>
              <label htmlFor={id} className="font-semibold">
                Also revoke {made} {first} made
              </label>
              <p id={`${id}-why`} className="text-[15px] text-gray-600 dark:text-gray-400">
                If you don’t, whoever has {person.keys === 1 ? "it" : "one"} can still read and send runs. If you do, agents that use{" "}
                {person.keys === 1 ? "it" : "them"} stop sending runs.
              </p>
            </div>
          </div>
        )
      }
    >
      {first} {withGitHub ? "stops seeing this workspace at once," : "is signed out at once"} and can’t come back without a new invite.
    </ConfirmDialog>
  );
}

function Role({ name, children }: { name: string; children: string }) {
  return (
    <div className="flex-[1_1_260px]">
      <h2 className="mb-1 text-[20px]">{name}</h2>
      <p className="text-[15px] text-gray-600 dark:text-gray-400">{children}</p>
    </div>
  );
}

const smallPrint = "text-sm font-normal text-gray-600 dark:text-gray-400";

interface PersonRowProps {
  person: Person;
  you: boolean;
  busy: boolean;
  /** Undefined where people have no password. */
  onReset?(): void;
  onRemove(): void;
}

function PersonRow({ person, you, busy, onReset, onRemove }: PersonRowProps) {
  const role = person.role === "owner" ? "Owner" : "Member";
  const lastHere = you ? "Now" : person.lastSeenAt === null ? "Never" : <Ago time={person.lastSeenAt} />;
  return (
    <tr>
      <th scope="row" className={`${cell} font-semibold [overflow-wrap:anywhere]`}>
        {person.name}
        {you && " (you)"}
        <div className={smallPrint}>{person.email}</div>
        <div className={`${smallPrint} md:hidden`}>
          {role}
          {!you && person.lastSeenAt !== null && <>, last here {lastHere}</>}
        </div>
      </th>
      <td className={`${cell} ${fromMd}`}>{role}</td>
      <td className={`${cell} ${fromMd} whitespace-nowrap`}>{lastHere}</td>
      <td className="py-3">
        {person.role === "member" && (
          <div className="flex justify-end gap-2 max-sm:flex-col">
            {onReset !== undefined && (
              <button type="button" onClick={onReset} aria-disabled={busy} aria-label={`Reset link for ${person.name}`} className="key whitespace-nowrap">
                Reset link
              </button>
            )}
            <button type="button" onClick={onRemove} aria-label={`Remove ${person.name}`} className="key">
              Remove
            </button>
          </div>
        )}
      </td>
    </tr>
  );
}

function InviteRow({ invite, busy, onCancel }: { invite: Invite; busy: boolean; onCancel(): void }) {
  return (
    <tr>
      <th scope="row" className={`${cell} font-semibold`}>
        Invite link
        <div className={smallPrint}>
          Made <Ago time={invite.createdAt} />, works until {formatDate(invite.expiresAt)}
        </div>
        <div className={`${smallPrint} md:hidden`}>Not used yet</div>
      </th>
      <td className={`${cell} ${fromMd}`}>Member</td>
      <td className={`${cell} ${fromMd}`}>Not used yet</td>
      <td className="py-3">
        <div className="flex justify-end">
          <button type="button" onClick={onCancel} aria-disabled={busy} aria-label="Cancel the invite" className="key whitespace-nowrap">
            Cancel it
          </button>
        </div>
      </td>
    </tr>
  );
}
