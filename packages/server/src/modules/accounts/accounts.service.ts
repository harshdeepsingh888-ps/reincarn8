import { ConflictError, NotFoundError, UnauthorizedError } from "../../shared/errors";
import type { ProjectId } from "../tracing/types";
import {
  uniqueViolation,
  type AccountsRepository,
  type LinkKind,
  type NewSession,
  type Project,
  type Role,
  type User,
  type Workspace,
} from "./accounts.repo";
import { fieldError } from "./accounts.validation";
import { hashPassword, verifyAgainstNoAccount, verifyPassword } from "./password";
import { createToken, hashToken, isWellFormedToken } from "./tokens";

/** A session ends this long after its sign-in. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A setup link; every start of a server with no account prints a new one. */
export const SETUP_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_LINK_TTL_MS = 60 * 60 * 1000;

export interface SignedIn {
  user: User;
  /** For the cookie. Only its hash is stored. */
  sessionToken: string;
}

export interface AccountsService {
  /** Whether the server has no owner, so that the first visit makes their account. */
  setupNeeded(): Promise<boolean>;
  createOwner(form: { code: string; name: string; email: string; password: string }): Promise<SignedIn>;
  signIn(form: { email: string; password: string }): Promise<SignedIn>;
  signOut(sessionToken: string): Promise<void>;
  signOutEverywhere(user: User): Promise<void>;
  /** The account a session's token belongs to, or null: ended, or never one. */
  findUser(sessionToken: string): Promise<User | null>;
  /** How many other browsers are signed in to the account, and when one was last used. */
  otherSessions(user: User, sessionToken: string): Promise<{ count: number; lastUsedAt: Date | null }>;
  /** Without `email` it stays as it is. */
  updateAccount(user: User, form: { name: string; email?: string }): Promise<User>;
  changePassword(user: User, sessionToken: string, form: { currentPassword: string; newPassword: string }): Promise<void>;
  /** Whether a reset link still works. */
  resetLinkWorks(token: string): Promise<boolean>;
  resetPassword(form: { token: string; password: string }): Promise<SignedIn>;
  /** Everything the person may see: their workspaces, and the projects in them. */
  workspacesOf(user: User): Promise<{ workspaces: Workspace[]; projects: Project[] }>;
  /** What the person is in a workspace, or null when they are not in it. */
  roleIn(user: User, workspaceId: string): Promise<Role | null>;
  /** The caller checks that whoever asked is in the workspace. */
  addProject(workspaceId: string, name: string): Promise<Project>;
  /** The project a trace is in, so a link to a run opens whichever of the person's projects the viewer shows. */
  findProjectOfTrace(user: User, traceId: string): Promise<ProjectId | null>;
  /** Whether the person may read a project's runs. */
  canReadProject(user: User, projectId: ProjectId): Promise<boolean>;
}

/** The most projects one workspace can have. */
export const MAX_PROJECTS = 200;

export const EMAIL_TAKEN = "Another account has this email.";
export const LINK_ENDED = "This link has been used, or it is too old. Ask for a new one.";

export function newSession(): { token: string; session: NewSession } {
  const { token, tokenHash } = createToken();
  return { token, session: { tokenHash, ttlMs: SESSION_TTL_MS } };
}

/** A password that is the account's own email is the first one anyone would try. */
export function refuseEmailAsPassword(field: string, password: string, email: string): void {
  if (password.trim().toLowerCase() === email) {
    throw fieldError(field, "Use something other than your email.");
  }
}

/** Whether a link works, before the slow part: a wrong one costs no password hash. */
export async function linkWorks(repository: Pick<AccountsRepository, "linkWorks">, kind: LinkKind, token: string): Promise<boolean> {
  return isWellFormedToken(token) && (await repository.linkWorks(kind, hashToken(token)));
}

export function createAccountsService(repository: AccountsRepository): AccountsService {
  /** Once there is an owner there always is: nobody can remove them. */
  let hasOwner = false;

  const setupNeeded = async () => {
    hasOwner ||= await repository.hasOwner();
    return !hasOwner;
  };

  return {
    setupNeeded,

    async createOwner({ code, name, email, password }) {
      const alreadyOwned = () => new ConflictError("ALREADY_SET_UP", "This server has its owner's account already. Sign in, or ask the owner.");
      if (!(await setupNeeded())) {
        throw alreadyOwned();
      }
      const wrongCode = () => fieldError("code", "That isn't the setup code. Copy it again from the server's log.");
      if (!(await linkWorks(repository, "setup", code))) {
        throw wrongCode();
      }
      refuseEmailAsPassword("password", password, email);
      const { token, session } = newSession();
      const passwordHash = await hashPassword(password);
      let user: User | null;
      try {
        user = await repository.createOwner(hashToken(code), { name, email, passwordHash }, session);
      } catch (error) {
        if (uniqueViolation(error) === undefined) {
          throw error;
        }
        user = null;
      }
      if (user === null) {
        // Another first visit finished during this one, or its code ran out.
        throw (await setupNeeded()) ? wrongCode() : alreadyOwned();
      }
      hasOwner = true;
      return { user, sessionToken: token };
    },

    async signIn({ email, password }) {
      const wrong = () => new UnauthorizedError("That email and password don't match an account here.");
      const account = await repository.findCredentials(email);
      const right =
        account === null ? await verifyAgainstNoAccount(password) : await verifyPassword(password, account.passwordHash);
      if (account === null || !right) {
        throw wrong();
      }
      const { token, session } = newSession();
      const user = await repository.addSession(account.id, account.passwordHash, session);
      if (user === null) {
        throw wrong();
      }
      return { user, sessionToken: token };
    },

    async signOut(sessionToken) {
      if (isWellFormedToken(sessionToken)) {
        await repository.deleteSession(hashToken(sessionToken));
      }
    },

    async signOutEverywhere(user) {
      await repository.deleteSessions(user.id);
    },

    async findUser(sessionToken) {
      return isWellFormedToken(sessionToken) ? repository.findUserBySession(hashToken(sessionToken)) : null;
    },

    otherSessions: (user, sessionToken) => repository.otherSessions(user.id, hashToken(sessionToken)),

    async updateAccount(user, form) {
      let updated: User | null;
      try {
        updated = await repository.updateUser(user.id, form);
      } catch (error) {
        throw uniqueViolation(error) === undefined ? error : fieldError("email", EMAIL_TAKEN);
      }
      if (updated === null) {
        throw new UnauthorizedError("This account has been removed.");
      }
      return updated;
    },

    async changePassword(user, sessionToken, { currentPassword, newPassword }) {
      refuseEmailAsPassword("newPassword", newPassword, user.email);
      const oldHash = await repository.findPasswordHash(user.id);
      const wrong = () => fieldError("currentPassword", "That isn't your current password.");
      if (oldHash === null || !(await verifyPassword(currentPassword, oldHash))) {
        throw wrong();
      }
      const changed = await repository.changePassword(user.id, oldHash, await hashPassword(newPassword), hashToken(sessionToken));
      if (!changed) {
        throw wrong();
      }
    },

    resetLinkWorks: (token) => linkWorks(repository, "reset", token),

    async resetPassword({ token: linkToken, password }) {
      if (!(await linkWorks(repository, "reset", linkToken))) {
        throw new NotFoundError(LINK_ENDED);
      }
      const { token, session } = newSession();
      const user = await repository.resetPassword(hashToken(linkToken), await hashPassword(password), session);
      if (user === null) {
        throw new NotFoundError(LINK_ENDED);
      }
      return { user, sessionToken: token };
    },

    async workspacesOf(user) {
      const [workspaces, projects] = await Promise.all([repository.listWorkspaces(user.id), repository.listProjects(user.id)]);
      return { workspaces, projects };
    },

    roleIn: (user, workspaceId) => repository.findRole(user.id, workspaceId),

    async addProject(workspaceId, name) {
      if ((await repository.countProjects(workspaceId)) >= MAX_PROJECTS) {
        throw new ConflictError("TOO_MANY_PROJECTS", `This workspace has ${MAX_PROJECTS} projects, the most one can have.`);
      }
      const project = await repository.addProject(workspaceId, name);
      if (project === null) {
        throw fieldError("name", "There is a project with this name already.");
      }
      return project;
    },

    findProjectOfTrace: (user, traceId) => repository.findProjectOfTrace(user.id, traceId),
    canReadProject: (user, projectId) => repository.canReadProject(user.id, projectId),
  };
}

/**
 * The code that makes the owner's account, for the server to print when it
 * starts; null when there is one. Only someone who can read the
 * server's log has it, so nobody else can claim a server that others can
 * open.
 */
export async function createSetupCode(repository: AccountsRepository): Promise<string | null> {
  const { token, tokenHash } = createToken();
  return (await repository.addSetupLink(tokenHash, SETUP_LINK_TTL_MS)) ? token : null;
}

/** The token of a link that sets a new password for the account with `email`, or null when none has it. */
export async function createResetToken(repository: AccountsRepository, email: string): Promise<{ token: string; user: User } | null> {
  const { token, tokenHash } = createToken();
  const user = await repository.addResetLink(email, tokenHash, RESET_LINK_TTL_MS);
  return user === null ? null : { token, user };
}
