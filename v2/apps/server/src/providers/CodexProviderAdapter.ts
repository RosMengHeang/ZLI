import { randomUUID } from "node:crypto";

import { isImageMimeType, type PermissionMode, type ProviderCapabilities, type ThreadId } from "@zli-v2/contracts";
import type { CodexAppServerClient, CodexProviderEvent, CodexSubAgent } from "@zli-v2/provider-codex";
import { processTreesStopped, windowsTreesStopped } from "@zli-v2/shared";
import { codexSubAgentName } from "./codexSubAgent.js";
import {
  type ProviderAccount,
  type ProviderAdapter,
  type ProviderEvent,
  ProviderServiceError,
  type ProviderSession,
  type ProviderSessionStart,
  type ProviderSteerInput,
  type ProviderTurnInput,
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
/** What the chat's row for a sub-agent says about it, which the chat keeps when this process ends. */
export type CodexSubAgentRow = { turnId: string; name: string; prompt?: string; model?: string };
/** Codex answers an interrupt before the turn has ended, so whoever waits for the end is called on turn/completed. */
type Working = { clientKey: string; activeTurnId?: string; onTurnOver: Set<() => void> };
/** A thread of a stopped chat. Codex can still start a turn in it, as when the stop crossed with the start. */
type Ending = Working & { threadId: ThreadId; at: number };
/** One of Codex's own sub-agents. Its thread id is also the id of its row in the chat. */
type SubAgent = Working & {
  /** The chat it belongs to, also for one that another sub-agent started. */
  threadId: ThreadId;
  /** Missing while the row of one from before a restart is looked up. */
  row?: CodexSubAgentRow;
  state: { status: "running" | "completed" | "failed"; output?: string };
  /** What it said since its last step: its report once the turn is over. */
  said: string;
};
type Policy = { approvalPolicy: unknown; sandboxPolicy: unknown };

type Context = {
  providerThreadId: string;
  session: ProviderSession;
  clientKey: string;
  activeTurnId?: string;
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
const UNUSED_CLIENT_MS = 60_000;
/** How long, and how many, events of a thread no chat knows yet are kept. */
const EARLY_EVENT_MS = 60_000;
const MAX_EARLY_EVENTS = 200;
const STOP_AGENT_TIMEOUT_MS = 10_000;
/** Stopping a chat waits this long for its turns to end, then goes on. */
const STOP_CHAT_TIMEOUT_MS = 5_000;
/** How long a turn that starts in a stopped chat's threads is still ended. */
const ENDING_MS = 60_000;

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
  private readonly unusedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** By Codex thread id. */
  private readonly subAgents = new Map<string, SubAgent>();
  /** Codex can report a sub-agent's first events before it says which thread started it. By Codex thread id. */
  private readonly earlyEvents = new Map<string, { at: number; event: CodexProviderEvent }[]>();
  /** By Codex thread id. */
  private readonly ending = new Map<string, Ending>();
  /** Session starts and transcript reads under way, by client key. Their app server must stay up. */
  private readonly inUse = new Map<string, number>();
  private readonly listeners = new Set<(event: ProviderEvent) => void>();

  constructor(
    private readonly options: {
      createClient: (input: { account?: ProviderAccount }) => Promise<CodexClient>;
      /** Config overrides for one thread; the app server is shared, so per-thread values go here. */
      threadConfig?: (
        input: ProviderSessionStart,
      ) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;
      /** The row of a sub-agent from before Codex was started again, which can still be given more to do. */
      findSubAgent?: (input: { threadId: ThreadId; agentThreadId: string }) => Promise<CodexSubAgentRow | undefined>;
    },
  ) {}

  async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
    return this.whileInUse(input.account?.accountId ?? USUAL_CLIENT, (clientKey) => this.openSession(input, clientKey));
  }

  private async openSession(input: ProviderSessionStart, clientKey: string): Promise<ProviderSession> {
    const client = await this.ensureClient(clientKey, input.account);
    // A chat that goes on may wake its sub-agents again.
    for (const [id, ending] of this.ending) if (ending.threadId === input.threadId) this.ending.delete(id);
    const config = await this.options.threadConfig?.(input);
    const mode = input.permissionMode ?? "full-access";
    // Full access keeps Codex's own configured policy in the person's chats, as before supervised mode existed. A
    // buddy's runs with nobody there to answer, so it asks for full access outright.
    // The other two match Codex's own Read only and Auto presets.
    const buddyFullAccess = input.unattended === true && mode === "full-access";
    const settings = {
      cwd: input.cwd,
      ...(input.ephemeral ? { ephemeral: true } : {}),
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

  async stopSubAgent(input: { threadId: ThreadId; activityId: string }): Promise<void> {
    const agent = this.subAgents.get(input.activityId);
    if (agent?.threadId !== input.threadId || (!agent.activeTurnId && agent.state.status !== "running"))
      throw new ProviderServiceError("not_running", "This sub-agent is not running anymore.");
    await this.endTurn(input.activityId, agent, STOP_AGENT_TIMEOUT_MS);
  }

  /** Resolves once the thread's turn has ended. One that has not started its turn yet is stopped when it does. */
  private endTurn(codexThreadId: string, working: Working, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const settle = (error?: unknown) => {
        clearTimeout(timer);
        working.onTurnOver.delete(over);
        if (error) reject(error);
        else resolve();
      };
      const over = () => settle();
      const timer = setTimeout(
        () => settle(new ProviderServiceError("request_failed", "Codex did not confirm the stop. Try again.")),
        timeoutMs,
      );
      working.onTurnOver.add(over);
      this.interruptActive(codexThreadId, working).catch(settle);
    });
  }

  private async interruptActive(codexThreadId: string, { clientKey, activeTurnId }: Working): Promise<void> {
    if (!activeTurnId) return;
    await (await this.connections.get(clientKey))?.client.interruptTurn(codexThreadId, activeTurnId);
  }

  private turnOver(working: Working): void {
    delete working.activeTurnId;
    for (const over of [...working.onTurnOver]) over();
  }

  private endLater(codexThreadId: string, threadId: ThreadId, clientKey: string, activeTurnId?: string): Ending {
    const now = Date.now();
    for (const [id, { at }] of this.ending) if (now - at > ENDING_MS) this.ending.delete(id);
    const ending = {
      threadId,
      clientKey,
      at: now,
      onTurnOver: new Set<() => void>(),
      ...(activeTurnId ? { activeTurnId } : {}),
    };
    this.ending.set(codexThreadId, ending);
    return ending;
  }

  /** Ends what a stopped chat's threads still start. False for a thread of no stopped chat. */
  private onEndingEvent(key: string, codexThreadId: string, event: CodexProviderEvent): boolean {
    const ending = this.ending.get(codexThreadId);
    if (ending?.clientKey !== key) return false;
    if (event.type === "turn.completed") this.turnOver(ending);
    if (Date.now() - ending.at > ENDING_MS) return true;
    if (event.type === "turn.started") {
      ending.activeTurnId = event.providerTurnId;
      void this.interruptActive(codexThreadId, ending).catch(() => undefined);
    }
    if (event.type === "subagent.seen" && !this.ending.has(event.subAgent.agentThreadId)) {
      const { agentThreadId } = event.subAgent;
      this.endLater(agentThreadId, ending.threadId, key);
      const early = this.earlyEvents.get(agentThreadId) ?? [];
      this.earlyEvents.delete(agentThreadId);
      for (const { event: earlier } of early) this.onEndingEvent(key, agentThreadId, earlier);
    }
    return true;
  }

  /** An open page reads again every few seconds, so an app server started only for that stays up in between. */
  private closeUnusedLater(key: string): void {
    clearTimeout(this.unusedTimers.get(key));
    const timer = setTimeout(() => {
      this.unusedTimers.delete(key);
      if (!this.needsClient(key)) void this.closeClient(key).catch(() => undefined);
    }, UNUSED_CLIENT_MS);
    timer.unref?.();
    this.unusedTimers.set(key, timer);
  }

  /** The turns of a sub-agent's own thread. The chat it belongs to does not have to be running. */
  async readSubAgent(input: { agentThreadId: string; account?: ProviderAccount }): Promise<readonly unknown[]> {
    return this.whileInUse(input.account?.accountId ?? USUAL_CLIENT, async (key) => {
      const client = await this.ensureClient(key, input.account);
      return (await client.readThread(input.agentThreadId)).turns;
    });
  }

  private async whileInUse<T>(key: string, work: (key: string) => Promise<T>): Promise<T> {
    this.inUse.set(key, (this.inUse.get(key) ?? 0) + 1);
    try {
      return await work(key);
    } finally {
      const left = (this.inUse.get(key) ?? 1) - 1;
      if (left > 0) this.inUse.set(key, left);
      else this.inUse.delete(key);
      if (!this.needsClient(key)) this.closeUnusedLater(key);
    }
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
      throw new ProviderServiceError("request_gone", "Codex is no longer waiting for this answer.");
    await connection.client.respondToRequest(requestId.slice(connection.id.length + 1), result);
  }

  async stopSession(input: { threadId: ThreadId }): Promise<void> {
    const context = this.context(input.threadId);
    this.failSubAgents((agent) => agent.threadId === input.threadId, "Stopped");
    this.sessions.delete(input.threadId);
    const { providerThreadId, clientKey, activeTurnId } = context;
    const threads: [string, Working][] = [
      [providerThreadId, this.endLater(providerThreadId, input.threadId, clientKey, activeTurnId)],
    ];
    for (const [agentThreadId, agent] of this.subAgents) {
      if (agent.threadId !== input.threadId) continue;
      this.subAgents.delete(agentThreadId);
      const ending = this.endLater(agentThreadId, agent.threadId, agent.clientKey, agent.activeTurnId);
      for (const over of agent.onTurnOver) ending.onTurnOver.add(over);
      threads.push([agentThreadId, ending]);
    }
    if (!this.needsClient(clientKey)) {
      await this.closeClient(clientKey);
      return;
    }
    // The app server goes on for other chats, and what this chat runs would go on with it.
    await Promise.all(
      threads
        .filter(([, working]) => working.activeTurnId)
        .map(([id, working]) => this.endTurn(id, working, STOP_CHAT_TIMEOUT_MS).catch(() => undefined)),
    );
  }

  /** An account's app server only exists for its threads; the shared one stays up as before. */
  private keepsClient(clientKey: string, without?: Context): boolean {
    return (
      clientKey === USUAL_CLIENT ||
      [...this.sessions.values()].some((candidate) => candidate !== without && candidate.clientKey === clientKey)
    );
  }

  private needsClient(clientKey: string): boolean {
    return this.inUse.has(clientKey) || this.keepsClient(clientKey);
  }

  /** Their rows would otherwise say they work again once the chat is picked up. */
  private failSubAgents(gone: (agent: SubAgent) => boolean, output: string): void {
    for (const [agentThreadId, agent] of this.subAgents) {
      if (!gone(agent) || agent.state.status !== "running") continue;
      agent.state = { status: "failed", output };
      this.showSubAgent(agentThreadId, agent);
    }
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
    for (const timer of this.unusedTimers.values()) clearTimeout(timer);
    this.unusedTimers.clear();
    this.subAgents.clear();
    this.earlyEvents.clear();
    this.ending.clear();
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
    this.forgetEnding(key);
    await opened.client.close();
    await windowsTreesStopped();
  }

  private forgetEnding(key: string): void {
    for (const [id, ending] of this.ending) {
      if (ending.clientKey !== key) continue;
      this.ending.delete(id);
      this.turnOver(ending);
    }
  }

  private context(threadId: ThreadId): Context {
    const context = this.sessions.get(threadId);
    if (!context) throw new Error(`Codex session does not exist: ${threadId}`);
    return context;
  }

  private onCodexEvent(key: string, connectionId: string, event: CodexProviderEvent): void {
    if (event.type === "session.closed") {
      const closed = [...this.sessions.values()].filter((context) => context.clientKey === key);
      this.failSubAgents((agent) => agent.clientKey === key, event.reason);
      // The app server is gone; the next session must spawn a fresh process instead of reusing a dead client.
      for (const context of closed) this.sessions.delete(context.session.threadId);
      for (const [id, agent] of this.subAgents) {
        if (agent.clientKey !== key) continue;
        this.subAgents.delete(id);
        this.turnOver(agent);
      }
      this.forgetEnding(key);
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
    if (!context) {
      if (providerThreadId && !this.onEndingEvent(key, providerThreadId, event))
        this.onSubAgentEvent(connectionId, providerThreadId, event);
      return;
    }
    switch (event.type) {
      case "subagent.seen":
        this.noteSubAgent(context.session.threadId, key, connectionId, event.providerTurnId, event.subAgent);
        return;
      case "assistant.delta":
        this.emit({
          type: "assistant.delta",
          threadId: context.session.threadId,
          turnId: event.providerTurnId,
          text: event.text,
        });
        return;
      case "turn.started":
        context.activeTurnId = event.providerTurnId;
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
        delete context.activeTurnId;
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

  private noteSubAgent(
    threadId: ThreadId,
    clientKey: string,
    connectionId: string,
    turnId: string,
    seen: CodexSubAgent,
  ): void {
    const { agentThreadId } = seen;
    if (this.subAgents.has(agentThreadId)) return;
    const row: CodexSubAgentRow = {
      turnId,
      name: codexSubAgentName(seen),
      ...(seen.prompt ? { prompt: seen.prompt } : {}),
      ...(seen.model ? { model: seen.model } : {}),
    };
    const started = seen.kind === "started";
    // Not every message wakes a sub-agent, so one from before a restart works only once Codex starts its turn.
    const before: SubAgent["state"] = { status: started ? "running" : "completed" };
    const agent: SubAgent = {
      threadId,
      clientKey,
      onTurnOver: new Set(),
      ...(started ? { row } : {}),
      state: before,
      said: "",
    };
    this.subAgents.set(agentThreadId, agent);
    if (started) this.showSubAgent(agentThreadId, agent);
    const early = this.earlyEvents.get(agentThreadId) ?? [];
    this.earlyEvents.delete(agentThreadId);
    for (const { at, event } of early)
      if (Date.now() - at <= EARLY_EVENT_MS) this.onSubAgentEvent(connectionId, agentThreadId, event);
    if (started) return;
    void Promise.resolve(this.options.findSubAgent?.({ threadId, agentThreadId }))
      .catch(() => undefined)
      .then((found) => {
        agent.row = found ?? row;
        if (agent.state !== before) this.showSubAgent(agentThreadId, agent);
      });
  }

  private keepEarlyEvent(agentThreadId: string, event: CodexProviderEvent): void {
    // What it thinks and spends is not shown, and would push out what is.
    if (event.type.startsWith("reasoning.") || event.type === "usage.updated") return;
    const now = Date.now();
    for (const [id, events] of this.earlyEvents)
      if (now - (events.at(-1)?.at ?? 0) > EARLY_EVENT_MS) this.earlyEvents.delete(id);
    const events = this.earlyEvents.get(agentThreadId) ?? [];
    this.earlyEvents.set(agentThreadId, events);
    const last = events.at(-1);
    if (event.type === "assistant.delta" && last?.event.type === "assistant.delta")
      events[events.length - 1] = { at: now, event: { ...event, text: last.event.text + event.text } };
    // A step replaces what was said or done before it, just as it does once the sub-agent is known.
    else if (
      event.type === "tool.updated" &&
      (last?.event.type === "assistant.delta" || last?.event.type === "tool.updated")
    )
      events[events.length - 1] = { at: now, event };
    else if (events.length < MAX_EARLY_EVENTS) events.push({ at: now, event });
  }

  private showSubAgent(agentThreadId: string, { threadId, row, state }: SubAgent): void {
    if (!row || !this.sessions.has(threadId)) return;
    const { turnId, name, prompt, model } = row;
    const input = { description: name, ...(model ? { model } : {}), ...(prompt ? { prompt } : {}) };
    this.emit({
      type: "activity",
      threadId,
      turnId,
      activity: toolActivity({ callId: agentThreadId, name: "Agent", input, ...state }),
    });
  }

  private onSubAgentEvent(connectionId: string, agentThreadId: string, event: CodexProviderEvent): void {
    const agent = this.subAgents.get(agentThreadId);
    if (!agent) {
      this.keepEarlyEvent(agentThreadId, event);
      return;
    }
    const update = (state: SubAgent["state"]) => {
      if (state.status === agent.state.status && state.output === agent.state.output) return;
      agent.state = state;
      this.showSubAgent(agentThreadId, agent);
    };
    switch (event.type) {
      case "subagent.seen":
        this.noteSubAgent(
          agent.threadId,
          agent.clientKey,
          connectionId,
          agent.row?.turnId ?? event.providerTurnId,
          event.subAgent,
        );
        return;
      case "turn.started":
        agent.activeTurnId = event.providerTurnId;
        agent.said = "";
        update({ status: "running" });
        if (agent.onTurnOver.size > 0) void this.interruptActive(agentThreadId, agent).catch(() => undefined);
        return;
      case "assistant.delta":
        agent.said += event.text;
        return;
      case "tool.updated":
        agent.said = "";
        if (event.tool.status === "running")
          update({
            status: "running",
            output: toolActivity(event.tool, this.sessions.get(agent.threadId)?.session.cwd).title,
          });
        return;
      case "turn.completed":
        this.turnOver(agent);
        if (event.status === "interrupted") update({ status: "failed", output: "Stopped" });
        else if (event.status === "failed" || event.errorMessage)
          update({ status: "failed", output: event.errorMessage ?? "Failed" });
        else update({ status: "completed", ...(agent.said.trim() ? { output: agent.said.trim() } : {}) });
        return;
      case "approval.requested":
      case "user-input.requested":
        this.emit({
          type: event.type,
          threadId: agent.threadId,
          requestId: `${connectionId}:${event.requestId}`,
          payload: {
            ...event.payload,
            subAgent: {
              name: agent.row?.name ?? "Sub-agent",
              activityId: `${agent.threadId}:${agentThreadId}`,
            },
          },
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
