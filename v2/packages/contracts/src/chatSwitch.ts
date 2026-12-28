import * as z from "zod";

import { ProjectId } from "./ids.js";
import { AttachmentMimeType, ListedProviderKind, PermissionMode, ReasoningEffort } from "./provider.js";

const MAX_FILES = 8;

export const HeldFile = z.object({
  name: z.string().min(1).max(255),
  mimeType: AttachmentMimeType,
  dataBase64: z.string().min(1).max(14_000_000),
});
export type HeldFile = z.infer<typeof HeldFile>;

/** A message sent while its chat waited to move to another agent. */
export const HeldMessage = z.object({
  text: z.string().min(1).max(200_000),
  files: z.array(HeldFile).max(MAX_FILES).optional(),
});
export type HeldMessage = z.infer<typeof HeldMessage>;

/** A move of a chat to another agent that the person asked for while its agent was working. */
export const ChatSwitch = z.object({
  /** The thread the chat was on when the person picked. */
  threadId: z.string().min(1).max(200),
  provider: ListedProviderKind,
  model: z.string().min(1).max(200).optional(),
  accountId: z.string().min(1).max(200).optional(),
  /** What the person picked, in words, such as "Codex · GPT-5 · High". */
  label: z.string().min(1).max(300),
  reasoningEffort: ReasoningEffort.optional(),
  /** Unset keeps the chat's own mode. */
  permissionMode: PermissionMode.optional(),
  /** Messages sent while the switch waited. They go to the new agent. */
  held: z.array(HeldMessage).optional(),
  /** Stop the reply instead of waiting for it. */
  now: z.boolean().optional(),
  /** The thread the new agent was asked to start, so a reload finishes the switch instead of repeating it. */
  startedThreadId: z.string().min(1).max(200).optional(),
  /** Why the switch did not work. It stays, with the messages it holds, until the person tries again or drops it. */
  failed: z.string().min(1).max(2_000).optional(),
});
export type ChatSwitch = z.infer<typeof ChatSwitch>;

/** A waiting switch as a phone sees it: the held messages shortened and without the bytes of their files. */
export const ChatSwitchSummary = ChatSwitch.omit({ held: true }).extend({
  held: z.array(z.object({ text: z.string().max(600), files: z.number().int().min(0).max(MAX_FILES) })),
  running: z.boolean(),
});
export type ChatSwitchSummary = z.infer<typeof ChatSwitchSummary>;

/** What a phone may ask of the desktop, which keeps every waiting switch and carries it out. */
export const ChatSwitchAction = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("set"),
    change: ChatSwitch.pick({
      threadId: true,
      provider: true,
      model: true,
      accountId: true,
      label: true,
      reasoningEffort: true,
      permissionMode: true,
    }),
  }),
  z.object({ action: z.literal("hold"), threadId: ChatSwitch.shape.threadId, message: HeldMessage }),
  z.object({ action: z.literal("now"), threadId: ChatSwitch.shape.threadId }),
  z.object({ action: z.literal("retry"), threadId: ChatSwitch.shape.threadId }),
  /** Drops the switch. The answer carries the messages it held. */
  z.object({ action: z.literal("cancel"), threadId: ChatSwitch.shape.threadId }),
  /** Asks what an agent that took the chat over reads ahead of its first message. `threadId` is its own thread. */
  z.object({ action: z.literal("context"), threadId: ChatSwitch.shape.threadId }),
  /**
   * Asks for the prompts saved on the computer. They are kept in the window, like the switches, so the window answers.
   * Only sent to a desktop whose gateway.ready says `prompts`.
   */
  z.object({ action: z.literal("prompts"), projectId: ProjectId.optional() }),
]);
export type ChatSwitchAction = z.infer<typeof ChatSwitchAction>;

/** A saved prompt as a phone's "/" list shows it. */
export const PhonePrompt = z.object({
  key: z.string().min(1).max(400),
  name: z.string().min(1).max(200),
  prompt: z.string().min(1).max(200_000),
  source: z.enum(["shared", "personal", "plugin"]),
});
export type PhonePrompt = z.infer<typeof PhonePrompt>;
export const MAX_PHONE_PROMPTS = 400;

export const ChatSwitchAnswer = z.object({
  /** Why it was refused. */
  error: z.string().min(1).max(2_000).optional(),
  held: z.array(HeldMessage).optional(),
  /** The conversation and the work so far, when that was asked for. */
  context: z.string().max(400_000).optional(),
  prompts: z.array(PhonePrompt).max(MAX_PHONE_PROMPTS).optional(),
});
export type ChatSwitchAnswer = z.infer<typeof ChatSwitchAnswer>;
