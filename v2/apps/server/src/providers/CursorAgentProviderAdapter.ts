import type { ProviderCapabilities, ThreadId } from "@zli-v2/contracts";
import type { CursorAgentClient, CursorProviderEvent } from "@zli-v2/provider-cursor-agent";
import { CursorProviderError } from "@zli-v2/provider-cursor-agent";
import { processTreesStopped, windowsTreesStopped } from "@zli-v2/shared";

import type {
  ProviderAdapter,
  ProviderEvent,
  ProviderSession,
  ProviderSessionStart,
  ProviderTurnInput,
} from "./ProviderService.js";
import { toolActivity } from "./toolActivity.js";

type CursorClient = Pick<CursorAgentClient, "sendTurn" | "interruptTurn" | "transcript" | "subscribe" | "close">;
type ClientStart = Pick<
  ProviderSessionStart,
  "cwd" | "permissionMode" | "model" | "worktreeId" | "account" | "resumeSessionId" | "judging"
> & { callerThreadId?: string };

export class CursorAgentProviderAdapter implements ProviderAdapter {
  readonly provider = "cursor-agent" as const;
  readonly capabilities: ProviderCapabilities = {
    exactResume: false,
    structuredApproval: false,
    structuredUserInput: false,
    conversationRollback: false,
    modelSwitch: "in-session",
    permissionSwitch: "in-session",
  };

  private readonly sessions = new Map<
    string,
    { session: ProviderSession; client: CursorClient; unsubscribe: () => void }
  >();
  private readonly listeners = new Set<(event: ProviderEvent) => void>();

  constructor(private readonly options: { createClient: (input: ClientStart) => Promise<CursorClient> }) {}

  async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
    const client = await this.options.createClient({
      cwd: input.cwd,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.worktreeId ? { worktreeId: input.worktreeId, callerThreadId: input.threadId } : {}),
      ...(input.account ? { account: input.account } : {}),
      ...(input.judging ? { judging: true } : {}),
      ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
    });
    const session: ProviderSession = {
      threadId: input.threadId,
      provider: this.provider,
      cwd: input.cwd,
      status: "idle",
      ...(input.resumeSessionId ? { providerSessionId: input.resumeSessionId } : {}),
    };
    const unsubscribe = client.subscribe((event) => this.onCursorEvent(input.threadId, input.cwd, event));
    this.sessions.set(input.threadId, { session, client, unsubscribe });
    return session;
  }

  async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
    const context = this.context(input.threadId);
    const result = await context.client.sendTurn({
      text: input.text,
      ...(input.model ? { model: input.model } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    });
    return { turnId: result.providerTurnId };
  }

  async interruptTurn(input: { threadId: ThreadId; turnId?: string }): Promise<void> {
    const context = this.context(input.threadId);
    await context.client.interruptTurn(input.turnId);
  }

  async respondToRequest(input: { threadId: ThreadId; requestId: string; decision: unknown }): Promise<void> {
    this.context(input.threadId);
    throw new CursorProviderError("unsupported", "Cursor CLI adapter does not handle structured approvals.");
  }

  async respondToUserInput(input: {
    threadId: ThreadId;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<void> {
    this.context(input.threadId);
    throw new CursorProviderError("unsupported", "Cursor CLI adapter does not handle structured user input.");
  }

  async stopSession(input: { threadId: ThreadId }): Promise<void> {
    const context = this.context(input.threadId);
    this.sessions.delete(input.threadId);
    context.unsubscribe();
    await context.client.close();
    await windowsTreesStopped();
  }

  listSessions(): ReadonlyArray<ProviderSession> {
    return [...this.sessions.values()].map((context) => context.session);
  }

  hasSession(input: { threadId: ThreadId }): boolean {
    return this.sessions.has(input.threadId);
  }

  async readThread(input: { threadId: ThreadId }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }> {
    const context = this.context(input.threadId);
    return { threadId: input.threadId, turns: context.client.transcript() };
  }

  async rollbackThread(input: {
    threadId: ThreadId;
    numTurns: number;
  }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }> {
    this.context(input.threadId);
    throw new CursorProviderError("unsupported", "Cursor CLI adapter does not support conversation rollback.");
  }

  async stopAll(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      sessions.map(async (context) => {
        context.unsubscribe();
        await context.client.close();
      }),
    );
    // ZLI may exit next, so the CLIs get their time to end here.
    await processTreesStopped();
  }

  subscribe(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private context(threadId: ThreadId): {
    session: ProviderSession;
    client: CursorClient;
    unsubscribe: () => void;
  } {
    const context = this.sessions.get(threadId);
    if (!context) throw new Error(`Cursor CLI session does not exist: ${threadId}`);
    return context;
  }

  private onCursorEvent(threadId: ThreadId, cwd: string, event: CursorProviderEvent): void {
    switch (event.type) {
      case "turn.started":
        this.emit({ type: "turn.started", threadId, turnId: event.providerTurnId });
        return;
      case "assistant.delta":
        this.emit({ type: "assistant.delta", threadId, turnId: event.providerTurnId, text: event.text });
        return;
      case "turn.completed":
        this.emit({ type: "turn.completed", threadId, turnId: event.providerTurnId, status: event.status });
        return;
      case "turn.failed":
        this.emit({ type: "provider.error", threadId, message: event.message });
        return;
      case "tool.updated":
        this.emit({
          type: "activity",
          threadId,
          turnId: event.providerTurnId,
          activity: toolActivity(event.tool, cwd),
        });
        return;
      case "session.identified": {
        const context = this.sessions.get(threadId);
        if (context) context.session.providerSessionId = event.sessionId;
        this.emit({ type: "session.identified", threadId, providerSessionId: event.sessionId });
        return;
      }
      case "session.closed":
        this.dropSession(threadId);
        this.emit({ type: "session.closed", threadId, reason: event.reason });
        return;
      case "protocol.error":
        this.emit({ type: "provider.error", message: event.message });
        return;
      default:
        return;
    }
  }

  private dropSession(threadId: ThreadId): void {
    const context = this.sessions.get(threadId);
    if (!context) return;
    this.sessions.delete(threadId);
    context.unsubscribe();
    void context.client.close();
  }

  private emit(event: ProviderEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
