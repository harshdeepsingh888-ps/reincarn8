import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

import { useApiClient, useConnection } from "./ConnectionProvider";

/**
 * A link to a run opens it whichever project it is in. For a signed-in
 * person whose project does not have the run (`missing`), finds the one
 * that does and shows that instead. True while it may still turn up.
 */
export function useOtherProject(traceId: string, missing: boolean): boolean {
  const { access, accountApi, connection, openProject } = useConnection();
  const client = useApiClient();
  const signedIn = access.state === "signed-in" && connection !== null && "projectId" in connection;
  const enabled = missing && signedIn;
  const found = useQuery({
    queryKey: ["project-of-run", client.scope, traceId],
    queryFn: async () => {
      const projectId = await accountApi.projectOfTrace(traceId);
      if (!signedIn || projectId === null || projectId === access.project.id) {
        return null;
      }
      // Someone else can have made it since this page was opened.
      return [...access.projects, ...(await accountApi.projects())].find(({ id }) => id === projectId) ?? null;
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
