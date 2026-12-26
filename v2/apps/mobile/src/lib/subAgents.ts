import { liveStepLabel, runningStep } from "@zli-v2/client-runtime";
import type { RuntimeProjection, ThreadActivityProjection, ThreadProjection } from "@zli-v2/contracts";

import { previewText } from "./markdown.js";
import type { TranscriptItem } from "./transcript.js";
import { agentTitle, limitState, providerName, type Tone } from "./views.js";

/** An agent that a chat's own agent started: its own chat, a terminal, or a task inside the agent's CLI. */
export type SubAgent = {
  id: string;
  kind: "chat" | "terminal" | "task";
  name: string;
  /** The CLI that runs it, when its name does not already say so. */
  agent: string;
  provider: string;
  status: { label: string; tone: Tone };
  active: boolean;
  /** What it is doing, or what came of it. */
  detail: string | undefined;
  /** 0 for one the chat started, 1 for one that one started, and so on. */
  depth: number;
  parentId: string;
  originPromptId?: string | undefined;
  turnId?: string | undefined;
  startedAt: number | undefined;
  /** What a task was asked, and what it answered. A chat has its own screen for both. */
  prompt?: string | undefined;
  report?: string | undefined;
};

const RANK: Record<Tone, number> = { amber: 0, blue: 1, red: 2, neutral: 3, green: 4 };

function time(iso: string | undefined): number | undefined {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

function firstLine(text: string | undefined): string | undefined {
  return text
    ?.split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
}

/** A line of Markdown as it reads in a one-line row. */
function plain(line: string | undefined): string | undefined {
  if (!line) return undefined;
  return previewText(line) || undefined;
}

/** The thread and the ones it carries on from, when the chat moved between agents. */
function chain(projection: RuntimeProjection, threadId: string): Set<string> {
  const ids = new Set([threadId]);
  let current = projection.threads.find((thread) => thread.threadId === threadId)?.continues;
  while (current && !ids.has(current)) {
    ids.add(current);
    const previous: ThreadProjection | undefined = projection.threads.find((thread) => thread.threadId === current);
    current = previous?.continues;
  }
  return ids;
}

/** Whether another agent started this thread and works on its own, not beside the person (a guest) or as a side chat. */
export function isHelper(thread: ThreadProjection): boolean {
  return thread.startedBy !== undefined && thread.joins === undefined && thread.forkOf === undefined;
}

function chatStatus(thread: ThreadProjection, asks: boolean): SubAgent["status"] {
  if (asks || thread.status === "waiting") return { label: "Needs you", tone: "amber" };
  if (limitState(thread)) return { label: "Limit reached", tone: "amber" };
  switch (thread.status) {
    case "starting":
      return { label: "Starting", tone: "neutral" };
    case "working":
      return { label: "Working", tone: "blue" };
    case "failed":
      return { label: "Failed", tone: "red" };
    case "stopped":
      return { label: "Stopped", tone: "neutral" };
    default:
      return { label: "Done", tone: "green" };
  }
}

function lastReply(projection: RuntimeProjection, threadId: string): string | undefined {
  const message = projection.messages?.findLast(
    (entry) => entry.threadId === threadId && entry.role === "assistant" && entry.text.trim() !== "",
  );
  return plain(firstLine(message?.text));
}

function taskOf(step: ThreadActivityProjection, owner: ThreadProjection, agent: string, depth: number): SubAgent {
  const cut = step.status === "running" && (owner.status === "stopped" || owner.status === "failed");
  const active = step.status === "running" && !cut;
  const stopped = cut || step.detail === "Stopped";
  return {
    id: step.activityId,
    kind: "task",
    name: step.subAgent ?? step.title,
    agent,
    provider: owner.provider,
    status: active
      ? { label: "Working", tone: "blue" }
      : stopped
        ? { label: "Stopped", tone: "neutral" }
        : step.status === "failed"
          ? { label: "Failed", tone: "red" }
          : { label: "Done", tone: "green" },
    active,
    detail: stopped ? undefined : plain(firstLine(step.detail)),
    depth,
    parentId: step.threadId,
    originPromptId: step.originPromptId,
    turnId: step.turnId,
    startedAt: time(step.startedAt),
    prompt: step.input?.find((field) => field.key === "prompt")?.value,
    report: active || stopped ? undefined : step.detail,
  };
}

/** Every agent working for this chat, however deep. The ones that need the person come first, then the working ones. */
export function subAgentsOf(projection: RuntimeProjection, threadId: string): SubAgent[] {
  const own = chain(projection, threadId);
  const found = new Map<string, SubAgent>();
  const depthOf = new Map([...own].map((id) => [id, 0]));
  // An agent the person moved to another model shows once, as the one that carries on.
  const replaced = new Set(projection.threads.flatMap((thread) => (thread.continues ? [thread.continues] : [])));
  const asking = new Set((projection.requests ?? []).map((request) => request.threadId as string));
  let level = new Set(own);
  while (level.size > 0) {
    const next = new Set<string>();
    for (const thread of projection.threads) {
      if (!isHelper(thread) || !level.has(thread.startedBy ?? "") || depthOf.has(thread.threadId)) continue;
      const depth = depthOf.get(thread.startedBy ?? "") ?? 0;
      depthOf.set(thread.threadId, depth + 1);
      next.add(thread.threadId);
      if (replaced.has(thread.threadId)) continue;
      const status = chatStatus(thread, asking.has(thread.threadId));
      const active = status.tone === "blue" || status.tone === "amber" || thread.status === "starting";
      const steps = projection.activities?.filter((step) => step.threadId === thread.threadId) ?? [];
      const agent = providerName(thread.provider, projection.providers);
      const name = agentTitle(thread, projection.providers);
      found.set(thread.threadId, {
        id: thread.threadId,
        kind: "chat",
        name,
        agent: name === agent ? "" : agent,
        provider: thread.provider,
        status,
        active,
        detail:
          thread.status === "failed"
            ? firstLine(thread.errorMessage)
            : thread.status === "working"
              ? liveStepLabel(runningStep(steps))
              : lastReply(projection, thread.threadId),
        depth,
        parentId: thread.startedBy ?? threadId,
        originPromptId: thread.originPromptId,
        startedAt: time(thread.createdAt),
      });
    }
    level = next;
  }
  for (const terminal of projection.terminals) {
    const depth = depthOf.get(terminal.startedBy ?? "");
    if (!terminal.agent || depth === undefined || !terminal.startedBy) continue;
    const active = terminal.status === "running" || terminal.status === "starting";
    const agent = providerName(terminal.agent.provider, projection.providers);
    found.set(terminal.terminalId, {
      id: terminal.terminalId,
      kind: "terminal",
      name: terminal.name ?? agent,
      agent: terminal.name ? agent : "",
      provider: terminal.agent.provider,
      status: active
        ? { label: "Working", tone: "blue" }
        : terminal.status === "failed"
          ? { label: "Failed", tone: "red" }
          : { label: "Done", tone: "green" },
      active,
      detail: "In a terminal",
      depth,
      parentId: terminal.startedBy,
      originPromptId: terminal.originPromptId,
      startedAt: time(terminal.createdAt),
    });
  }
  for (const step of projection.activities ?? []) {
    const depth = depthOf.get(step.threadId);
    if (!step.subAgent || depth === undefined) continue;
    const owner = projection.threads.find((thread) => thread.threadId === step.threadId);
    // A task that was picked up again runs as a chat, which is already in the list.
    const resumed = projection.threads.some((thread) => thread.nativeTaskId === step.activityId);
    if (owner && !resumed) {
      found.set(step.activityId, taskOf(step, owner, providerName(owner.provider, projection.providers), depth));
    }
  }
  return nested([...found.values()]);
}

/** Each agent followed by the ones it started, so the list reads as a tree. */
function nested(agents: SubAgent[]): SubAgent[] {
  const ids = new Set(agents.map((agent) => agent.id));
  const below = new Map<string, SubAgent[]>();
  for (const agent of agents) {
    const parent = ids.has(agent.parentId) ? agent.parentId : "";
    below.set(parent, [...(below.get(parent) ?? []), agent]);
  }
  const list: SubAgent[] = [];
  const add = (parent: string) => {
    const children = (below.get(parent) ?? []).sort(
      (left, right) =>
        RANK[left.status.tone] - RANK[right.status.tone] || (left.startedAt ?? 0) - (right.startedAt ?? 0),
    );
    for (const child of children) {
      list.push(child);
      add(child.id);
    }
  };
  add("");
  return list;
}

/** "3 sub-agents, 1 needs you, 2 working". */
export function subAgentsLabel(agents: readonly SubAgent[]): string {
  const waiting = agents.filter((agent) => agent.status.tone === "amber").length;
  const working = agents.filter((agent) => agent.active).length - waiting;
  return [
    `${agents.length} ${agents.length === 1 ? "sub-agent" : "sub-agents"}`,
    ...(waiting > 0 ? [`${waiting} ${waiting === 1 ? "needs" : "need"} you`] : []),
    ...(working > 0 ? [`${working} working`] : []),
  ].join(", ");
}

/**
 * The conversation with each prompt's sub-agents after it, before the person's next message. One whose prompt is no
 * longer in the chat goes under the newest prompt sent before it started.
 */
export function withSubAgents(items: readonly TranscriptItem[], agents: readonly SubAgent[]): TranscriptItem[] {
  if (agents.length === 0) return [...items];
  const prompts: { id: string; at: number }[] = [];
  const promptOfTurn = new Map<string, string>();
  for (const item of items) {
    if (item.kind === "message" && item.message.role === "user") {
      prompts.push({ id: item.key, at: time(item.message.createdAt) ?? Number.NaN });
    }
    const turn = item.kind === "message" ? item.message.turnId : item.kind === "work" ? item.work.turnId : undefined;
    const prompt = prompts.at(-1);
    if (turn && prompt && !promptOfTurn.has(turn)) promptOfTurn.set(turn, prompt.id);
  }
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const known = new Set(prompts.map((prompt) => prompt.id));
  const groups = new Map<string, SubAgent[]>();
  for (const agent of agents) {
    let root = agent;
    while (root.parentId !== root.id && byId.has(root.parentId)) root = byId.get(root.parentId) as SubAgent;
    const named = root.originPromptId ?? promptOfTurn.get(root.turnId ?? "");
    const startedAt = root.startedAt ?? Number.POSITIVE_INFINITY;
    const prompt =
      named && known.has(named)
        ? named
        : (prompts.findLast((entry) => !(entry.at > startedAt))?.id ?? prompts[0]?.id ?? "");
    groups.set(prompt, [...(groups.get(prompt) ?? []), agent]);
  }
  const result: TranscriptItem[] = [];
  let current = "";
  const close = () => {
    const group = groups.get(current);
    if (group) result.push({ kind: "agents", key: `agents:${current}`, agents: group });
  };
  for (const item of items) {
    if (item.kind === "message" && item.message.role === "user") {
      close();
      current = item.key;
    }
    result.push(item);
  }
  close();
  return result;
}
