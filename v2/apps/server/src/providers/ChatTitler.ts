import { randomUUID } from "node:crypto";

import {
  CommandId,
  type RuntimeEventEnvelope,
  ThreadId,
  type ThreadMessageProjection,
  type ThreadProjection,
  withoutRoutes,
} from "@zli-v2/contracts";

import type { Engine } from "../orchestration/Engine.js";
import type { ProviderEvent } from "./ProviderService.js";
import type { TitleWriter } from "./titleWriter.js";

const MAX_MESSAGE_CHARS = 2_000;
const MAX_TITLE_CHARS = 80;
/** One as the chat starts, and one more once a reply shows the agent works. */
const MAX_ATTEMPTS = 2;

type Pending = { message: string; attempts: number; running: boolean };

export type ChatTitlerOptions = {
  /** The titles agents give their own conversations. */
  agentEvents?: (listener: (event: ProviderEvent) => void) => () => void;
  /** Whether those titles are used: not when titles are off or come from an agent picked in Settings. */
  useAgentTitles?: () => boolean;
  onFailure?: (detail: { provider: string; model?: string; attempt: number; reason: string }) => void;
};

/**
 * Gives each chat a short title once, from its first message, so the sidebar does not show the message itself.
 * A chat whose title cannot be made stays named by its first message.
 */
export class ChatTitler {
  private readonly unsubscribe: Array<() => void>;
  private readonly seen = new Set<string>();
  /** Chats still waiting for their title. */
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly engine: Engine,
    private readonly write: TitleWriter,
    private readonly options: ChatTitlerOptions = {},
  ) {
    this.unsubscribe = [engine.subscribe((envelope) => void this.observe(envelope))];
    const agents = options.agentEvents?.((event) => {
      if (event.type === "session.titled") void this.takeAgentTitle(event.threadId, event.title);
    });
    if (agents) this.unsubscribe.push(agents);
  }

  stop(): void {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.pending.clear();
  }

  private async observe(envelope: RuntimeEventEnvelope): Promise<void> {
    const event = envelope.event;
    if (event.type === "thread.message.appended" && event.message.role === "user") await this.begin(event.message);
    // Only the end of a turn carries the agent's turn id; an agent that just started is idle as well.
    else if (
      event.type === "thread.status.changed" &&
      event.status === "idle" &&
      event.providerTurnId &&
      !event.cutShort
    )
      await this.attempt(event.threadId);
    else if (event.type === "session.deleted") for (const threadId of event.threadIds) this.pending.delete(threadId);
  }

  private async begin(message: ThreadMessageProjection): Promise<void> {
    const threadId = message.threadId;
    if (this.seen.has(threadId)) return;
    this.seen.add(threadId);
    const projection = await this.engine.projection();
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    // A chat that carries on another one keeps that one's title, and agents started by agents or buddies are
    // named by their task.
    if (!thread || thread.chatTitle || thread.continues || thread.startedBy || thread.unattended) return;
    const users = (projection.messages ?? []).filter((entry) => entry.threadId === threadId && entry.role === "user");
    // Only the first message names the chat. After a restart, later messages never start a second attempt.
    if (users.length !== 1 || users[0]?.messageId !== message.messageId) return;
    const text = withoutRoutes(message.text).trim();
    if (!text) return;
    this.pending.set(threadId, { message: text.slice(0, MAX_MESSAGE_CHARS), attempts: 0, running: false });
    await this.attempt(threadId, thread);
  }

  /** Without a thread it is looked up, so a second attempt uses the agent and model the chat has by then. */
  private async attempt(threadId: string, known?: ThreadProjection): Promise<void> {
    const pending = this.pending.get(threadId);
    if (!pending || pending.running) return;
    pending.running = true;
    pending.attempts += 1;
    const thread = known ?? (await this.engine.projection()).threads.find((entry) => entry.threadId === threadId);
    if (!thread) {
      this.pending.delete(threadId);
      return;
    }
    const { provider, model, accountId } = thread;
    try {
      const raw = await this.write({
        message: pending.message,
        provider,
        ...(model ? { model } : {}),
        ...(accountId ? { accountId } : {}),
      });
      if (raw === undefined) this.pending.delete(threadId);
      else {
        const title = cleanTitle(raw);
        if (!title) throw new Error("The agent sent no title.");
        await this.name(threadId, title);
      }
    } catch (error) {
      this.options.onFailure?.({
        provider,
        ...(model ? { model } : {}),
        attempt: pending.attempts,
        reason: error instanceof Error ? error.message : String(error),
      });
      if (pending.attempts >= MAX_ATTEMPTS) this.pending.delete(threadId);
    } finally {
      pending.running = false;
    }
  }

  private async takeAgentTitle(threadId: string, raw: string): Promise<void> {
    const pending = this.pending.get(threadId);
    if (!pending || this.options.useAgentTitles?.() === false) return;
    const title = cleanTitle(raw);
    if (title && !isPlaceholder(title, pending.message)) await this.name(threadId, title);
  }

  /** The first title wins, whether ZLI asked for it or the agent sent it. */
  private async name(threadId: string, title: string): Promise<void> {
    if (!this.pending.delete(threadId)) return;
    try {
      await this.engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: { type: "thread.title", threadId: ThreadId.parse(threadId), title },
      });
    } catch {
      // The chat was removed meanwhile; it keeps no title.
    }
  }
}

/** Agents name a conversation before they read it, as "New session - 2026-01-05", or by the start of the message. */
function isPlaceholder(title: string, message: string): boolean {
  if (/^(?:new (?:session|chat|conversation|thread)|untitled(?: \w+)?)(?:[\s\-:#(]*\d.*)?$/iu.test(title)) return true;
  const plain = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();
  return plain(message).startsWith(plain(title.replace(/(?:…|\.{3})$/u, "")));
}

/** One line, without quotes or a closing full stop, cut to fit. */
export function cleanTitle(raw: string | undefined): string | undefined {
  const line = raw
    ?.split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find(Boolean);
  if (!line) return undefined;
  const bare = line
    .replace(/^(?:title:\s*)/iu, "")
    .replace(/^["'`*]+|["'`*.。]+$/gu, "")
    .trim();
  if (!bare) return undefined;
  return bare.length > MAX_TITLE_CHARS ? `${bare.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : bare;
}
