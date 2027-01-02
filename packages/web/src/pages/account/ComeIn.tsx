import { useEffect, useRef } from "react";
import { useNavigate, useSearchParams } from "react-router";

import { pickProject, type SignedInAccess } from "../../connection/access";
import { useConnection } from "../../connection/ConnectionProvider";
import { takeDestination } from "../../lib/destination";
import { LIST_PATH } from "../../lib/list-path";
import { PATHS } from "../../lib/paths";
import { Opening } from "./AccessGate";

/**
 * Someone back from GitHub or Google, signed in: leads on to the workspace they joined
 * (?joined=), to their first run with a key for it when everything is new,
 * or to where they were going.
 */
export function ComeIn({ person }: { person: SignedInAccess }) {
  const { accountApi, connection, disconnect, makeKey, openProject } = useConnection();
  const navigate = useNavigate();
  const joined = useSearchParams()[0].get("joined");
  const began = useRef(false);

  useEffect(() => {
    if (began.current) {
      return;
    }
    began.current = true;

    async function whereTo(): Promise<string> {
      const destination = takeDestination();
      const theirs = pickProject(person.projects.filter(({ workspaceId }) => workspaceId === joined), null);
      if (theirs !== undefined) {
        openProject(theirs);
        return LIST_PATH;
      }
      const { project, projects } = person;
      if (projects.every(({ lastRunAt }) => lastRunAt === null) && (await accountApi.keys(project.id)).length === 0) {
        await makeKey(project.id);
        return PATHS.start;
      }
      return destination;
    }

    if (connection !== null && "apiKey" in connection) {
      // From here on the person, not a key this browser had.
      disconnect();
    }
    // Without its key the page for the first run offers to make one, and the empty list leads there.
    void whereTo()
      .catch(() => LIST_PATH)
      .then((to) => navigate(to, { replace: true }));
  }, [accountApi, connection, disconnect, joined, makeKey, navigate, openProject, person]);

  return <Opening />;
}
