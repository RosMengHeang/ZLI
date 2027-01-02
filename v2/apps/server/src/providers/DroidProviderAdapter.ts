import type { ProviderCapabilities, ThreadId } from "@zli-v2/contracts";
import type { DroidClient, DroidProviderEvent } from "@zli-v2/provider-droid";
import { DroidProviderError } from "@zli-v2/provider-droid";
import { processTreesStopped, windowsTreesStopped } from "@zli-v2/shared";

import { approvalAllowed, approvalForSession } from "./ClaudeCodeProviderAdapter.js";
import type {
  ProviderAdapter,
  ProviderEvent,
  ProviderSession,
  ProviderSessionStart,
  ProviderTurnInput,
} from "./ProviderService.js";
import { toolActivity } from "./toolActivity.js";

type DroidSessionClient = Pick<DroidClient, "sendTurn" | "interruptTurn" | "transcript" | "subscribe" | "close"> &
  Partial<Pick<DroidClient, "compactSession" | "respondToApproval" | "respondToUserInput" | "processId">>;
type ClientStart = Pick<
  ProviderSessionStart,
  | "cwd"
  | "permissionMode"
  | "model"
  | "worktreeId"
  | "account"
  | "resumeSessionId"
  | "trustedProjectPath"
  | "judging"
  | "ephemeral"
> & { callerThreadId?: string };

export class DroidProviderAdapter implements ProviderAdapter {
  readonly provider = "droid" as const;
  readonly capabilities: ProviderCapabilities = {
    exactResume: false,
    structuredApproval: true,
    structuredUserInput: true,
    conversationRollback: false,
    modelSwitch: "in-session",
    permissionSwitch: "in-session",
    // "/compact" goes to the CLI's droid.compact_session instead of a turn.
    compaction: "native",
    compactionInstructions: true,
  };

  private readonly sessions = new Map<
    string,
    { session: ProviderSession; client: DroidSessionClient; unsubscribe: () => void }
  >();
  private readonly listeners = new Set<(event: ProviderEvent) => void>();

  constructor(private readonly options: { createClient: (input: ClientStart) => Promise<DroidSessionClient> }) {}

  async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
    const client = await this.options.createClient({
      cwd: input.cwd,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.worktreeId ? { worktreeId: input.worktreeId, callerThreadId: input.threadId } : {}),
      ...(input.account ? { account: input.account } : {}),
      ...(input.judging ? { judging: true } : {}),
      ...(input.ephemeral ? { ephemeral: true } : {}),
      ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
      ...(input.trustedProjectPath ? { trustedProjectPath: input.trustedProjectPath } : {}),
    });
    const session: ProviderSession = {
      threadId: input.threadId,
      provider: this.provider,
      cwd: input.cwd,
      status: "idle",
      ...(input.resumeSessionId ? { providerSessionId: input.resumeSessionId } : {}),
    };
    const unsubscribe = client.subscribe((event) => this.onDroidEvent(input.threadId, input.cwd, event));
    this.sessions.set(input.threadId, { session, client, unsubscribe });
    return session;
  }

  async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
    const context = this.context(input.threadId);
    const compact = /^\/compact(?:\s+([\s\S]*))?$/iu.exec(input.text.trim());
    if (compact && context.client.compactSession) {
      const { providerTurnId } = await context.client.compactSession({
        ...(compact[1] ? { instructions: compact[1] } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      });
      return { turnId: providerTurnId };
    }
    const result = await context.client.sendTurn({
      text: input.text,
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    });
    return { turnId: result.providerTurnId };
  }

  async interruptTurn(input: { threadId: ThreadId; turnId?: string }): Promise<void> {
    const context = this.context(input.threadId);
    await context.client.interruptTurn(input.turnId);
  }

  async respondToRequest(input: { threadId: ThreadId; requestId: string; decision: unknown }): Promise<void> {
    const context = this.context(input.threadId);
    if (!context.client.respondToApproval) {
      throw new DroidProviderError("unsupported", "Droid CLI adapter does not handle structured approvals.");
    }
    await context.client.respondToApproval(cliRequestId(input), approvalAllowed(input.decision), {
      forSession: approvalForSession(input.decision),
    });
  }

  async respondToUserInput(input: {
    threadId: ThreadId;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<void> {
    const context = this.context(input.threadId);
    if (!context.client.respondToUserInput) {
      throw new DroidProviderError("unsupported", "Droid CLI adapter does not handle structured user input.");
    }
    await context.client.respondToUserInput(cliRequestId(input), input.answers);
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

  async processId(input: { threadId: ThreadId }): Promise<number | undefined> {
    return this.sessions.get(input.threadId)?.client.processId;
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
    throw new DroidProviderError("unsupported", "Droid CLI adapter does not support conversation rollback.");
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
    client: DroidSessionClient;
    unsubscribe: () => void;
  } {
    const context = this.sessions.get(threadId);
    if (!context) throw new Error(`Droid CLI session does not exist: ${threadId}`);
    return context;
  }

  private onDroidEvent(threadId: ThreadId, cwd: string, event: DroidProviderEvent): void {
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
      case "turn.failed": {
        const limited =
          /\b(?:(?:usage|plan|monthly|weekly|daily|token|credit) limit (?:has been )?(?:exceeded|reached)|(?:hit|reached|exceeded) (?:your |the )?(?:usage|plan|monthly|weekly|daily|token|credit) limit|out of (?:credits|tokens)|insufficient credits|quota exceeded)\b/iu.test(
            event.message,
          );
        this.emit({ type: "provider.error", threadId, message: event.message, ...(limited ? { usageLimit: {} } : {}) });
        return;
      }
      case "usage.updated":
        this.emit({ type: "usage", threadId, turnId: event.providerTurnId, usage: event.usage });
        return;
      case "tool.updated":
        this.emit({
          type: "activity",
          threadId,
          turnId: event.providerTurnId,
          activity: toolActivity(event.tool, cwd),
        });
        return;
      case "approval.requested":
        this.emit({
          type: "approval.requested",
          threadId,
          requestId: `${threadId}:${event.requestId}`,
          payload: event.payload,
        });
        return;
      case "user-input.requested":
        this.emit({
          type: "user-input.requested",
          threadId,
          requestId: `${threadId}:${event.requestId}`,
          payload: event.payload,
        });
        return;
      case "session.identified": {
        const context = this.sessions.get(threadId);
        if (context) context.session.providerSessionId = event.sessionId;
        this.emit({ type: "session.identified", threadId, providerSessionId: event.sessionId });
        return;
      }
      case "model.served":
        this.emit({ type: "model.served", threadId, ...(event.modelId ? { model: event.modelId } : {}) });
        return;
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

/** The CLI numbers its own requests, so ZLI's id starts with the thread; this is the part the CLI knows. */
function cliRequestId(input: { threadId: ThreadId; requestId: string }): string {
  return input.requestId.slice(input.threadId.length + 1);
}
