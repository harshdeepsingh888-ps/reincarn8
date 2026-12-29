import { useId, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import type { Project } from "../api/account";
import { isWholeServer, type SignedInAccess } from "../connection/access";
import { useConnection } from "../connection/ConnectionProvider";
import { LIST_PATH } from "../lib/list-path";
import { PATHS } from "../lib/paths";
import { useForm } from "../lib/use-form";
import { Dialog } from "./Dialog";
import { FormProblem, TextField } from "./TextField";

/** The option that is not a project: ids are UUIDs. */
const NEW = "new";

interface ProjectPickerProps {
  access: SignedInAccess;
  className?: string;
  /** After another project is shown, for the menu it was chosen in. */
  onDone?(): void;
}

/**
 * Which project's runs and keys the pages show, and the way to a new one, in
 * the same workspace. The workspaces are named to someone who is in several.
 */
export function ProjectPicker({ access, className = "", onDone }: ProjectPickerProps) {
  const { openProject } = useConnection();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [making, setMaking] = useState(false);
  const id = useId();

  function choose(projectId: string) {
    const project = access.projects.find((candidate) => candidate.id === projectId);
    if (project === undefined) {
      setMaking(true);
      return;
    }
    openProject(project);
    // The run on the page is another project's. In Settings, the project's keys show in its place.
    if (!pathname.startsWith(PATHS.settings)) {
      void navigate(LIST_PATH);
    }
    onDone?.();
  }

  return (
    <div className={`items-center gap-2 ${className}`}>
      <label htmlFor={id} className="text-sm text-gray-600 dark:text-gray-400">
        Project
      </label>
      <select
        id={id}
        value={access.project.id}
        onChange={(event) => choose(event.target.value)}
        className="h-9 min-w-0 max-w-44 truncate rounded-md border border-gray-500 bg-white px-2 text-sm font-semibold dark:bg-gray-900"
      >
        {access.workspaces.length === 1
          ? access.projects.map(option)
          : access.workspaces.map(({ id: workspaceId, name }) => (
              <optgroup key={workspaceId} label={name}>
                {access.projects.filter((project) => project.workspaceId === workspaceId).map(option)}
              </optgroup>
            ))}
        <option value={NEW}>New project…</option>
      </select>
      {making && <NewProjectDialog access={access} onClose={() => setMaking(false)} onMade={onDone} />}
    </div>
  );
}

const option = ({ id, name }: Project) => (
  <option key={id} value={id}>
    {name}
  </option>
);

function NewProjectDialog({ access, onClose, onMade }: { access: SignedInAccess; onClose(): void; onMade?(): void }) {
  const { workspace } = access;
  const { accountApi, makeKey, openProject } = useConnection();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const form = useForm(["name"], async () => {
    const project = await accountApi.makeProject(workspace.id, name);
    // Without a key the page for the first run offers to make one.
    await makeKey(project.id).catch(() => undefined);
    onClose();
    openProject(project);
    void navigate(PATHS.start);
    onMade?.();
  });
  return (
    <Dialog title={isWholeServer(access) ? "New project" : `New project in ${workspace.name}`} onClose={onClose}>
      <form ref={form.ref} onSubmit={form.onSubmit} noValidate className="flex flex-col gap-4">
        <FormProblem>{form.problem}</FormProblem>
        <TextField
          label="Name"
          name="name"
          value={name}
          onChange={setName}
          autoComplete="off"
          hint="Such as quiz-agent. Each project has its own runs and API keys."
          problem={form.fieldProblems.name}
          first
        />
        <div className="flex flex-wrap gap-3">
          <button type="submit" aria-disabled={form.busy} className="key go">
            {form.busy ? "Making…" : "Make the project"}
          </button>
          <button type="button" onClick={onClose} className="key">
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}
