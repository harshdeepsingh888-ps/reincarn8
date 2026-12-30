import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { AccountError, createAccountApi, type AccountApi, type ListedKey, type Project, type User } from "../api/account";
import { createApiClient, type ApiClient, type Connection, type FetchLike, type KeyConnection } from "../api/client";
import { createQueryClient } from "../api/query-client";
import { askAccess, pickProject, showing, signedInAs, type Access, type SignedInAccess } from "./access";
import {
  browserStorage,
  forgetApiKey,
  loadConnection,
  loadProjectId,
  loadServerUrl,
  saveConnection,
  saveProjectId,
  type KeyValueStorage,
} from "./storage";

export const REVOKED_KEY_NOTICE =
  "The server no longer accepts your API key: it may have been revoked. " +
  "Connect again with a valid key.";
export const SIGNED_OUT_NOTICE = "You were signed out. Sign in again to go on.";
export const DELETED_NOTICE = "Your account is deleted.";

/** Why the user was sent away from the runs: to Connect about their key, or to Sign in about their session. */
export interface Notice {
  about: "key" | "session";
  text: string;
}

/** An API key just made, which the server never shows again. In memory only: a reload forgets it. */
export interface NewKey {
  projectId: string;
  key: string;
}

interface ConnectionContextValue {
  /** How the pages read runs: with an API key, or as the person signed in. */
  connection: Connection | null;
  client: ApiClient | null;
  /** The last server URL, to prefill the Connect form. */
  lastServerUrl: string | null;
  notice: Notice | null;
  fetchImpl: FetchLike | undefined;
  connect(connection: KeyConnection): void;
  disconnect(notice?: string): void;

  /** Who is signed in to this page's server. Read it with useAccess, which asks. */
  access: Access;
  wantAccess(): void;
  /** Asks the server again. */
  retryAccess(): void;
  accountApi: AccountApi;
  /** After a form signed the browser in with a password. `makeKey`: with an API key for a server that has no runs yet. */
  enter(user: User, options?: { makeKey?: boolean }): Promise<void>;
  /** `everywhere`: every browser that is signed in to the account, not only this one. */
  signOut(options?: { everywhere?: boolean }): Promise<void>;
  deleteAccount(): Promise<void>;
  /** After the person changed their name or email. */
  updateUser(user: User): void;
  /** Shows a project's runs. `among`: what the person may see by now, for one that `access` does not list yet. */
  openProject(project: Project, among?: Pick<SignedInAccess, "workspaces" | "projects">): void;
  /**
   * Asks the server which workspaces the person is in now, and shows one of
   * them: the one given, or where they were. Answers the project it shows.
   */
  openWorkspace(workspaceId?: string): Promise<Project>;
  newKey: NewKey | null;
  /** Makes an API key for a project, and keeps it in newKey. */
  makeKey(projectId: string, name?: string): Promise<void>;
  /** Revokes a key, and forgets it if it is newKey. */
  revokeKey(key: ListedKey): Promise<void>;
}

const ConnectionContext = createContext<ConnectionContextValue | null>(null);

export function useConnection(): ConnectionContextValue {
  const value = useContext(ConnectionContext);
  if (value === null) {
    throw new Error("useConnection must be used inside <AppProviders>");
  }
  return value;
}

/** What the pages inside it read with, instead of the current connection: the client of a shared link. */
export const ReadWith = createContext<ApiClient | null>(null);

/** The API client of the current connection. Only for screens behind RequireConnection, or inside ReadWith. */
export function useApiClient(): ApiClient {
  const connected = useConnection().client;
  const client = useContext(ReadWith) ?? connected;
  if (client === null) {
    throw new Error("useApiClient needs a connection");
  }
  return client;
}

/** Who is signed in to this page's server; asks it, the first time a page wants to know. */
export function useAccess(): Access {
  const { access, wantAccess } = useConnection();
  useEffect(wantAccess, [wantAccess]);
  return access;
}

/** The person signed in, while the pages show what they may see; null while an API key saved in this browser comes first. */
export function useSignedIn(): SignedInAccess | null {
  const { access, connection } = useConnection();
  return access.state === "signed-in" && connection !== null && "projectId" in connection ? access : null;
}

/** What the first run's key is called in the list of keys. */
const FIRST_RUN_KEY_NAME = "first run";

interface AppProvidersProps {
  children: ReactNode;
  /** Defaults to localStorage. Tests pass an in-memory one. */
  storage?: KeyValueStorage | null;
  /** Defaults to window.fetch. Tests pass a fake. */
  fetchImpl?: FetchLike;
  queryClient?: QueryClient;
  /** Delay before retrying a failed request. Tests pass 0. */
  retryDelayMs?: number;
}

/**
 * Holds how the pages read runs, and the query cache. An API key saved in
 * this browser comes first; without one it is the person signed in to this
 * page's server. Any request answered with 401 ends either: the key is
 * forgotten or the session over, the cache cleared, and RequireConnection
 * sends the user to Connect or to Sign in with a notice.
 */
export function AppProviders({
  children,
  storage = browserStorage(),
  fetchImpl,
  queryClient: givenQueryClient,
  retryDelayMs,
}: AppProvidersProps) {
  const [keyConnection, setKeyConnection] = useState(() => loadConnection(storage));
  const [lastServerUrl, setLastServerUrl] = useState(() => loadServerUrl(storage));
  const [notice, setNotice] = useState<Notice | null>(null);
  const [access, setAccess] = useState<Access>({ state: "checking" });
  const [accessWanted, setAccessWanted] = useState(false);
  const [newKey, setNewKey] = useState<NewKey | null>(null);

  const onUnauthorized = useRef<() => void>(() => {});
  const [queryClient] = useState(
    () => givenQueryClient ?? createQueryClient(() => onUnauthorized.current(), retryDelayMs),
  );

  const disconnect = useCallback(
    (message?: string) => {
      forgetApiKey(storage);
      setKeyConnection(null);
      setNotice(message === undefined ? null : { about: "key", text: message });
      queryClient.cancelQueries();
      queryClient.clear();
    },
    [storage, queryClient],
  );

  const connect = useCallback(
    (next: KeyConnection) => {
      saveConnection(storage, next);
      queryClient.clear();
      setKeyConnection(next);
      setLastServerUrl(next.baseUrl);
      setNotice(null);
    },
    [storage, queryClient],
  );

  const onSignedOut = useRef<() => void>(() => {});
  const accountApi = useMemo(
    () => createAccountApi(window.location.origin, fetchImpl, () => onSignedOut.current()),
    [fetchImpl],
  );
  const wantAccess = useCallback(() => setAccessWanted(true), []);
  const retryAccess = useCallback(() => setAccess({ state: "checking" }), []);

  useEffect(() => {
    if (!accessWanted || access.state !== "checking") {
      return;
    }
    let current = true;
    void askAccess(accountApi, storage).then((answer) => {
      if (current) {
        setAccess(answer);
      }
    });
    return () => {
      current = false;
    };
  }, [accessWanted, access.state, accountApi, storage]);

  /** The person is out: nothing of theirs stays on the page. */
  const leave = useCallback(
    (message?: string) => {
      // A server that was not asked yet, or did not answer, is asked as before.
      setAccess((now) => ("github" in now ? { state: "signed-out", setupNeeded: false, github: now.github } : now));
      setNotice(message === undefined ? null : { about: "session", text: message });
      setNewKey(null);
      queryClient.cancelQueries();
      queryClient.clear();
    },
    [queryClient],
  );

  const makeKey = useCallback(
    async (projectId: string, name = FIRST_RUN_KEY_NAME) => {
      setNewKey({ projectId, key: await accountApi.makeKey(projectId, name) });
    },
    [accountApi],
  );

  const enter = useCallback(
    async (user: User, options: { makeKey?: boolean } = {}) => {
      let next: Access;
      try {
        next = await signedInAs({ user, github: null }, accountApi, storage);
        if (options.makeKey === true && next.projects.every(({ lastRunAt }) => lastRunAt === null)) {
          // Without it the page for the first run offers to make one.
          await makeKey(next.project.id).catch(() => undefined);
        }
      } catch {
        // Signed in, but the rest did not come: ask again from the start.
        next = { state: "checking" };
      }
      // From here on the person, not a key this browser had.
      forgetApiKey(storage);
      setKeyConnection(null);
      queryClient.clear();
      setNotice(null);
      setAccessWanted(true);
      setAccess(next);
    },
    [accountApi, makeKey, queryClient, storage],
  );

  const signOut = useCallback(
    async ({ everywhere = false }: { everywhere?: boolean } = {}) => {
      await (everywhere ? accountApi.signOutEverywhere() : accountApi.signOut());
      leave();
    },
    [accountApi, leave],
  );

  const deleteAccount = useCallback(async () => {
    await accountApi.deleteAccount();
    leave(DELETED_NOTICE);
  }, [accountApi, leave]);

  const updateUser = useCallback((user: User) => setAccess((now) => (now.state === "signed-in" ? { ...now, user } : now)), []);

  const revokeKey = useCallback(
    async (key: ListedKey) => {
      await accountApi.revokeKey(key.id);
      setNewKey((now) => (now?.key.startsWith(key.prefix) === true ? null : now));
    },
    [accountApi],
  );

  const openProject = useCallback(
    (project: Project, among?: Pick<SignedInAccess, "workspaces" | "projects">) => {
      saveProjectId(storage, project.id);
      setAccess((now) => {
        if (now.state !== "signed-in") {
          return now;
        }
        const { workspaces, projects } = among ?? now;
        const others = projects.filter(({ id }) => id !== project.id);
        const sorted = [...others, project].sort((a, b) => a.name.localeCompare(b.name));
        return showing(now, { workspaces, projects: sorted }, project) ?? now;
      });
    },
    [storage],
  );

  const openWorkspace = useCallback(
    async (workspaceId?: string) => {
      const theirs = await accountApi.workspaces();
      const inIt = theirs.projects.filter((project) => workspaceId === undefined || project.workspaceId === workspaceId);
      const project = pickProject(inIt, loadProjectId(storage));
      if (project === undefined) {
        throw new AccountError("You are not in this workspace. Load the page again to see those you are in.", null);
      }
      openProject(project, theirs);
      return project;
    },
    [accountApi, openProject, storage],
  );

  useLayoutEffect(() => {
    onUnauthorized.current = () => (keyConnection === null ? leave(SIGNED_OUT_NOTICE) : disconnect(REVOKED_KEY_NOTICE));
    onSignedOut.current = () => leave(SIGNED_OUT_NOTICE);
  }, [disconnect, keyConnection, leave]);

  const projectId = access.state === "signed-in" ? access.project.id : null;
  const connection = useMemo<Connection | null>(
    () => keyConnection ?? (projectId === null ? null : { baseUrl: window.location.origin, projectId }),
    [keyConnection, projectId],
  );
  const client = useMemo(
    () => (connection === null ? null : createApiClient(connection, fetchImpl)),
    [connection, fetchImpl],
  );

  const value = useMemo<ConnectionContextValue>(
    () => ({
      connection,
      client,
      lastServerUrl,
      notice,
      fetchImpl,
      connect,
      disconnect,
      access,
      wantAccess,
      retryAccess,
      accountApi,
      enter,
      signOut,
      deleteAccount,
      updateUser,
      openProject,
      openWorkspace,
      newKey,
      makeKey,
      revokeKey,
    }),
    [
      connection,
      client,
      lastServerUrl,
      notice,
      fetchImpl,
      connect,
      disconnect,
      access,
      wantAccess,
      retryAccess,
      accountApi,
      enter,
      signOut,
      deleteAccount,
      updateUser,
      openProject,
      openWorkspace,
      newKey,
      makeKey,
      revokeKey,
    ],
  );

  return (
    <ConnectionContext value={value}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </ConnectionContext>
  );
}
