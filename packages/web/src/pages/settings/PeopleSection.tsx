import { useState } from "react";

import type { Invite, Person } from "../../api/account";
import { usePeople } from "../../api/queries";
import { ErrorState } from "../../components/ErrorState";
import { FormProblem } from "../../components/TextField";
import type { SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { formatDate } from "../../lib/format";
import { firstName } from "../../lib/label-name";
import { usePageTitle } from "../../lib/page-title";
import { PATHS } from "../../lib/paths";
import { useAction } from "../../lib/use-form";
import { Ago, cell, ConfirmDialog, fromMd, headCell, LinkDialog, Loading, RowGone, SectionHead, SettingsTable } from "./parts";

type Open =
  | { dialog: "invite"; token: string }
  | { dialog: "reset"; person: Person; token: string }
  | { dialog: "remove"; person: Person }
  | null;

/** Who has an account on the server, and the invites that were not used yet. For its owner. */
export function PeopleSection({ person: { user } }: { person: SignedInAccess }) {
  usePageTitle("People");
  const { accountApi } = useConnection();
  const people = usePeople();
  const action = useAction();
  const [open, setOpen] = useState<Open>(null);
  const [gone, setGone] = useState<string | null>(null);

  const act = (does: () => Promise<void>) => {
    setGone(null);
    action.run(does);
  };

  const invite = () =>
    act(async () => {
      setOpen({ dialog: "invite", token: await accountApi.invite() });
      void people.refetch();
    });

  const makeResetLink = (person: Person) =>
    act(async () => setOpen({ dialog: "reset", person, token: await accountApi.makeResetLink(person.id) }));

  const cancelInvite = ({ id }: Invite) =>
    act(async () => {
      try {
        await accountApi.cancelInvite(id);
        setGone("The invite is cancelled. Its link no longer works.");
      } finally {
        // An invite that is gone already is why it can fail.
        void people.refetch();
      }
    });

  return (
    <>
      <SectionHead
        title="People"
        action={
          <button type="button" onClick={invite} aria-disabled={action.busy} className="key go">
            Invite someone
          </button>
        }
      >
        Everyone here can see every run on this server.
      </SectionHead>
      <FormProblem>{action.problem}</FormProblem>
      {gone !== null && <RowGone>{gone}</RowGone>}
      {people.data !== undefined ? (
        <SettingsTable
          caption="People on this server, and invites that were not used yet"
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
              onReset={() => makeResetLink(person)}
              onRemove={() => {
                setGone(null);
                setOpen({ dialog: "remove", person });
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
        <Role name="An owner">adds and removes people, and makes and revokes every key.</Role>
        <Role name="A member">sees, replays and compares runs, and makes and revokes their own keys.</Role>
      </div>
      {open?.dialog === "invite" && (
        <LinkDialog title="Send this link" path={PATHS.join} token={open.token} onClose={() => setOpen(null)}>
          It lets one person make an account. It works once, for 7 days, and is shown only now.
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
        <ConfirmDialog
          title={`Remove ${open.person.name}?`}
          confirm={`Remove ${firstName(open.person.name)}`}
          keep={`Keep ${firstName(open.person.name)}`}
          onClose={() => setOpen(null)}
          onConfirm={async () => {
            try {
              await accountApi.removePerson(open.person.id);
              setOpen(null);
              setGone(`${open.person.name} is removed.`);
            } finally {
              void people.refetch();
            }
          }}
        >
          {firstName(open.person.name)} is signed out at once and can’t come back without a new invite. Keys that{" "}
          {firstName(open.person.name)} made keep working until you revoke them.
        </ConfirmDialog>
      )}
    </>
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
  onReset(): void;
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
            <button type="button" onClick={onReset} aria-disabled={busy} aria-label={`Reset link for ${person.name}`} className="key whitespace-nowrap">
              Reset link
            </button>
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
