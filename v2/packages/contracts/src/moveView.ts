import * as z from "zod";

import { ProjectId, ThreadId, WorktreeId } from "./ids.js";
import { MachineId } from "./machines.js";
import { MAX_MOVE_FILES, MoveAgentChoice, MoveFolderSource, MoveSource, MoveTarget } from "./move.js";
import { ProviderDiscovery } from "./provider.js";
import { MoveId } from "./threadMove.js";

/** What the window and the desktop app's main process say to each other about moving a chat. */

export const MoveRoute = z.object({ threadId: ThreadId, from: MachineId, to: MachineId });
export type MoveRoute = z.infer<typeof MoveRoute>;

/** An existing project checkout on the destination machine that a new chat can open in directly. */
export const RemoteFolderOption = z.object({
  projectId: ProjectId,
  worktreeId: WorktreeId,
  name: z.string().min(1),
  path: z.string().min(1),
  branch: z.string().min(1),
});
export type RemoteFolderOption = z.infer<typeof RemoteFolderOption>;

/** Both machines' answers before anything is sent. */
export const MoveCheck = z.object({
  source: MoveSource,
  target: MoveTarget,
  /** The agents on the destination, looked up for this check. */
  providers: z.array(ProviderDiscovery),
  /** Why this chat cannot move there, in words for the person. Empty when it can. */
  problems: z.array(z.string().min(1)),
  /** One-time ownership notice shown inline before the first transfer to this machine. */
  notice: z.string().min(1).optional(),
});
export type MoveCheck = z.infer<typeof MoveCheck>;

/** A folder for a new chat on another machine. `provider` is the agent the new chat is set to here. */
export const FolderRoute = z.object({
  worktreeId: WorktreeId,
  from: MachineId,
  to: MachineId,
  provider: MoveAgentChoice.shape.provider.optional(),
  accountId: MoveAgentChoice.shape.accountId,
});
export type FolderRoute = z.infer<typeof FolderRoute>;

export const FolderCheck = MoveCheck.extend({
  source: MoveFolderSource,
  /** Existing folders on the destination machine that can be opened directly without sending files. */
  remoteFolders: z.array(RemoteFolderOption).optional(),
});
export type FolderCheck = z.infer<typeof FolderCheck>;

export const FolderSend = FolderRoute.extend({
  /** Chosen by the window, so it can cancel before the first answer is back. */
  moveId: MoveId,
  projectId: ProjectId.optional(),
});
export type FolderSend = z.infer<typeof FolderSend>;

export const FolderProgress = z.object({
  moveId: MoveId,
  step: z.enum(["packing", "sending", "preparing"]),
  sentBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative().optional(),
});
export type FolderProgress = z.infer<typeof FolderProgress>;

export const MoveStart = MoveRoute.extend({
  /** The project to use there. Absent makes the project from the package. */
  projectId: ProjectId.optional(),
  /** Files Git ignores that the person ticked. */
  files: z.array(z.string().min(1).max(4_000)).max(MAX_MOVE_FILES),
  agent: MoveAgentChoice,
  /** Send the agent's own record of the chat along, for the same agent to go on from. */
  memory: z.boolean(),
  /** The old copy on the destination that this chat comes home to, so its notice can show the move. */
  returnsTo: ThreadId.optional(),
});
export type MoveStart = z.infer<typeof MoveStart>;

export const MoveStep = z.enum([
  "waiting",
  "packing",
  "sending",
  "preparing",
  "handing-over",
  "done",
  "cancelled",
  "failed",
]);
export type MoveStep = z.infer<typeof MoveStep>;

export const MoveProgress = MoveRoute.extend({
  moveId: MoveId,
  toLabel: z.string().min(1),
  step: MoveStep,
  sentBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  /** Why it failed, or what it waits for while it hands over. */
  message: z.string().min(1).optional(),
  /** The agent that carries the chat on there, once it is live. */
  nextThreadId: ThreadId.optional(),
  returnsTo: ThreadId.optional(),
});
export type MoveProgress = z.infer<typeof MoveProgress>;

/** What the window opens on a machine once it has switched there. */
export const MoveArrival = z.object({
  machineId: MachineId,
  show: z.union([
    z.object({ threadId: ThreadId }),
    z.object({ settings: z.literal("machines") }),
    /** A new chat in this folder, with what the person had typed. Nothing is sent until they press Send. */
    z.object({
      draft: z.object({
        worktreeId: WorktreeId,
        text: z.string().max(200_000),
        /** The agent picked for that machine. */
        agent: MoveAgentChoice.optional(),
      }),
    }),
  ]),
});
export type MoveArrival = z.infer<typeof MoveArrival>;

/** Before the destination takes over, a move can still be called off. */
export const canCancelMove = (step: MoveStep) => ["waiting", "packing", "sending", "preparing"].includes(step);
export const moveEnded = (step: MoveStep) => step === "done" || step === "cancelled" || step === "failed";
