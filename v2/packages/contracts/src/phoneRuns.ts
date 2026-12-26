import * as z from "zod";

import { ProjectId } from "./ids.js";
import { ListedProviderKind } from "./provider.js";

export const MIN_RUNS = 2;
export const MAX_RUNS = 4;
export const DEFAULT_RUNS = 3;

const Id = z.string().min(1).max(200);

/** One best-of run as a phone lists and compares it. */
export const PhoneRun = z.object({
  /** Counted from 1, as the person sees it. */
  number: z.number().int().min(1).max(MAX_RUNS),
  sessionId: Id,
  /** Unset until the agent has started, and once its chat is gone. */
  threadId: Id.optional(),
  state: z.enum(["running", "done", "failed"]),
  /** Unset once the run's chat is gone. */
  provider: Id.optional(),
  /** The agent's name, such as Claude Code. */
  agent: z.string().max(200),
  model: Id.optional(),
  /** The model's name, or Auto when the agent picks. */
  modelLabel: z.string().max(200),
  worktreeId: Id.optional(),
  branch: z.string().max(255).optional(),
  /** Keeping another run deletes this run's worktree and branch. */
  deletesBranch: z.boolean(),
  files: z.number().int().min(0),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  checks: z.object({ passed: z.number().int().min(0), failed: z.number().int().min(0) }).optional(),
  costUsd: z.number().min(0).optional(),
  tokens: z.number().min(0).optional(),
  /** How this run was asked to go about it, when it was. */
  approach: z.string().max(200).optional(),
  /** Only once the run stopped, so a working run does not change the list every second. */
  durationMs: z.number().min(0).optional(),
});
export type PhoneRun = z.infer<typeof PhoneRun>;

export const PhoneRunGroup = z.object({
  groupId: Id,
  /** The chat the runs came from. The desktop lists the runs under it. */
  sourceSessionId: Id,
  sourceThreadId: Id.optional(),
  /** What the runs are named after: the source chat's branch. */
  label: z.string().max(255),
  /** The start of the message every run got. */
  prompt: z.string().max(600),
  createdAt: z.string(),
  runs: z.array(PhoneRun).min(MIN_RUNS).max(MAX_RUNS),
  /** What the desktop's blind reviewer said, and the run it picked, if any. */
  verdict: z.object({ text: z.string().max(4_000), sessionId: Id.optional() }).optional(),
});
export type PhoneRunGroup = z.infer<typeof PhoneRunGroup>;

/** What a phone may ask about best-of runs. The desktop window starts and keeps them. */
export const PhoneRunAction = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("start"),
    threadId: Id,
    prompt: z.string().trim().min(1, "Write a message for the runs first.").max(200_000, "That message is too long."),
    runs: z
      .array(z.object({ provider: ListedProviderKind, model: Id.optional() }))
      .min(MIN_RUNS, `Start ${MIN_RUNS} to ${MAX_RUNS} runs.`)
      .max(MAX_RUNS, `Start ${MIN_RUNS} to ${MAX_RUNS} runs.`),
  }),
  /** Keeps the run of this thread and deletes the group's other runs. */
  z.object({ action: z.literal("keep"), groupId: Id, threadId: Id }),
]);
export type PhoneRunAction = z.infer<typeof PhoneRunAction>;

export const PhoneRunAnswer = z.object({
  /** Why it was refused, or what did not work. */
  error: z.string().min(1).max(2_000).optional(),
});
export type PhoneRunAnswer = z.infer<typeof PhoneRunAnswer>;

/** The project for chats that belong to no project of the person's. */
export const ScratchAnswer = z.union([
  z.object({ projectId: ProjectId }),
  z.object({ error: z.string().min(1).max(2_000) }),
]);
export type ScratchAnswer = z.infer<typeof ScratchAnswer>;
