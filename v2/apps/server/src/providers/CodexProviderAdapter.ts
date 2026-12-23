import { randomUUID } from "node:crypto";

import { isImageMimeType, type PermissionMode, type ProviderCapabilities, type ThreadId } from "@zli-v2/contracts";
import type { CodexAppServerClient, CodexProviderEvent } from "@zli-v2/provider-codex";
import { processTreesStopped, windowsTreesStopped } from "@zli-v2/shared";

import type {
  ProviderAccount,
  ProviderAdapter,
  ProviderEvent,
  ProviderSession,
  ProviderSessionStart,
  ProviderSteerInput,
  ProviderTurnInput,
} from "./ProviderService.js";
import { toolActivity } from "./toolActivity.js";

type CodexClient = Pick<
  CodexAppServerClient,
  | "startSession"
  | "resumeSession"
  | "sendTurn"
  | "compactThread"
  | "interruptTurn"
  | "steerTurn"
  | "respondToRequest"
  | "readThread"
  | "rollbackThread"
  | "subscribe"
  | "close"
> &
  Partial<Pick<CodexAppServerClient, "forkSession" | "processId">>;

/** `id` tells its requests from those of every other app server, which all count from 0. */
type Connection = { id: string; client: CodexClient; unsubscribe: () => void };
type Policy = { approvalPolicy: unknown; sandboxPolicy: unknown };

type Context = {
  providerThreadId: string;
  session: ProviderSession;
  clientKey: string;
  account?: ProviderAccount;
  /** The permission mode the thread runs in now. */
  mode: PermissionMode;
  /** What Codex reported for a mode the thread started in, so switching back restores it exactly. */
  policies: Partial<Record<PermissionMode, Policy>>;
};

/**
 * Turn-level policies for a mode the thread has not reported. Read only and Supervised match Codex's own
 * Read only and Auto presets; Full access is what the label says.
 */
const MODE_POLICIES: Readonly<Record<PermissionMode, Policy>> = {
  "read-only": { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false } },
  supervised: {
    approvalPolicy: "on-request",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  },
  "full-access": { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } },
};

const POLICY_REFUSED =
  "Your organization's Codex policy does not allow full access, so Codex cannot run this buddy. Set the buddy to Ask first, or pick another agent for it.";

/**
 * Whether a started thread got the full access it asked for. An administrator's requirements win without an error
 * here: Codex starts the thread on a policy they allow and only reports which. ZLI answers a full-access buddy's
 * approvals itself, so carrying on would get around that policy. An older Codex that reports nothing is trusted.
 */
function grantsFullAccess(started: { approvalPolicy?: unknown; sandboxPolicy?: unknown }): boolean {
  const { approvalPolicy, sandboxPolicy } = started;
  const sandbox =
    sandboxPolicy && typeof sandboxPolicy === "object" && "type" in sandboxPolicy ? sandboxPolicy.type : undefined;
  return (
    (approvalPolicy === undefined || approvalPolicy === "never") &&
    (sandbox === undefined || sandbox === "dangerFullAccess")
  );
}

/**
 * "/compact", which Codex takes as thread/compact/start. Codex takes no instructions for it, so any focus text
 * after it is dropped.
 */
function isCompactCommand(text: string): boolean {
  return /^\/compact(?:\s[\s\S]*)?$/iu.test(text.trim());
}

/** Threads on the usual login share this app server; each account gets its own, with its own CODEX_HOME. */
const USUAL_CLIENT = "";

export class CodexProviderAdapter implements ProviderAdapter {
  readonly provider = "codex" as const;
  readonly capabilities: ProviderCapabilities = {
    exactResume: true,
    structuredApproval: true,
    structuredUserInput: true,
    conversationRollback: true,
    modelSwitch: "unsupported",
    // turn/start takes an approval and sandbox policy that holds from that turn on.
    permissionSwitch: "in-session",
    // "/compact" goes to the app server's thread/compact/start instead of a turn.
    compaction: "native",
    // turn/steer adds a message to the running turn.
    steering: "native",
  };
  private readonly connections = new Map<string, Promise<Connection>>();
  private readonly sessions = new Map<string, Context>();
  private readonly listeners = new Set<(event: ProviderEvent) => void>();

  constructor(
    private readonly options: {
      createClient: (input: { account?: ProviderAccount }) => Promise<CodexClient>;
      /** Config overrides for one thread; the app server is shared, so per-thread values go here. */
      threadConfig?: (
        input: ProviderSessionStart,
      ) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;
    },
  ) {}

  async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
    const clientKey = input.account?.accountId ?? USUAL_CLIENT;
    const client = await this.ensureClient(clientKey, input.account);
    const config = await this.options.threadConfig?.(input);
    const mode = input.permissionMode ?? "full-access";
    // Full access keeps Codex's own configured policy in the person's chats, as before supervised mode existed. A
    // buddy's runs with nobody there to answer, so it asks for full access outright.
    // The other two match Codex's own Read only and Auto presets.
    const buddyFullAccess = input.unattended === true && mode === "full-access";
    const settings = {
      cwd: input.cwd,
      ...(config ? { config } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.permissionMode === "supervised"
        ? { approvalPolicy: "on-request", sandboxPolicy: "workspace-write" }
        : input.permissionMode === "read-only"
          ? { approvalPolicy: "on-request", sandboxPolicy: "read-only" }
          : buddyFullAccess
            ? { approvalPolicy: "never", sandboxPolicy: "danger-full-access" }
            : {}),
    };
    // A failed resume throws so the caller decides whether to start over; a fresh thread here would lose that choice.
    if (input.forkSessionId && !client.forkSession)
      throw new Error("This Codex cannot fork threads. Update Codex to fork a chat.");
    const started =
      input.forkSessionId && client.forkSession
        ? await client.forkSession({ providerThreadId: input.forkSessionId, ...settings })
        : input.resumeSessionId
          ? await client.resumeSession({ providerThreadId: input.resumeSessionId, ...settings })
          : await client.startSession(settings);
    if (buddyFullAccess && !grantsFullAccess(started)) throw new Error(POLICY_REFUSED);
    const session: ProviderSession = {
      threadId: input.threadId,
      provider: this.provider,
      cwd: input.cwd,
      status: "idle",
      providerSessionId: started.providerThreadId,
      ...(input.forkSessionId ? { forked: true as const } : {}),
    };
    this.sessions.set(input.threadId, {
      providerThreadId: started.providerThreadId,
      session,
      clientKey,
      ...(input.account ? { account: input.account } : {}),
      mode,
      policies:
        started.approvalPolicy !== undefined && started.sandboxPolicy !== undefined
          ? { [mode]: { approvalPolicy: started.approvalPolicy, sandboxPolicy: started.sandboxPolicy } }
          : {},
    });
    return session;
  }

  async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
    const context = this.context(input.threadId);
    const client = await this.clientFor(context);
    if (isCompactCommand(input.text) && (input.attachments ?? []).length === 0) {
      return { turnId: (await client.compactThread(context.providerThreadId)).providerTurnId };
    }
    const imagePaths = (input.attachments ?? [])
      .filter((attachment) => isImageMimeType(attachment.mimeType))
      .map((attachment) => attachment.path);
    const mode = input.permissionMode;
    const policy = mode && mode !== context.mode ? (context.policies[mode] ?? MODE_POLICIES[mode]) : undefined;
    const result = await client.sendTurn({
      providerThreadId: context.providerThreadId,
      text: input.text,
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { effort: input.reasoningEffort } : {}),
      ...(input.fast ? { serviceTier: input.fast } : {}),
      ...(imagePaths.length > 0 ? { imagePaths } : {}),
      ...(policy ?? {}),
    });
    if (mode) context.mode = mode;
    return { turnId: result.providerTurnId };
  }

  async steerTurn(input: ProviderSteerInput): Promise<void> {
    const context = this.context(input.threadId);
    const imagePaths = (input.attachments ?? [])
      .filter((attachment) => isImageMimeType(attachment.mimeType))
      .map((attachment) => attachment.path);
    await (await this.clientFor(context)).steerTurn({
      providerThreadId: context.providerThreadId,
      providerTurnId: input.turnId,
      text: input.text,
      ...(imagePaths.length > 0 ? { imagePaths } : {}),
    });
  }

  async interruptTurn(input: { threadId: ThreadId; turnId?: string }): Promise<void> {
    const context = this.context(input.threadId);
    if (!input.turnId) return;
    await (await this.clientFor(context)).interruptTurn(context.providerThreadId, input.turnId);
  }

  async respondToRequest(input: { threadId: ThreadId; requestId: string; decision: unknown }): Promise<void> {
    const context = this.context(input.threadId);
    await this.answer(context, input.requestId, codexApprovalDecision(input.decision));
  }

  async respondToUserInput(input: {
    threadId: ThreadId;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<void> {
    const context = this.context(input.threadId);
    await this.answer(context, input.requestId, codexUserInputAnswers(input.answers));
  }

  /** An answer goes only to the app server that asked; a newer one can be waiting on the same number. */
  private async answer(context: Context, requestId: string, result: unknown): Promise<void> {
    const connection = await this.connections.get(context.clientKey);
    if (!connection || !requestId.startsWith(`${connection.id}:`))
      throw new Error("Codex is no longer waiting for this answer.");
    await connection.client.respondToRequest(requestId.slice(connection.id.length + 1), result);
  }

  async stopSession(input: { threadId: ThreadId }): Promise<void> {
    const context = this.context(input.threadId);
    this.sessions.delete(input.threadId);
    if (!this.keepsClient(context.clientKey)) await this.closeClient(context.clientKey);
  }

  /** An account's app server only exists for its threads; the shared one stays up as before. */
  private keepsClient(clientKey: string, without?: Context): boolean {
    return (
      clientKey === USUAL_CLIENT ||
      [...this.sessions.values()].some((candidate) => candidate !== without && candidate.clientKey === clientKey)
    );
  }

  listSessions(): ReadonlyArray<ProviderSession> {
    return [...this.sessions.values()].map((context) => context.session);
  }

  hasSession(input: { threadId: ThreadId }): boolean {
    return this.sessions.has(input.threadId);
  }

  async processId(input: { threadId: ThreadId }): Promise<number | undefined> {
    const context = this.sessions.get(input.threadId);
    if (!context || this.keepsClient(context.clientKey, context)) return undefined;
    return (await this.connections.get(context.clientKey)?.catch(() => undefined))?.client.processId;
  }

  async readThread(input: { threadId: ThreadId }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }> {
    const context = this.context(input.threadId);
    const result = await (await this.clientFor(context)).readThread(context.providerThreadId);
    return { threadId: input.threadId, turns: result.turns };
  }

  async rollbackThread(input: {
    threadId: ThreadId;
    numTurns: number;
  }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }> {
    const context = this.context(input.threadId);
    const result = await (await this.clientFor(context)).rollbackThread(context.providerThreadId, input.numTurns);
    return { threadId: input.threadId, turns: result.turns };
  }

  async stopAll(): Promise<void> {
    this.sessions.clear();
    await Promise.all([...this.connections.keys()].map((key) => this.closeClient(key)));
    // ZLI may exit next, so the CLIs get their time to end here.
    await processTreesStopped();
  }

  subscribe(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async ensureClient(key: string, account: ProviderAccount | undefined): Promise<CodexClient> {
    let connection = this.connections.get(key);
    if (!connection) {
      const id = randomUUID();
      connection = this.options.createClient(account ? { account } : {}).then((client) => ({
        id,
        client,
        unsubscribe: client.subscribe((event) => this.onCodexEvent(key, id, event)),
      }));
      this.connections.set(key, connection);
      // A failed start must not stick, or every later thread on this account would fail the same way.
      connection.catch(() => {
        if (this.connections.get(key) === connection) this.connections.delete(key);
      });
    }
    return (await connection).client;
  }

  private clientFor(context: Context): Promise<CodexClient> {
    return this.ensureClient(context.clientKey, context.account);
  }

  private async closeClient(key: string): Promise<void> {
    const connection = this.connections.get(key);
    this.connections.delete(key);
    if (!connection) return;
    const opened = await connection.catch(() => undefined);
    if (!opened) return;
    opened.unsubscribe();
    await opened.client.close();
    await windowsTreesStopped();
  }

  private context(threadId: ThreadId): Context {
    const context = this.sessions.get(threadId);
    if (!context) throw new Error(`Codex session does not exist: ${threadId}`);
    return context;
  }

  private onCodexEvent(key: string, connectionId: string, event: CodexProviderEvent): void {
    if (event.type === "session.closed") {
      const closed = [...this.sessions.values()].filter((context) => context.clientKey === key);
      // The app server is gone; the next session must spawn a fresh process instead of reusing a dead client.
      for (const context of closed) this.sessions.delete(context.session.threadId);
      const connection = this.connections.get(key);
      this.connections.delete(key);
      void connection?.then((opened) => opened.unsubscribe()).catch(() => undefined);
      for (const context of closed) {
        this.emit({ type: "session.closed", threadId: context.session.threadId, reason: event.reason });
      }
      return;
    }
    if (event.type === "protocol.error") {
      this.emit({ type: "provider.error", message: event.message });
      return;
    }
    const providerThreadId = "providerThreadId" in event ? event.providerThreadId : undefined;
    const context = providerThreadId
      ? [...this.sessions.values()].find(
          (candidate) => candidate.clientKey === key && candidate.providerThreadId === providerThreadId,
        )
      : undefined;
    if (!context) return;
    switch (event.type) {
      case "assistant.delta":
        this.emit({
          type: "assistant.delta",
          threadId: context.session.threadId,
          turnId: event.providerTurnId,
          text: event.text,
        });
        return;
      case "turn.started":
        this.emit({ type: "turn.started", threadId: context.session.threadId, turnId: event.providerTurnId });
        return;
      case "tool.updated":
        this.emit({
          type: "activity",
          threadId: context.session.threadId,
          turnId: event.providerTurnId,
          activity: toolActivity(event.tool, context.session.cwd),
        });
        return;
      case "reasoning.delta":
        this.emit({
          type: "reasoning.delta",
          threadId: context.session.threadId,
          turnId: event.providerTurnId,
          reasoningId: event.reasoningId,
          text: event.text,
        });
        return;
      case "reasoning.completed":
        this.emit({
          type: "reasoning.completed",
          threadId: context.session.threadId,
          turnId: event.providerTurnId,
          reasoningId: event.reasoningId,
          ...(event.text ? { text: event.text } : {}),
        });
        return;
      case "usage.updated":
        this.emit({
          type: "usage",
          threadId: context.session.threadId,
          turnId: event.providerTurnId,
          usage: event.usage,
        });
        return;
      case "turn.completed":
        this.emit({
          type: "turn.completed",
          threadId: context.session.threadId,
          turnId: event.providerTurnId,
          status: event.status,
          ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
        });
        return;
      case "approval.requested":
        this.emit({
          type: "approval.requested",
          threadId: context.session.threadId,
          requestId: `${connectionId}:${event.requestId}`,
          payload: event.payload,
        });
        return;
      case "user-input.requested":
        this.emit({
          type: "user-input.requested",
          threadId: context.session.threadId,
          requestId: `${connectionId}:${event.requestId}`,
          payload: event.payload,
        });
        return;
      default:
        return;
    }
  }

  private emit(event: ProviderEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** Codex app-server keys each answer by question id and takes a list of strings per question. */
export function codexUserInputAnswers(answers: Record<string, string>): {
  answers: Record<string, { answers: string[] }>;
} {
  return {
    answers: Object.fromEntries(
      Object.entries(answers).map(([questionId, answer]) => [questionId, { answers: [answer] }]),
    ),
  };
}

/** The UI answers approvals with { approved }; Codex app-server expects { decision }. */
export function codexApprovalDecision(decision: unknown): unknown {
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) return decision;
  const record = decision as Record<string, unknown>;
  if (typeof record.decision === "string") return { decision: record.decision };
  if (record.approved === true && record.scope === "session") return { decision: "acceptForSession" };
  if (typeof record.approved === "boolean") return { decision: record.approved ? "accept" : "decline" };
  return decision;
}
