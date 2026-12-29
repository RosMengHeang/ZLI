import * as z from "zod";

import { AccountId, ProjectId, ThreadId, WorktreeId } from "./ids.js";
import { AgentLogin, PermissionMode, ProviderKind, ReasoningEffort } from "./provider.js";
import { MoveId, ThreadMove } from "./threadMove.js";

/** Moving a chat, with its files, from the runtime on one machine to the runtime on another. */

export const MOVE_CHUNK_BYTES = 1024 * 1024;
export const MAX_MOVE_PACKAGE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_MOVE_FILES = 50;

/** Whether a path is a file that usually holds secrets for one computer, and not a template for one. */
export const isEnvFile = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /^\.env(?:rc|\..+)?$/iu.test(name) && !/\.(?:example|sample|template|dist|defaults)$/iu.test(name);
};

const ObjectId = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const RelativePath = z.string().min(1).max(4_000);
const ByteCount = z.number().int().nonnegative().max(MAX_MOVE_PACKAGE_BYTES);

/** What tells one project from another on different machines. The remote never holds a login. */
export const MoveProjectIdentity = z.object({
  name: z.string().min(1).max(200),
  remote: z.string().min(1).max(2_000).optional(),
  rootCommit: ObjectId,
});
export type MoveProjectIdentity = z.infer<typeof MoveProjectIdentity>;

/** Which agent runs a chat, and how. */
export const MoveAgentChoice = z.object({
  provider: ProviderKind,
  model: z.string().min(1).max(200).optional(),
  reasoningEffort: ReasoningEffort.optional(),
  permissionMode: PermissionMode,
  /** A login saved on the machine the agent runs on. Absent means that machine's default one. */
  accountId: AccountId.optional(),
});
export type MoveAgentChoice = z.infer<typeof MoveAgentChoice>;

/** A project folder about to be sent, as its own machine sees it. */
export const MoveFolderSource = z.object({
  project: MoveProjectIdentity,
  platform: z.string().min(1).max(40),
  branch: z.string().min(1).max(255),
  /** Who the agent is signed in as here. Read by this ZLI only; the other machine never gets it. */
  account: AgentLogin.optional(),
  changedFiles: z.number().int().nonnegative(),
  /** Files Git ignores near the top of the folder, offered one by one and never chosen for the person. */
  ignored: z.array(z.object({ path: RelativePath, bytes: z.number().int().nonnegative() })).max(MAX_MOVE_FILES),
  /** Untracked paths that stay: .env files, too big, a Git repository of their own, or not readable by Git there. */
  leftOut: z.array(RelativePath).max(2_000),
  /** .env files that go, because Git tracks them. Absent when there are none, or from an older ZLI. */
  envFiles: z.array(RelativePath).max(20).optional(),
  /** Commits of this branch, newest first and thinning out, so the other machine can say which it has. */
  commits: z.array(ObjectId).max(400),
  /** Changed or tracked paths that some systems cannot store, by what is wrong with them. */
  windowsUnsafe: z.array(RelativePath).max(20),
  caseClashes: z.array(RelativePath).max(20),
  /** Why it cannot go now, in words for the person. Empty when it can. */
  blockers: z.array(z.string().min(1).max(500)).max(10),
});
export type MoveFolderSource = z.infer<typeof MoveFolderSource>;

/** A chat about to move, as its own machine sees it. */
export const MoveSource = MoveFolderSource.extend({
  /** The agent that runs the chat now. */
  agent: MoveAgentChoice,
  messages: z.number().int().nonnegative(),
  /** Pictures and files attached to messages. */
  attachments: z.number().int().nonnegative(),
  /** Messages the agent has not read yet. */
  queued: z.number().int().nonnegative(),
  /** The agent's own record of this chat is on disk, so the same agent can go on from it elsewhere. */
  memory: z.boolean(),
});
export type MoveSource = z.infer<typeof MoveSource>;

/** One login an agent can run under on the destination. */
export const MoveAccount = z.object({
  accountId: AccountId,
  label: z.string().min(1).max(200),
  email: AgentLogin.shape.email,
  /** The one that machine uses when nobody picks. */
  default: z.boolean(),
});
export type MoveAccount = z.infer<typeof MoveAccount>;

export const MoveTarget = z.object({
  platform: z.string().min(1).max(40),
  freeBytes: z.number().nonnegative().optional(),
  /** Projects here with the same first commit and remote. */
  projects: z.array(z.object({ projectId: ProjectId, name: z.string().min(1), path: z.string().min(1) })).max(50),
  /** Which of the asked-about commits are here, by project. */
  have: z.record(z.string(), z.array(ObjectId)),
  /** The asked-about agent's logins here. Absent from a ZLI that does not list them yet. */
  accounts: z.array(MoveAccount).max(200).optional(),
  /** This ZLI can take a folder for a new chat. Absent from an older one. */
  folders: z.literal(true).optional(),
});
export type MoveTarget = z.infer<typeof MoveTarget>;

export const MovePackageInfo = z.object({ bytes: ByteCount, sha256: Sha256 });
export type MovePackageInfo = z.infer<typeof MovePackageInfo>;

/**
 * Where a move stands on one runtime. The source goes waiting while its agent works, then locked, departed. The destination goes receiving, prepared,
 * live. `none` means this runtime knows nothing of the move, or undid it.
 */
export const MoveStage = z.enum(["none", "waiting", "locked", "departed", "receiving", "prepared", "live"]);
export type MoveStage = z.infer<typeof MoveStage>;

export const MoveStatus = z.object({
  stage: MoveStage,
  /** Bytes of the package stored so far, on the destination. */
  received: ByteCount.optional(),
  threadId: ThreadId.optional(),
  worktreeId: WorktreeId.optional(),
  branch: z.string().min(1).optional(),
});
export type MoveStatus = z.infer<typeof MoveStatus>;

/** What an agent reads before its first message after a move. It may remember the other machine, where paths differ. */
export const movedNote = (branch: string) =>
  `ZLI moved this chat here from another machine. The project is now in your current working folder, on branch ${branch}. Paths and running programs you remember are from the other machine, so look again before you rely on them.`;

/** Handled directly by the runtime server; the package and its contents never reach the event log. */
export const MoveCommand = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("machine.move.describe"),
    threadId: ThreadId,
    /** The move that asks, so its own hold on the chat does not count as a reason against it. */
    moveId: MoveId.optional(),
  }),
  z.object({
    type: z.literal("machine.move.probe"),
    project: MoveProjectIdentity,
    commits: z.array(ObjectId).max(400),
    /** Whose logins to list. */
    provider: ProviderKind.optional(),
  }),
  /** A folder for a new chat. Its machine keeps it as it is, and nothing is locked. */
  z.object({
    type: z.literal("machine.move.describe-folder"),
    worktreeId: WorktreeId,
    /** The agent and login the new chat would start with here. */
    provider: ProviderKind.optional(),
    accountId: AccountId.optional(),
  }),
  z.object({
    type: z.literal("machine.move.pack-folder"),
    moveId: MoveId,
    worktreeId: WorktreeId,
    have: z.array(ObjectId).max(400),
  }),
  /** Makes a prepared folder a worktree of its project. There is no chat to start. */
  z.object({ type: z.literal("machine.move.open-folder"), moveId: MoveId }),
  z.object({
    type: z.literal("machine.move.lock"),
    moveId: MoveId,
    threadId: ThreadId,
    machineId: ThreadMove.shape.machineId,
    machineLabel: ThreadMove.shape.machineLabel,
  }),
  z.object({
    type: z.literal("machine.move.pack"),
    moveId: MoveId,
    have: z.array(ObjectId).max(400),
    files: z.array(RelativePath).max(MAX_MOVE_FILES),
    /** Send the agent's own record of the chat, which holds everything it read. */
    memory: z.boolean(),
  }),
  /**
   * Starts writing a commit the destination already has into the chat's new folder, while the source still packs. It
   * answers at once, and a move goes on the same way without it.
   */
  z.object({
    type: z.literal("machine.move.ready"),
    moveId: MoveId,
    projectId: ProjectId,
    commit: ObjectId,
    /** Names the folder. */
    branch: z.string().min(1).max(255),
  }),
  z.object({ type: z.literal("machine.move.read"), moveId: MoveId, offset: ByteCount }),
  z.object({
    type: z.literal("machine.move.write"),
    moveId: MoveId,
    offset: ByteCount,
    /** One chunk as base64. */
    data: z.string().max(Math.ceil(MOVE_CHUNK_BYTES / 3) * 4),
    package: MovePackageInfo,
  }),
  /** Checks the package and makes its worktree. The chat is not visible and takes no messages yet. */
  z.object({ type: z.literal("machine.move.prepare"), moveId: MoveId, projectId: ProjectId.optional() }),
  z.object({ type: z.literal("machine.move.depart"), moveId: MoveId }),
  z.object({ type: z.literal("machine.move.activate"), moveId: MoveId, agent: MoveAgentChoice }),
  /** Undoes a move that has not been handed over: unlocks the source, or deletes what the destination prepared. */
  z.object({
    type: z.literal("machine.move.undo"),
    moveId: MoveId,
    /** The destination has confirmed it dropped the chat, so a chat that already left may go on at its source. */
    destinationDropped: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("machine.move.status"), moveId: MoveId }),
]);
export type MoveCommand = z.infer<typeof MoveCommand>;
export const MOVE_COMMAND_TYPES = MoveCommand.options.map((option) => option.shape.type.value);
