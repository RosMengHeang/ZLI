import { createHash } from "node:crypto";

import {
  MAX_REASONING_TEXT,
  type SubAgentTranscriptResult,
  ThreadActivityProjection,
  ThreadId,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";
import { codexItemTool, codexReasoningItem } from "@zli-v2/provider-codex";

import { newestEntries } from "./ClaudeSubAgentTranscript.js";
import { toolActivity } from "./toolActivity.js";

const MAX_NAME = 80;

/** Codex gives its sub-agents no title: newer versions name the task in a path, others only have the prompt. */
export function codexSubAgentName(agent: { path?: string | undefined; prompt?: string | undefined }): string {
  const task = agent.path?.split("/").filter(Boolean).at(-1)?.replace(/[_-]+/gu, " ").trim();
  if (task && task !== "root") return `${task[0]?.toUpperCase()}${task.slice(1)}`.slice(0, MAX_NAME);
  const line = agent.prompt
    ?.split(/\r?\n/u)
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return "Sub-agent";
  if (line.length <= MAX_NAME) return line;
  const cut = line.slice(0, MAX_NAME - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), MAX_NAME / 2)).trimEnd()}…`;
}

/** A sub-agent is a Codex thread of its own, so its turns are read as a chat's are. */
export function codexSubAgentTranscript(
  turns: readonly unknown[],
  options: { threadId: string; agentId: string; cwd?: string | undefined; known?: string | undefined },
): SubAgentTranscriptResult {
  if (turns.length === 0) return { state: "none" };
  const revision = createHash("sha256").update(JSON.stringify(turns)).digest("hex");
  if (revision === options.known) return { state: "unchanged" };
  const threadId = ThreadId.parse(options.threadId);
  const messages: ThreadMessageProjection[] = [];
  const activities: ThreadActivityProjection[] = [];
  const order: (ThreadMessageProjection | number)[] = [];
  let part = 0;
  let turnId = "sub-0";
  let offset = 0;

  const say = (role: "user" | "assistant" | "system", text: string, at: string | undefined) => {
    if (!text.trim()) return;
    if (role === "user") {
      part += 1;
      turnId = `sub-${part}`;
      offset = 0;
    }
    const message: ThreadMessageProjection = {
      messageId: `sub-message-${messages.length + 1}`,
      threadId,
      ...(role === "assistant" ? { turnId } : {}),
      role,
      text,
      ...(at ? { createdAt: at } : {}),
    };
    messages.push(message);
    order.push(message);
    if (role === "assistant") offset += text.length;
  };
  const step = (activity: Record<string, unknown>, item: Record<string, unknown>) => {
    const startedAt = isoTime(item.startedAtMs);
    const completedAt = isoTime(item.completedAtMs);
    const parsed = ThreadActivityProjection.safeParse({
      threadId,
      turnId,
      textOffset: offset,
      ...activity,
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
    });
    if (parsed.success) order.push(activities.push(parsed.data) - 1);
  };

  for (const raw of turns) {
    const turn = record(raw);
    if (!turn) continue;
    const startedAt = isoTime(typeof turn.startedAt === "number" ? turn.startedAt * 1000 : undefined);
    if (!Array.isArray(turn.items)) continue;
    // A message to a sub-agent starts a turn here too, and in newer versions Codex does not show that message.
    part += 1;
    turnId = `sub-${part}`;
    offset = 0;
    for (const entry of turn.items) {
      const item = record(entry);
      if (!item) continue;
      const at = isoTime(item.startedAtMs) ?? startedAt;
      if (item.type === "userMessage") say("user", userText(item.content), at);
      else if (item.type === "agentMessage" && typeof item.text === "string") say("assistant", item.text, at);
      else {
        const params = { threadId: options.agentId, turnId, item };
        const thought = codexReasoningItem(params);
        if (thought) {
          if (thought.text.trim())
            step(
              {
                activityId: `sub-thought-${activities.length}`,
                kind: "reasoning",
                title: "Thinking",
                status: "completed",
                text: thought.text.slice(0, MAX_REASONING_TEXT),
                ...(thought.text.length > MAX_REASONING_TEXT ? { truncated: true } : {}),
              },
              item,
            );
          continue;
        }
        const tool = codexItemTool(params, item.status !== "inProgress")?.tool;
        if (tool) step(toolActivity(tool, options.cwd), item);
      }
    }
    const failure = record(turn.error)?.message;
    if (typeof failure === "string") say("system", failure, isoTime(Number(turn.completedAt) * 1000));
  }
  return {
    state: "read",
    revision,
    agentId: options.agentId,
    ...newestEntries(messages, activities, order),
    ...(messages.some((message) => message.role === "user") ? {} : { messagesHidden: true }),
  };
}

function userText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((entry) => {
      const text = record(entry)?.text;
      return typeof text === "string" ? [text] : [];
    })
    .join("\n");
}

function isoTime(ms: unknown): string | undefined {
  return typeof ms === "number" && ms > 0 && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
