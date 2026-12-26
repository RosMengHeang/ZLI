import * as z from "zod";

import { ThreadId } from "./ids.js";
import { MachineId } from "./machines.js";
import { ThreadProjection } from "./provider.js";

/** One chat of another machine, as this computer's sidebar lists it. Its messages stay on that machine. */
export const MachineChat = z.object({
  threadId: ThreadId,
  title: z.string().min(1).max(200),
  provider: z.string().min(1),
  status: ThreadProjection.shape.status,
  project: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  /** The same for every thread the chat went on in, so what the person chose for it holds. */
  chatId: z.string().min(1).optional(),
  /** The folder it works in there, which that machine is asked about for the branch's pull request. */
  worktreeId: z.string().min(1).optional(),
  /** It works in the project's own folder, whose branch it shares with other chats. */
  checkout: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  /** When the person last wrote in it. */
  askedAt: z.string().optional(),
});
export type MachineChat = z.infer<typeof MachineChat>;

/** A machine's chats, newest first. */
export const MachineChats = z.object({ machineId: MachineId, chats: z.array(MachineChat).max(200) });
export type MachineChats = z.infer<typeof MachineChats>;
