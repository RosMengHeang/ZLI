import { randomUUID } from "node:crypto";

import {
  type ListedProviderKind,
  type PermissionMode,
  type ProviderCapabilities,
  type ProviderDiscovery,
  type ProviderKind,
  type ThreadAttachment,
  type ThreadAttachmentUpload,
  ThreadId,
  type ThreadVisual,
  type TurnUsage,
} from "@zli-v2/contracts";

import { RunProblems, withRefusalHint, withSignInHint } from "../accounts/runProblems.js";
import type { AgentProcess } from "../devservers/leftRunning.js";
import {
  type CliProbe,
  createDefaultCliProbe,
  discoverCliProviders,
  forgetCachedCliModels,
} from "./discoverCliProviders.js";
import { ReasoningMemory, type ReasoningState } from "./ReasoningMemory.js";
import type { ProviderActivity } from "./toolActivity.js";

export type { ProviderKind };

export type ProviderSession = {
  threadId: ThreadId;
  provider: ProviderKind;
  cwd: string;
  status: "idle" | "working" | "waiting" | "stopped" | "failed";
  /** Levels the agent reported for this session, for agents that report them when a session starts. */
  reasoningEfforts?: readonly string[];
  /** The agent CLI's own id for the conversation, when it is known as the session starts. */
  providerSessionId?: string;
  /** The session started from a copy of `forkSessionId`'s conversation. Absent: it started empty. */
  forked?: true;
};

export type ProviderEvent =
  | { type: "assistant.delta"; threadId: ThreadId; turnId: string; text: string }
  | { type: "turn.started"; threadId: ThreadId; turnId: string }
  /** `errorMessage` is what the agent said went wrong, for agents that end a failed turn this way. */
  | { type: "turn.completed"; threadId: ThreadId; turnId: string; status: string; errorMessage?: string }
  | { type: "approval.requested"; threadId: ThreadId; requestId: string; payload: Record<string, unknown> }
  | { type: "user-input.requested"; threadId: ThreadId; requestId: string; payload: Record<string, unknown> }
  | { type: "activity"; threadId: ThreadId; turnId?: string; activity: ProviderActivity }
  /**
   * Part of the agent's thinking for one reasoning block. The first one, which may be empty, starts the
   * block; reasoningId is unique within the session.
   */
  | { type: "reasoning.delta"; threadId: ThreadId; turnId: string; reasoningId: string; text: string }
  /** The block is done. text is its whole content, for an agent that did not stream it. */
  | { type: "reasoning.completed"; threadId: ThreadId; turnId: string; reasoningId: string; text?: string }
  /** Usage so far for one turn. A later report for the same turn replaces it. */
  | { type: "usage"; threadId: ThreadId; turnId: string; usage: TurnUsage }
  /** The agent's own guess at the person's next message, sent after a completed turn. */
  | { type: "prompt.suggested"; threadId: ThreadId; text: string }
  | { type: "session.closed"; threadId: ThreadId; reason: string; intentional?: boolean }
  /** The agent CLI named its conversation after the session started, for CLIs that only report it on the first turn. */
  | { type: "session.identified"; threadId: ThreadId; providerSessionId: string }
  /** The title an agent gave its own conversation, for agents that do (ACP). */
  | { type: "session.titled"; threadId: ThreadId; title: string }
  /** The agent switched models on its own, such as Droid moving to Droid Core. No model: it is back on the chat's. */
  | { type: "model.served"; threadId: ThreadId; model?: string }
  /**
   * A page or image to show in the chat, as the zli show_html and show_image tools do. Only the mock agent
   * sends it, so tests can show one without a real agent.
   */
  | { type: "visual"; threadId: ThreadId; visual: ThreadVisual; image?: ThreadAttachmentUpload }
  /** usageLimit is set when the plan's usage limit stopped the turn. */
  | { type: "provider.error"; threadId?: ThreadId; message: string; usageLimit?: { resetsAt?: string } };

export type ProviderSessionStart = {
  threadId: ThreadId;
  cwd: string;
  /** Omitted means full access, matching how every agent launched before supervised mode existed. */
  permissionMode?: PermissionMode;
  /** Nobody answers the agent's prompts as they come, so it must not stop to ask. */
  unattended?: boolean;
  /**
   * Claude Code and Codex start with no tools at all, and none of the person's or the project's settings. The other
   * agents cannot, so they start without ZLI's tools and the servers from Settings.
   */
  judging?: boolean;
  /** Nobody comes back to this conversation, so agents that can keep it out of their own history do. */
  ephemeral?: boolean;
  model?: string;
  /** Lets agent tools such as zli-browser act on this thread's worktree. */
  worktreeId?: string;
  /** The account the agent runs under and the environment that selects it. Absent means the usual login. */
  account?: ProviderAccount;
  /** The agent CLI's id from an earlier process. Adapters that can resume continue that conversation. */
  resumeSessionId?: string;
  /**
   * Another conversation's CLI id. Adapters that can fork start from a copy of it and report `forked`; the rest
   * start empty, and the caller hands the conversation over as text instead.
   */
  forkSessionId?: string;
  /** Set when the person let agents work in this project, so the CLI's own folder trust question is answered. */
  trustedProjectPath?: string;
  /** The name the person gave the agent. Claude uses it as the session name instead of asking the model for one. */
  title?: string;
};

/** One question to an agent outside any chat, see `ProviderService.ask`. */
export type ProviderQuestion = {
  provider: ProviderKind;
  /** An empty folder, so there is nothing for the agent to look at. */
  cwd: string;
  text: string;
  model?: string;
  reasoningEffort?: string;
  account?: ProviderAccount;
  timeoutMs: number;
};

export type ProviderAccount = { accountId: string; env: Readonly<Record<string, string>> };

export type ProviderTurnInput = {
  threadId: ThreadId;
  text: string;
  model?: string;
  /** Omitted runs the turn at the agent's default level. */
  reasoningEffort?: string;
  /** The model's `fast` value: run this turn in its faster mode. Omitted runs at standard speed. */
  fast?: string;
  /** Set only when the person changed it; adapters keep it for later turns. */
  permissionMode?: PermissionMode;
  /** Stored images. Their paths are already listed in `text`; adapters may also pass them natively. */
  attachments?: readonly ThreadAttachment[];
};

export type ProviderSteerInput = {
  threadId: ThreadId;
  /** The running turn the message is for. */
  turnId: string;
  text: string;
  /** Stored images. Their paths are already listed in `text`; adapters may also pass them natively. */
  attachments?: readonly ThreadAttachment[];
};

export interface ProviderAdapter {
  readonly provider: ProviderKind;
  readonly capabilities: ProviderCapabilities;
  startSession(input: ProviderSessionStart): Promise<ProviderSession>;
  sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }>;
  interruptTurn(input: { threadId: ThreadId; turnId?: string }): Promise<void>;
  /**
   * Adds a message to the running turn, for adapters whose capabilities say steering is native. It throws when
   * that turn is no longer running, and the caller then sends the message as a turn of its own.
   */
  steerTurn?(input: ProviderSteerInput): Promise<void>;
  /** Ends one sub-agent the agent started by itself, by the id of its step. The agent and the others carry on. */
  stopSubAgent?(input: { threadId: ThreadId; activityId: string }): Promise<void>;
  /** The recorded turns of a sub-agent that runs as a thread of its own, for an agent without session files to read. */
  readSubAgent?(input: { agentThreadId: string; account?: ProviderAccount }): Promise<readonly unknown[]>;
  respondToRequest(input: { threadId: ThreadId; requestId: string; decision: unknown }): Promise<void>;
  respondToUserInput(input: { threadId: ThreadId; requestId: string; answers: Record<string, string> }): Promise<void>;
  stopSession(input: { threadId: ThreadId }): Promise<void>;
  listSessions(): ReadonlyArray<ProviderSession>;
  hasSession(input: { threadId: ThreadId }): boolean;
  /** The process stopSession would end now. Undefined when it would end none, such as a server other chats share. */
  processId?(input: { threadId: ThreadId }): Promise<number | undefined>;
  readThread(input: { threadId: ThreadId }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }>;
  rollbackThread(input: {
    threadId: ThreadId;
    numTurns: number;
  }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }>;
  stopAll(): Promise<void>;
  subscribe(listener: (event: ProviderEvent) => void): () => void;
  /**
   * The model a session runs now and the reasoning levels it takes, for agents that only say so once a session
   * runs (ACP). Both can change when a turn switches models.
   */
  reasoningState?(input: { threadId: ThreadId }): ReasoningState | undefined;
}

export class ProviderServiceError extends Error {
  constructor(
    readonly code:
      | "provider_missing"
      | "session_missing"
      | "session_exists"
      | "unsupported"
      | "request_failed"
      /** The agent no longer waits for this answer, so trying again cannot help. */
      | "request_gone"
      | "not_running"
      | "cli_missing",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderServiceError";
  }
}

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderKind, ProviderAdapter>();

  constructor(adapters: readonly ProviderAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.provider, adapter);
  }

  unregister(provider: ProviderKind): ProviderAdapter | undefined {
    const existing = this.adapters.get(provider);
    if (existing) this.adapters.delete(provider);
    return existing;
  }

  get(provider: ProviderKind): ProviderAdapter | undefined {
    return this.adapters.get(provider);
  }

  list(): ReadonlyArray<ProviderAdapter> {
    return [...this.adapters.values()];
  }
}

const DISCOVERY_TTL_MS = 20_000;

const GROK_CLI_SESSION = "grok-cli:";

export class ProviderService {
  private readonly sessions = new Map<string, ProviderAdapter>();
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly adapterUnsubscribers = new Map<ProviderKind, () => void>();
  private discoveryCache: { at: number; value: readonly ProviderDiscovery[] } | undefined;
  /** Discovery spawns every installed CLI, so concurrent callers share one run. */
  private discoveryInFlight: Promise<readonly ProviderDiscovery[]> | undefined;
  /** Threads running on the agent's usual login. Only their failures say something about that login. */
  private readonly usualLogin = new Set<string>();
  /** Questions under way, by a thread id only this service knows. Their events never reach the chats. */
  private readonly questions = new Map<string, (event: ProviderEvent) => void>();
  private readonly grokBuildAccounts = new Map<ThreadId, string | undefined>();
  /** When each session's agent ran its first command. */
  private readonly firstCommands = new Map<ThreadId, number>();
  /** Account failures from runs, shown with each agent until a run succeeds or the login changes. */
  readonly runProblems = new RunProblems();

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly cliProbe: CliProbe = createDefaultCliProbe(),
    /** Levels agents reported in earlier sessions, so a new chat can offer them before its first message. */
    private readonly reasoningMemory: ReasoningMemory = new ReasoningMemory(),
  ) {
    for (const adapter of registry.list()) {
      this.attachAdapter(adapter);
    }
  }

  private attachAdapter(adapter: ProviderAdapter): void {
    this.adapterUnsubscribers.get(adapter.provider)?.();
    this.adapterUnsubscribers.set(
      adapter.provider,
      adapter.subscribe((event) => this.onAdapterEvent(adapter, event)),
    );
  }

  registerAdapter(adapter: ProviderAdapter): void {
    const previous = this.registry.get(adapter.provider);
    if (previous && previous !== adapter) {
      this.closeAdapterSessions(previous, `${adapter.provider} configuration was updated.`);
    }
    this.registry.register(adapter);
    this.attachAdapter(adapter);
    this.discoveryCache = undefined;
  }

  async unregisterAdapter(provider: ProviderKind): Promise<void> {
    this.adapterUnsubscribers.get(provider)?.();
    this.adapterUnsubscribers.delete(provider);
    const removed = this.registry.unregister(provider);
    if (removed) {
      await this.closeAdapterSessionsAsync(removed, `${provider} was removed.`);
    }
    this.discoveryCache = undefined;
  }

  private closeAdapterSessions(adapter: ProviderAdapter, reason: string): void {
    const closedThreads: ThreadId[] = [];
    for (const [threadId, active] of this.sessions) {
      if (active === adapter) {
        this.sessions.delete(threadId);
        this.grokBuildAccounts.delete(threadId as ThreadId);
        closedThreads.push(threadId as ThreadId);
      }
    }
    this.adapterUnsubscribers.get(adapter.provider)?.();
    void adapter.stopAll().catch(() => undefined);
    for (const threadId of closedThreads) {
      this.emit({ type: "session.closed", threadId, intentional: true, reason });
    }
  }

  private async closeAdapterSessionsAsync(adapter: ProviderAdapter, reason: string): Promise<void> {
    const closedThreads: ThreadId[] = [];
    for (const [threadId, active] of this.sessions) {
      if (active === adapter) {
        this.sessions.delete(threadId);
        this.grokBuildAccounts.delete(threadId as ThreadId);
        closedThreads.push(threadId as ThreadId);
      }
    }
    await adapter.stopAll().catch(() => undefined);
    for (const threadId of closedThreads) {
      this.emit({ type: "session.closed", threadId, intentional: true, reason });
    }
  }

  /** `refresh` skips the cache, for example right after the person installed an agent. */
  async discoverProviders(refresh = false): Promise<readonly ProviderDiscovery[]> {
    if (refresh && !this.discoveryInFlight) {
      this.discoveryCache = undefined;
      forgetCachedCliModels();
    }
    const cached = this.discoveryCache;
    if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS)
      return this.reasoningMemory.apply(this.runProblems.apply(cached.value));
    this.discoveryInFlight ??= discoverCliProviders(this.cliProbe)
      .then((value) => {
        this.discoveryCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        this.discoveryInFlight = undefined;
      });
    return this.reasoningMemory.apply(this.runProblems.apply(await this.discoveryInFlight));
  }

  /** The agents as last found, however long ago. Looking again takes seconds, which a message should not wait for. */
  async knownProviders(): Promise<readonly ProviderDiscovery[]> {
    const known = this.discoveryCache?.value;
    return known?.some((entry) => entry.status === "found") ? known : this.discoverProviders(true);
  }

  /**
   * What the thread's session says about reasoning now, remembered for later chats on the same agent. Undefined
   * for agents that do not report it this way.
   */
  liveReasoning(threadId: string): { provider: ProviderKind; state: ReasoningState } | undefined {
    const adapter = this.sessions.get(threadId);
    const state = adapter?.reasoningState?.({ threadId: ThreadId.parse(threadId) });
    if (!adapter || !state) return undefined;
    const provider = this.sessionProvider(adapter, ThreadId.parse(threadId));
    this.reasoningMemory.learn(provider, state);
    return { provider, state };
  }

  /** Called when an agent's recorded run problem appears or goes away, so clients can be told. */
  onProvidersChanged(listener: () => void): () => void {
    const unsubscribeProblems = this.runProblems.subscribe(listener);
    const unsubscribeMemory = this.reasoningMemory.subscribe(listener);
    return () => {
      unsubscribeProblems();
      unsubscribeMemory();
    };
  }

  private recordProblem(provider: ProviderKind, threadId: string | undefined, message: string | undefined): void {
    if (threadId === undefined || !this.usualLogin.has(threadId)) return;
    const login = this.discoveryCache?.value.find((entry) => entry.provider === provider);
    this.runProblems.record(
      provider as ListedProviderKind,
      message,
      login?.status === "found" ? login.login : undefined,
    );
  }

  private sessionProvider(adapter: ProviderAdapter, id?: ThreadId): ProviderKind {
    return adapter.provider === "grok" && id && this.grokBuildAccounts.has(id) ? "cursor-agent" : adapter.provider;
  }

  private publicSession(session: ProviderSession): ProviderSession {
    if (session.provider !== "grok" || !this.grokBuildAccounts.has(session.threadId)) return session;
    return {
      ...session,
      provider: "cursor-agent",
      ...(session.providerSessionId ? { providerSessionId: GROK_CLI_SESSION + session.providerSessionId } : {}),
    };
  }

  async startSession(input: ProviderSessionStart & { provider: ProviderKind }): Promise<ProviderSession> {
    const current = this.sessions.get(input.threadId);
    if (current?.hasSession({ threadId: input.threadId }))
      throw new ProviderServiceError("session_exists", `Session already exists: ${input.threadId}`);
    this.sessions.delete(input.threadId);
    this.grokBuildAccounts.delete(input.threadId);
    this.firstCommands.delete(input.threadId);
    // Resuming must use the original backend even if a different login now takes priority.
    let useCli = false;
    if (input.provider === "cursor-agent" && !input.account && this.cliProbe.grokBuild) {
      if (input.resumeSessionId) useCli = input.resumeSessionId.startsWith(GROK_CLI_SESSION);
      else {
        const entry = (await this.discoverProviders()).find((item) => item.provider === "cursor-agent");
        useCli = entry?.status === "found" && entry.grokCli === true;
      }
    }
    const adapter = this.registry.get(useCli ? "grok" : input.provider);
    if (!adapter) throw new ProviderServiceError("provider_missing", `Provider is not available: ${input.provider}`);
    // A small model that refuses a question says nothing about the login, so questions never report one broken.
    if (input.account || this.questions.has(input.threadId)) this.usualLogin.delete(input.threadId);
    else this.usualLogin.add(input.threadId);
    try {
      const session = await adapter.startSession(
        useCli && input.resumeSessionId
          ? { ...input, resumeSessionId: input.resumeSessionId.slice(GROK_CLI_SESSION.length) }
          : input,
      );
      if (this.registry.get(useCli ? "grok" : input.provider) !== adapter) {
        await adapter.stopSession({ threadId: input.threadId }).catch(() => undefined);
        throw new ProviderServiceError("provider_missing", `Provider changed while starting: ${input.provider}`);
      }
      this.sessions.set(input.threadId, adapter);
      if (input.provider === "cursor-agent") this.grokBuildAccounts.set(input.threadId, input.account?.accountId);
      this.liveReasoning(input.threadId);
      return this.publicSession(session);
    } catch (error) {
      this.recordProblem(input.provider, input.threadId, error instanceof Error ? error.message : undefined);
      const missing = missingCliError(error);
      if (missing) throw new ProviderServiceError("cli_missing", missing.message, { cause: error });
      const detail =
        error instanceof Error && error.message.trim()
          ? ` ${withSignInHint(input.provider, error.message.trim())}`
          : "";
      throw new ProviderServiceError("request_failed", `Provider session failed to start.${detail}`, { cause: error });
    }
  }

  async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
    const adapter = this.adapterFor(input.threadId);
    try {
      return await adapter.sendTurn(input);
    } catch (error) {
      this.recordProblem(
        this.sessionProvider(adapter, input.threadId),
        input.threadId,
        error instanceof Error ? error.message : undefined,
      );
      throw error;
    }
  }

  /**
   * Asks an agent one thing in a session of its own and resolves with its reply. It may only answer: reaching for a
   * tool or asking the person something fails the question.
   */
  async ask(question: ProviderQuestion): Promise<string> {
    const threadId = ThreadId.parse(randomUUID());
    const { provider, cwd, text, model, reasoningEffort, account, timeoutMs } = question;
    let said = "";
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = new Promise<string>((resolve, reject) => {
      const usedTool = () => reject(new Error("The agent tried to use a tool instead of answering."));
      timer = setTimeout(() => reject(new Error("The agent took too long to answer.")), timeoutMs);
      this.questions.set(threadId, (event) => {
        switch (event.type) {
          case "assistant.delta":
            said += event.text;
            return;
          case "turn.completed":
            if (event.status === "completed" && !event.errorMessage && said.trim()) resolve(said);
            else reject(new Error(event.errorMessage ?? "The agent ended without an answer."));
            return;
          case "provider.error":
            return reject(new Error(event.message));
          case "session.closed":
            return reject(new Error(event.reason));
          case "approval.requested":
            void this.respondToRequest({
              threadId,
              requestId: event.requestId,
              decision: { approved: false },
            }).catch(() => undefined);
            return usedTool();
          case "activity":
          case "user-input.requested":
            return usedTool();
        }
      });
    });
    const started = this.startSession({
      threadId,
      provider,
      cwd,
      permissionMode: "read-only",
      unattended: true,
      judging: true,
      ephemeral: true,
      ...(model ? { model } : {}),
      ...(account ? { account } : {}),
    });
    const sent = started.then(async () => {
      if (over) return;
      await this.sendTurn({
        threadId,
        text,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    });
    try {
      return await Promise.race([answer, sent.then(() => answer)]);
    } finally {
      over = true;
      clearTimeout(timer);
      // A start that outlives the question is stopped once it is through, and its events stay private until then.
      void started
        .then(() => this.stopSession({ threadId }))
        .catch(() => undefined)
        .finally(() => this.questions.delete(threadId));
    }
  }

  async interruptTurn(input: { threadId: ThreadId; turnId?: string }): Promise<void> {
    await this.adapterFor(input.threadId).interruptTurn(input);
  }

  async readSubAgent(
    provider: ProviderKind,
    input: { agentThreadId: string; account?: ProviderAccount },
  ): Promise<readonly unknown[]> {
    return (await this.registry.get(provider)?.readSubAgent?.(input)) ?? [];
  }

  async stopSubAgent(input: { threadId: ThreadId; activityId: string }): Promise<void> {
    if (!this.sessions.has(input.threadId))
      throw new ProviderServiceError("session_missing", "This sub-agent is not running anymore.");
    const adapter = this.adapterFor(input.threadId);
    if (!adapter.stopSubAgent)
      throw new ProviderServiceError("unsupported", "This agent cannot stop one sub-agent. Stop the agent instead.");
    await adapter.stopSubAgent(input);
  }

  async steerTurn(input: ProviderSteerInput): Promise<void> {
    const adapter = this.adapterFor(input.threadId);
    if (!adapter.steerTurn)
      throw new ProviderServiceError("unsupported", `${adapter.provider} cannot add a message to a running turn.`);
    await adapter.steerTurn(input);
  }

  async respondToRequest(input: { threadId: ThreadId; requestId: string; decision: unknown }): Promise<void> {
    await this.adapterFor(input.threadId).respondToRequest(input);
  }

  async respondToUserInput(input: {
    threadId: ThreadId;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<void> {
    await this.adapterFor(input.threadId).respondToUserInput(input);
  }

  async stopSession(input: { threadId: ThreadId }): Promise<void> {
    const adapter = this.adapterFor(input.threadId);
    try {
      await adapter.stopSession(input);
    } finally {
      this.sessions.delete(input.threadId);
      this.grokBuildAccounts.delete(input.threadId);
      this.firstCommands.delete(input.threadId);
    }
  }

  async stopGrokBuildAccount(accountId: string | undefined): Promise<void> {
    for (const [threadId, id] of this.grokBuildAccounts) {
      if (accountId === id && this.sessions.get(threadId)?.provider === "cursor-agent") {
        await this.stopSession({ threadId });
        this.emit({ type: "session.closed", threadId, intentional: true, reason: "The Grok Build account changed." });
      }
    }
  }

  listSessions(): ReadonlyArray<ProviderSession> {
    return this.registry
      .list()
      .flatMap((adapter) => adapter.listSessions().map((session) => this.publicSession(session)));
  }

  hasSession(threadId: ThreadId): boolean {
    return this.sessions.has(threadId) || this.registry.list().some((adapter) => adapter.hasSession({ threadId }));
  }

  /** The process that stopping this chat would end. */
  async agentProcess(threadId: ThreadId): Promise<AgentProcess | undefined> {
    const pid = await this.sessions.get(threadId)?.processId?.({ threadId });
    return pid === undefined ? undefined : { pid, firstCommandAt: this.firstCommands.get(threadId) };
  }

  getCapabilities(provider: ProviderKind, threadId?: string): ProviderCapabilities {
    const adapter = (threadId ? this.sessions.get(threadId) : undefined) ?? this.registry.get(provider);
    if (!adapter) throw new ProviderServiceError("provider_missing", `Provider is not available: ${provider}`);
    return adapter.capabilities;
  }

  async readThread(input: { threadId: ThreadId }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }> {
    return this.adapterFor(input.threadId).readThread(input);
  }

  async rollbackThread(input: {
    threadId: ThreadId;
    numTurns: number;
  }): Promise<{ threadId: ThreadId; turns: ReadonlyArray<unknown> }> {
    const adapter = this.adapterFor(input.threadId);
    if (!adapter.capabilities.conversationRollback) {
      throw new ProviderServiceError(
        "unsupported",
        `Provider ${adapter.provider} does not support conversation rollback.`,
      );
    }
    return adapter.rollbackThread(input);
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.registry.list().map((adapter) => adapter.stopAll()));
    this.sessions.clear();
    this.grokBuildAccounts.clear();
  }

  subscribe(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    for (const unsubscribe of this.adapterUnsubscribers.values()) unsubscribe();
    this.adapterUnsubscribers.clear();
    this.listeners.clear();
  }

  private adapterFor(threadId: ThreadId): ProviderAdapter {
    const adapter =
      this.sessions.get(threadId) ?? this.registry.list().find((candidate) => candidate.hasSession({ threadId }));
    if (!adapter) throw new ProviderServiceError("session_missing", `Provider session does not exist: ${threadId}`);
    return adapter;
  }

  private onAdapterEvent(adapter: ProviderAdapter, event: ProviderEvent): void {
    const provider = this.sessionProvider(adapter, event.threadId);
    // Adapters forget a session whose process ended before they report it. A close that arrives after a
    // new session already started for the thread belongs to the old process and leaves the new one alone.
    if (
      event.type === "session.closed" &&
      this.sessions.get(event.threadId) === adapter &&
      !adapter.hasSession({ threadId: event.threadId })
    ) {
      this.sessions.delete(event.threadId);
      this.grokBuildAccounts.delete(event.threadId);
    }
    if (event.type === "activity" && event.activity.kind === "command" && !this.firstCommands.has(event.threadId)) {
      // An agent that reports a command only once it is done does not say when it began.
      this.firstCommands.set(event.threadId, event.activity.status === "running" ? Date.now() : 0);
    }
    if (event.type === "provider.error") this.recordProblem(provider, event.threadId, event.message);
    else if (event.type === "session.closed") this.recordProblem(provider, event.threadId, event.reason);
    else if (event.type === "turn.completed" && event.errorMessage)
      this.recordProblem(provider, event.threadId, event.errorMessage);
    else if (event.type === "turn.completed" && event.status === "completed" && this.usualLogin.has(event.threadId)) {
      // A turn that went through shows the login works, whatever an earlier run said.
      this.runProblems.clear(provider as ListedProviderKind);
    }
    this.emit(withSignInStep(adapter.provider, event));
  }

  private emit(event: ProviderEvent): void {
    const question = event.threadId ? this.questions.get(event.threadId) : undefined;
    if (question) {
      question(event);
      return;
    }
    for (const listener of this.listeners) listener(event);
  }
}

/** A signed-out error in the chat ends with how to sign in again, and a content-filter refusal with what to try. */
function withSignInStep(provider: ProviderKind, event: ProviderEvent): ProviderEvent {
  const hinted = (message: string) => withRefusalHint(withSignInHint(provider, message));
  if (event.type === "provider.error") return { ...event, message: hinted(event.message) };
  if (event.type === "turn.completed" && event.errorMessage)
    return { ...event, errorMessage: hinted(event.errorMessage) };
  return event;
}

function missingCliError(error: unknown): Error | undefined {
  if (!(error instanceof Error)) return undefined;
  if (!("code" in error) || error.code !== "cli_missing") return undefined;
  return error;
}
