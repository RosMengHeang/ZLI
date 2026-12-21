import type { TimelineItem } from "../sessions/sessions.js";
import { isAgentHandoffMessage } from "./agentHandoff.js";
import type { SubAgentItem } from "./SubAgents.js";

/** Place a prompt's group before the next human message, outside any collapsed work log. */
export function groupSubAgents(timeline: readonly TimelineItem[], items: readonly SubAgentItem[]) {
  const groups = new Map<number, SubAgentItem[]>();
  if (!items.length) return groups;
  const prompts: { id: string; at: number; index: number }[] = [];
  const byTurn = new Map<string, string>();
  for (const [index, entry] of timeline.entries()) {
    if (entry.kind === "message" && entry.message.role === "user" && !isAgentHandoffMessage(entry.message)) {
      prompts.push({ id: entry.message.messageId, at: Date.parse(entry.message.createdAt ?? ""), index });
    }
    const prompt = prompts.at(-1);
    const turn = entry.kind === "work" ? entry.turnId : entry.message.turnId;
    const owner = entry.kind === "work" ? entry.activities[0]?.threadId : entry.message.threadId;
    if (turn && owner && prompt && !byTurn.has(`${owner}:${turn}`)) byTurn.set(`${owner}:${turn}`, prompt.id);
  }
  const before = new Map(prompts.map((prompt, i) => [prompt.id, prompts[i + 1]?.index ?? timeline.length]));
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    let root = item;
    const seen = new Set<string>();
    while (root.parentId && !seen.has(root.id)) {
      seen.add(root.id);
      const parent = byId.get(root.parentId);
      if (!parent) break;
      root = parent;
    }
    const promptId = root.originPromptId ?? (root.turnId ? byTurn.get(`${root.parentId}:${root.turnId}`) : undefined);
    const prompt =
      promptId ?? prompts.findLast((entry) => entry.at <= root.startedAt || !Number.isFinite(entry.at))?.id;
    // Old or compacted prompts remain available in Computer, not under an unrelated prompt.
    const index = prompt ? before.get(prompt) : prompts.length ? undefined : timeline.length;
    if (index === undefined) continue;
    const group = groups.get(index) ?? [];
    group.push(item);
    groups.set(index, group);
  }
  return groups;
}
