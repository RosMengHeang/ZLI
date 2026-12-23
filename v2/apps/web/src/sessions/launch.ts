import {
  type ListedProviderKind,
  type PermissionMode,
  type ProjectProjection,
  type RpcResponse,
  type RuntimeProjection,
  type WorktreeProjection,
  worktreeFolderName,
  worktreeHasLiveThread,
} from "@zli-v2/contracts";

import { providerDisplayName } from "../agent/providers.js";
import { makeCommandId } from "../runtime/commandId.js";
import { isRemoteMachine, runtimeOnWindows } from "../runtime/machine.js";
import { readAppSettings, type WorktreePrefs } from "../settings/appSettings.js";
import type { SessionMode } from "./sessions.js";

export type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

export type Placement =
  | { kind: "new"; branch: string; baseRef: string }
  | { kind: "checkout" }
  | { kind: "existing"; worktreeId: string };

/** Where a chat that has not started can move: a project's own folder, a worktree, or a branch to check out. */
export type ChatPlace =
  | { kind: "project"; projectId: string }
  | { kind: "worktree"; worktreeId: string }
  | {
      kind: "branch";
      projectId: string;
      branch: string;
      /** The folder that has this branch checked out already, when Git says one does. */
      path?: string;
      /** Start a new branch from this one, from origin's copy, instead of opening the branch itself. */
      startNew?: true;
    };

export type LaunchOptions = {
  provider: ListedProviderKind;
  mode: SessionMode;
  model?: string;
  permissionMode: PermissionMode;
  /** Unset when the agent has no saved accounts, so it starts with the usual login. */
  accountId?: string;
  name?: string;
  /** The thread of the same chat this agent carries on, when the person moved the chat to it. */
  continues?: string;
  /** The chat this agent joins, when the person brings it into a chat. */
  joins?: string;
  /** The agent that started this one, which lists it under that agent. */
  startedBy?: string;
  /** The chat this one starts from a copy of, as a side chat does. */
  forkOf?: string;
};

export function shellForPlatform(): string {
  // The runtime replaces this with its own computer's shell, which this window cannot know. See interactiveShell.
  return runtimeOnWindows() ? "powershell.exe" : "/bin/bash";
}

export function safeBranchName(branch: string): string {
  return branch
    .trim()
    .replace(/[^a-zA-Z0-9._/-]/gu, "-")
    .replace(/^[-/]+|[-/]+$/gu, "");
}

export function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
  return normalize(left) === normalize(right);
}

/** Whether a worktree is the project's shared main checkout rather than an isolated worktree. */
export function isCheckoutWorktree(
  worktree: Pick<WorktreeProjection, "kind" | "path">,
  project?: Pick<ProjectProjection, "path">,
): boolean {
  if (worktree.kind === "checkout") return true;
  if (worktree.kind === "worktree") return false;
  return project !== undefined && samePath(worktree.path, project.path);
}

/** The project's own working copy, if it is already in the workspace. */
export function checkoutWorktree(
  projection: Pick<RuntimeProjection, "worktrees">,
  project: ProjectProjection,
): WorktreeProjection | undefined {
  return projection.worktrees.find(
    (worktree) =>
      worktree.projectId === project.projectId &&
      worktree.status !== "cancelled" &&
      isCheckoutWorktree(worktree, project),
  );
}

/**
 * The folder that holds a project's worktrees: a subfolder named after the project inside the chosen location,
 * or, with none chosen, a `<project>-worktrees` folder next to the project.
 */
export function worktreeFolder(
  project: Pick<ProjectProjection, "path">,
  prefs: Pick<WorktreePrefs, "location">,
): string {
  const projectPath = project.path.replace(/[\\/]+$/u, "");
  const location = prefs.location?.trim().replace(/[\\/]+$/u, "");
  if (!location) return `${projectPath}-worktrees`;
  const name = projectPath.split(/[\\/]/u).pop() || "project";
  return `${location}/${name}`;
}

export async function createWorktree(
  dispatch: Dispatch,
  project: ProjectProjection,
  branch: string,
  baseRef: string,
  /** Check out a branch that already exists instead of making a new one from baseRef. */
  existing = false,
  /** `fromRemote` starts from origin's copy of baseRef even when the worktree setting is off. */
  options: { fromRemote?: boolean } = {},
): Promise<{ worktreeId: string } | { error: string }> {
  const safeBranch = safeBranchName(branch);
  if (!safeBranch) return { error: "Choose a branch name before creating a worktree." };
  const worktreeId = makeCommandId();
  const prefs = readAppSettings().worktrees;
  // The worktree folder setting is a path on this computer; on a host, worktrees sit next to the project.
  const workspaceRoot = worktreeFolder(project, isRemoteMachine() ? {} : prefs);
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: {
      type: "worktree.create",
      worktreeId,
      projectId: project.projectId,
      path: `${workspaceRoot}/${worktreeFolderName(safeBranch, worktreeId)}`,
      workspaceRoot,
      branch: safeBranch,
      ...(existing ? { checkoutExistingBranch: true } : baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
      ...(!existing && (prefs.fromRemote || options.fromRemote) ? { fromRemote: true } : {}),
    },
  });
  if (response?.accepted === false) return { error: response.error.message };
  return { worktreeId };
}

/**
 * A folder of the project's that already has `branch` checked out. Git keeps a branch in one folder at a time,
 * so moving a chat to that branch goes to this folder instead of asking for a second one.
 */
export function worktreeOnBranch(
  projection: Pick<RuntimeProjection, "worktrees">,
  projectId: string,
  branch: string,
): WorktreeProjection | undefined {
  return projection.worktrees.find(
    (worktree) =>
      worktree.projectId === projectId &&
      worktree.branch === branch &&
      !["failed", "cancelling", "cancelled"].includes(worktree.status),
  );
}

export async function ensureCheckout(
  dispatch: Dispatch,
  projection: Pick<RuntimeProjection, "worktrees">,
  project: ProjectProjection,
): Promise<{ worktreeId: string; path: string } | { error: string }> {
  const existing = checkoutWorktree(projection, project);
  if (existing) return { worktreeId: existing.worktreeId, path: existing.path };
  const worktreeId = makeCommandId();
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: {
      type: "worktree.import",
      worktreeId,
      projectId: project.projectId,
      path: project.path,
      // The runtime replaces this with the checked-out branch once it reads the repository.
      branch: "HEAD",
      kind: "checkout",
    },
  });
  if (response?.accepted === false) return { error: response.error.message };
  return { worktreeId, path: project.path };
}

/** Opens a terminal tile that runs the agent's own sign-in with an account's private config folder. */
export async function startAccountSignIn(
  dispatch: Dispatch,
  projection: Pick<RuntimeProjection, "providers">,
  input: { provider: ListedProviderKind; accountId: string; sessionId: string; worktreeId: string; cwd: string },
): Promise<string | undefined> {
  const command = {
    type: "terminal.create",
    terminalId: makeCommandId(),
    worktreeId: input.worktreeId,
    cwd: input.cwd,
    shell: shellForPlatform(),
    title: `Sign in to ${providerDisplayName(input.provider, projection.providers)}`,
    cols: 120,
    rows: 32,
    sessionId: input.sessionId,
    agent: { provider: input.provider, accountId: input.accountId, login: true },
  };
  try {
    const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
    return response?.accepted === false ? response.error.message : undefined;
  } catch (cause) {
    return cause instanceof Error ? cause.message : "The sign-in could not start.";
  }
}

/** Opens a terminal tile where Claude Code, signed in to one account, runs its own /limit-reset. */
export async function startClaudeReset(
  dispatch: Dispatch,
  {
    accountId,
    ...place
  }: { accountId: string; terminalId: string; sessionId: string; worktreeId: string; cwd: string },
): Promise<string | undefined> {
  const command = {
    type: "terminal.create",
    ...place,
    shell: shellForPlatform(),
    title: "Claude free reset",
    cols: 120,
    rows: 32,
    agent: { provider: "claude-code", accountId, freeReset: true },
  };
  try {
    const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
    return response?.accepted === false ? response.error.message : undefined;
  } catch (cause) {
    return cause instanceof Error ? cause.message : "Claude Code could not start.";
  }
}

/** Starts the agent for a session in a worktree that is ready. */
export async function startSessionAgent(
  dispatch: Dispatch,
  projection: Pick<RuntimeProjection, "threads" | "providers">,
  input: LaunchOptions & { sessionId: string; worktreeId: string; cwd: string; threadId?: string },
): Promise<string | undefined> {
  const command =
    input.mode === "chat"
      ? {
          type: "thread.start",
          threadId: input.threadId ?? makeCommandId(),
          worktreeId: input.worktreeId,
          provider: input.provider,
          cwd: input.cwd,
          sessionId: input.sessionId,
          permissionMode: input.permissionMode,
          ...(input.name ? { name: input.name } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.accountId ? { accountId: input.accountId } : {}),
          ...(input.continues ? { continues: input.continues } : {}),
          ...(input.joins ? { joins: input.joins } : {}),
          ...(input.startedBy ? { startedBy: input.startedBy } : {}),
          ...(input.forkOf ? { forkOf: input.forkOf } : {}),
          // The person picked this placement, so a second agent in the same checkout is intended.
          ...(worktreeHasLiveThread(projection.threads, input.worktreeId) ? { shareWorktree: true } : {}),
        }
      : {
          type: "terminal.create",
          terminalId: makeCommandId(),
          worktreeId: input.worktreeId,
          cwd: input.cwd,
          shell: shellForPlatform(),
          title: providerDisplayName(input.provider, projection.providers),
          cols: 120,
          rows: 32,
          sessionId: input.sessionId,
          ...(input.name ? { name: input.name } : {}),
          // A sub-agent run as a terminal keeps its parent link, the way a chat one does.
          ...(input.startedBy ? { startedBy: input.startedBy } : {}),
          agent: {
            provider: input.provider,
            permissionMode: input.permissionMode,
            ...(input.model ? { model: input.model } : {}),
            ...(input.accountId ? { accountId: input.accountId } : {}),
          },
        };
  try {
    const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
    return response?.accepted === false ? response.error.message : undefined;
  } catch (cause) {
    return cause instanceof Error ? cause.message : "The agent could not start.";
  }
}
