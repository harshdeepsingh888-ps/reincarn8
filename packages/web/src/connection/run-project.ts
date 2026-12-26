import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { useApiClient, useConnection, useSignedIn } from "./ConnectionProvider";

/**
 * A link to a run opens it whichever project it is in. For a signed-in
 * person whose project does not have the run (`missing`), finds the one
 * that does and shows that instead. True while it may still turn up.
 */
export function useOtherProject(traceId: string, missing: boolean): boolean {
  const { accountApi, openProject } = useConnection();
  const client = useApiClient();
  const person = useSignedIn();
  const enabled = missing && person !== null;
  const found = useQuery({
    queryKey: ["project-of-run", client.scope, traceId],
    queryFn: async () => {
      const projectId = await accountApi.projectOfTrace(traceId);
      if (person === null || projectId === null || projectId === person.project.id) {
        return null;
      }
      // Someone else can have made it since this page was opened.
      return [...person.projects, ...(await accountApi.projects())].find(({ id }) => id === projectId) ?? null;
    },
    enabled,
    retry: false,
  });

  const project = enabled ? found.data : undefined;
  useEffect(() => {
    if (project) {
      openProject(project);
    }
  }, [project, openProject]);

  return enabled && (found.isPending || Boolean(project));
}
