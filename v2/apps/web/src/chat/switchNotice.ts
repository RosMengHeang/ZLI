import type { RuntimeProjection, ThreadMessageProjection, ThreadProjection } from "@zli-v2/contracts";

import { providerDisplayName } from "../agent/providers.js";
import { modelOptions } from "../ui/ModelMark.js";

const PREFIX = "switch:";

export function modelName(thread: ThreadProjection, providers: RuntimeProjection["providers"]): string | undefined {
  if (!thread.model) return undefined;
  const models = providers?.find((entry) => entry.provider === thread.provider);
  const listed = models?.status === "found" ? models.models : undefined;
  return modelOptions(listed, thread.model, thread.provider).find((option) => option.value === thread.model)?.label;
}

/**
 * The line in a chat where it moved from one agent or model to the next: "Switched from Droid to Claude
 * Code · Opus". It reads as part of the conversation, built from the two threads, and is never sent.
 */
export function switchNotice(
  from: ThreadProjection,
  to: ThreadProjection,
  providers: RuntimeProjection["providers"],
  /** Where each thread works, so a chat that moved to another branch says so instead of naming a model. */
  worktrees?: RuntimeProjection["worktrees"],
): ThreadMessageProjection {
  if (from.worktreeId !== to.worktreeId) {
    const branchOf = (worktreeId: string) => worktrees?.find((entry) => entry.worktreeId === worktreeId)?.branch;
    const before = branchOf(from.worktreeId);
    const after = branchOf(to.worktreeId);
    const text = after
      ? before
        ? `Moved from ${before} to ${after}`
        : `Moved to ${after}`
      : "Moved to another folder";
    return { messageId: `${PREFIX}${to.threadId}`, threadId: to.threadId, role: "system", text };
  }
  // A chat that kept its name names the agents instead, or both sides would read the same.
  const kept = from.name === to.name;
  const fromName = (kept ? undefined : from.name) ?? providerDisplayName(from.provider, providers);
  const toName = (kept ? undefined : to.name) ?? providerDisplayName(to.provider, providers);
  const model = modelName(to, providers) ?? to.model;
  const text =
    from.provider === to.provider
      ? `Switched to ${model ?? `${toName}'s default model`}`
      : `Switched from ${fromName} to ${toName}${model ? ` · ${model}` : ""}`;
  return { messageId: `${PREFIX}${to.threadId}`, threadId: to.threadId, role: "system", text };
}

/** One end of an agent switch: the agent whose mark it wears, the model it runs, and its login when that changed. */
export type SwitchSide = { provider: string; label: string; account?: string };
export type SwitchSides = { from: SwitchSide; to: SwitchSide };

/**
 * Both ends of a switch, for the divider that draws them as marks. Undefined for a move to another branch,
 * which names the branches instead.
 */
export function switchSides(
  from: ThreadProjection,
  to: ThreadProjection,
  providers: RuntimeProjection["providers"],
  accountLabels?: ReadonlyMap<string, string>,
): SwitchSides | undefined {
  if (from.worktreeId !== to.worktreeId) return undefined;
  // A switch can keep the agent and model and change only the login, so each end names its login when it changed.
  const accountMoved = from.accountId !== to.accountId;
  const side = (thread: ThreadProjection): SwitchSide => {
    const entry = providers?.find((candidate) => candidate.provider === thread.provider);
    const runs = entry?.status === "found" ? entry.models?.find((option) => option.isDefault)?.label : undefined;
    const label =
      modelName(thread, providers) ?? thread.model ?? runs ?? providerDisplayName(thread.provider, providers);
    const account = accountMoved
      ? ((thread.accountId ? accountLabels?.get(thread.accountId) : undefined) ?? "Usual login")
      : undefined;
    return { provider: thread.provider, label, ...(account ? { account } : {}) };
  };
  return { from: side(from), to: side(to) };
}

export function isSwitchNotice(message: ThreadMessageProjection): boolean {
  return message.role === "system" && message.messageId.startsWith(PREFIX);
}
