import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import {
  MAX_REASONING_TEXT,
  type SubAgentTranscriptResult,
  ThreadActivityProjection,
  ThreadId,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";

import { type ToolCallUpdate, toolActivity } from "./toolActivity.js";

/**
 * Claude Code writes each sub-agent's conversation to
 * `<home>/projects/<project>/<session>/subagents/agent-<id>.jsonl`, with a `.meta.json` beside it that names the
 * Agent call that started it. The session's own stream leaves most of that conversation out, so ZLI reads it here.
 */

export type SubAgentTranscriptRequest = {
  threadId: string;
  /** The sub-agent's step in the chat: the thread's id, a colon, and the Agent call's id. */
  activityId: string;
  /** The revision the client already has. */
  known?: string | undefined;
};

export type SubAgentTranscriptSource = {
  /** Claude's config folder for the account the chat runs under. */
  home: string;
  sessionId: string;
  /** The chat's folder, so files inside it show as relative paths. */
  cwd?: string | undefined;
};

/** The end of a longer transcript is read alone. Real ones are around 1 MB. */
const MAX_FILE_BYTES = 24 * 1024 * 1024;
/** Messages and steps sent, newest kept. */
const MAX_ENTRIES = 600;
/** Characters of one message, so a pasted log cannot fill the answer. */
const MAX_MESSAGE_TEXT = 200_000;
const MAX_CACHED_PATHS = 500;

/** Ids come from the client and the event log and end up in a path, so only plain ones are looked up. */
const PLAIN_ID = /^[\w-]{1,200}$/u;
const COORDINATOR_MESSAGE =
  /^The coordinator sent a message while you were working:\n([\s\S]*?)\n\nAddress this before completing your current task\.\s*$/u;
/** Claude Code records a stop as a message from the user. Nobody wrote it, so it must not pass for one that arrived. */
const INTERRUPTED = /^\[Request interrupted by user(?: for tool use)?\]$/u;

type FoundTranscript = { path: string; agentId: string };

export class ClaudeSubAgentTranscripts {
  readonly #found = new Map<string, FoundTranscript>();

  async read(request: SubAgentTranscriptRequest, source: SubAgentTranscriptSource): Promise<SubAgentTranscriptResult> {
    const prefix = `${request.threadId}:`;
    const toolUseId = request.activityId.startsWith(prefix) ? request.activityId.slice(prefix.length) : "";
    if (!PLAIN_ID.test(toolUseId) || !PLAIN_ID.test(source.sessionId)) return { state: "none" };
    const found = await this.#find(source, toolUseId);
    if (!found) return { state: "none" };
    let file: { text: string; revision: string; cut: boolean } | "unchanged";
    try {
      file = await readTail(found.path, request.known);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.#found.delete(cacheKey(source, toolUseId));
      return { state: "none" };
    }
    if (file === "unchanged") return { state: "unchanged" };
    const { messages, activities, cut } = parseSubAgentTranscript(file.text, {
      threadId: request.threadId,
      cwd: source.cwd,
    });
    return {
      state: "read",
      revision: file.revision,
      agentId: found.agentId,
      cut: file.cut || cut,
      messages,
      activities,
    };
  }

  /** The id of the Agent call that started a sub-agent, for one from before the session was picked up again. */
  async callOf(agentId: string, source: SubAgentTranscriptSource): Promise<string | undefined> {
    if (!PLAIN_ID.test(agentId) || !PLAIN_ID.test(source.sessionId)) return undefined;
    const found = await this.#folder(source);
    if (!found) return undefined;
    const meta = await readJson(join(found.folder, `agent-${agentId}.meta.json`));
    return typeof meta?.toolUseId === "string" ? meta.toolUseId : undefined;
  }

  async #folder(source: SubAgentTranscriptSource): Promise<{ folder: string; entries: string[] } | undefined> {
    const projects = join(source.home, "projects");
    const folderOf = (project: string) => join(projects, project, source.sessionId, "subagents");
    // Claude names a project after its folder with every other character as a dash. A home can hold hundreds of
    // projects, so that one goes first and the rest are searched only when the session is not there.
    const folder = source.cwd ? folderOf(source.cwd.replace(/[^a-zA-Z0-9]/gu, "-")) : undefined;
    const entries = folder ? await names(folder) : [];
    if (folder && entries.length > 0) return { folder, entries };
    const others = await Promise.all(
      (await names(projects)).map(async (name) => {
        const candidate = folderOf(name);
        return { folder: candidate, entries: await names(candidate) };
      }),
    );
    return others.find((candidate) => candidate.entries.length > 0);
  }

  async #find(source: SubAgentTranscriptSource, toolUseId: string): Promise<FoundTranscript | undefined> {
    const key = cacheKey(source, toolUseId);
    const known = this.#found.get(key);
    if (known) return known;
    const session = await this.#folder(source);
    if (!session) return undefined;
    const { folder, entries } = session;
    for (const name of entries) {
      const agentId = /^agent-([\w-]+)\.meta\.json$/u.exec(name)?.[1];
      if (!agentId) continue;
      const meta = await readJson(join(folder, name));
      if (meta?.toolUseId !== toolUseId) continue;
      const found = { path: join(folder, `agent-${agentId}.jsonl`), agentId };
      if (this.#found.size >= MAX_CACHED_PATHS) this.#found.delete(this.#found.keys().next().value as string);
      this.#found.set(key, found);
      return found;
    }
    return undefined;
  }
}

const cacheKey = (source: SubAgentTranscriptSource, toolUseId: string) =>
  JSON.stringify([source.home, source.sessionId, toolUseId]);

async function names(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch {
    return [];
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return record(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return undefined;
  }
}

async function readTail(path: string, known: string | undefined) {
  const { size, mtimeMs } = await stat(path);
  const revision = `${size}-${Math.floor(mtimeMs)}`;
  if (revision === known) return "unchanged" as const;
  if (size <= MAX_FILE_BYTES) return { text: await readFile(path, "utf8"), revision, cut: false };
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(MAX_FILE_BYTES);
    const { bytesRead } = await file.read(buffer, 0, MAX_FILE_BYTES, size - MAX_FILE_BYTES);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    return { text: text.slice(text.indexOf("\n") + 1), revision, cut: true };
  } finally {
    await file.close();
  }
}

/**
 * Turns a sub-agent's records into messages and steps placed the way a chat's own are: each message to the
 * sub-agent starts a turn, and a step's `textOffset` says how much of that turn's reply came before it.
 */
export function parseSubAgentTranscript(
  text: string,
  options: { threadId: string; cwd?: string | undefined },
): { messages: ThreadMessageProjection[]; activities: ThreadActivityProjection[]; cut: boolean } {
  const threadId = ThreadId.parse(options.threadId);
  const messages: ThreadMessageProjection[] = [];
  const calls = new Map<string, { index: number; update: ToolCallUpdate }>();
  const activities: ThreadActivityProjection[] = [];
  /** Everything in the order it came: messages, and steps by index, since a step is replaced once it finishes. */
  const order: (ThreadMessageProjection | number)[] = [];
  let turn = 0;
  let turnId = "sub-0";
  let offset = 0;

  const say = (role: "user" | "assistant" | "system", said: string, at: string | undefined) => {
    const body = said.slice(0, MAX_MESSAGE_TEXT);
    if (!body.trim()) return;
    if (role === "user") {
      turn += 1;
      turnId = `sub-${turn}`;
      offset = 0;
    }
    const message: ThreadMessageProjection = {
      messageId: `sub-message-${messages.length + 1}`,
      threadId,
      ...(role === "assistant" ? { turnId } : {}),
      role,
      text: body,
      ...(at ? { createdAt: at } : {}),
    };
    messages.push(message);
    order.push(message);
    if (role === "assistant") offset += body.length;
  };
  const step = (activity: Record<string, unknown>): number | undefined => {
    const parsed = ThreadActivityProjection.safeParse({ threadId, turnId, textOffset: offset, ...activity });
    if (!parsed.success) return undefined;
    const index = activities.push(parsed.data) - 1;
    order.push(index);
    return index;
  };

  for (const line of text.split("\n")) {
    if (!line) continue;
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(line));
    } catch {
      // The newest line can still be half written.
      continue;
    }
    if (!entry) continue;
    const at = isoTime(entry.timestamp);
    if (entry.type === "attachment") {
      const attachment = record(entry.attachment);
      if (attachment?.type !== "queued_command" || !fromPerson(attachment.origin ?? entry.origin)) continue;
      const prompt = blockText(attachment.prompt);
      if (prompt) say("user", unwrapped(prompt), at);
      continue;
    }
    const content = record(entry.message)?.content;
    if (entry.type === "user") {
      if (Array.isArray(content) && content.some((block) => record(block)?.type === "tool_result")) {
        for (const raw of content) finishCall(record(raw), at);
        continue;
      }
      const prompt = blockText(content);
      if (prompt && !INTERRUPTED.test(prompt) && (entry.isMeta !== true || fromPerson(entry.origin)))
        say("user", unwrapped(prompt), at);
      continue;
    }
    if (entry.type !== "assistant" || !Array.isArray(content)) continue;
    for (const raw of content) {
      const block = record(raw);
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") {
        say(entry.isApiErrorMessage === true ? "system" : "assistant", block.text, at);
      } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        step({
          activityId: `sub-thought-${activities.length}`,
          kind: "reasoning",
          title: "Thinking",
          status: "completed",
          text: block.thinking.slice(0, MAX_REASONING_TEXT),
          ...(block.thinking.length > MAX_REASONING_TEXT ? { truncated: true } : {}),
        });
      } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        const input = record(block.input);
        const update: ToolCallUpdate = {
          callId: block.id,
          name: block.name,
          ...(input ? { input } : {}),
          status: "running",
        };
        const index = step({ ...shown(update, options.cwd), ...(at ? { startedAt: at } : {}) });
        if (index !== undefined) calls.set(block.id, { index, update });
      }
    }
  }

  function finishCall(block: Record<string, unknown> | undefined, at: string | undefined) {
    if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") return;
    const call = calls.get(block.tool_use_id);
    const before = call ? activities[call.index] : undefined;
    if (!call || !before) return;
    const output = blockText(block.content);
    const parsed = ThreadActivityProjection.safeParse({
      ...before,
      ...shown(
        { ...call.update, status: block.is_error === true ? "failed" : "completed", ...(output ? { output } : {}) },
        options.cwd,
      ),
      ...(at ? { completedAt: at } : {}),
    });
    if (parsed.success) activities[call.index] = parsed.data;
  }

  return newestEntries(messages, activities, order);
}

/** A sub-agent's own sub-agents are steps here: ZLI has no page for them under this chat. */
function shown(update: ToolCallUpdate, cwd: string | undefined) {
  const { subAgent: _nested, ...activity } = toolActivity(update, cwd);
  return activity;
}

/**
 * Keeps the newest entries once there are more than fit, and everything the sub-agent was told: the page works out
 * from those which of the person's messages arrived.
 */
export function newestEntries(
  messages: ThreadMessageProjection[],
  activities: ThreadActivityProjection[],
  order: readonly (ThreadMessageProjection | number)[],
) {
  const from = order.length - MAX_ENTRIES;
  if (from <= 0) return { messages, activities, cut: false };
  // A step's place counts the turn's reply from its start, so it moves by what was dropped from that reply.
  const dropped = new Map<string, number>();
  for (const entry of order.slice(0, from)) {
    if (typeof entry === "number" || !entry.turnId) continue;
    dropped.set(entry.turnId, (dropped.get(entry.turnId) ?? 0) + entry.text.length);
  }
  const keptMessages: ThreadMessageProjection[] = [];
  const keptSteps: ThreadActivityProjection[] = [];
  for (const entry of order.slice(from)) {
    if (typeof entry !== "number") {
      keptMessages.push(entry);
      continue;
    }
    const step = activities[entry];
    if (!step) continue;
    keptSteps.push({
      ...step,
      textOffset: Math.max(0, (step.textOffset ?? 0) - (dropped.get(step.turnId ?? "") ?? 0)),
    });
  }
  const told = order
    .slice(0, from)
    .filter((entry): entry is ThreadMessageProjection => typeof entry !== "number" && entry.role === "user");
  return {
    messages: [...told, ...keptMessages],
    activities: keptSteps,
    cut: true,
  };
}

/** The main agent passes the person's message on, which Claude Code marks as coming from the coordinator. */
function fromPerson(origin: unknown): boolean {
  const kind = record(origin)?.kind;
  return kind === "coordinator" || kind === "human";
}

function unwrapped(text: string): string {
  return COORDINATOR_MESSAGE.exec(text)?.[1] ?? text;
}

function blockText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((raw) => {
    const block = record(raw);
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function isoTime(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
