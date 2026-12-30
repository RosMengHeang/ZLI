import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";

import { compactUsage, growth, type ProviderUsage, spawnCli } from "@zli-v2/shared";

import {
  type ClaudePermissionMode,
  claudeSessionArgs,
  decodeClaudeLine,
  encodeClaudeMessage,
  MAX_CLAUDE_LINE_CHARS,
} from "./protocol.js";
import {
  allowToolRequest,
  type ClaudeResultUsage,
  classifyClaudeMessage,
  claudeCacheRequest,
  claudeCompactedTokens,
  claudeContextTokens,
  claudeThinking,
  claudeToolBlocks,
  claudeUsageLimit,
  denyToolRequest,
  initializeRequest,
  interruptRequest,
  setEffortRequest,
  setFastModeRequest,
  setModelRequest,
  stopTaskRequest,
  unsupportedControlResponse,
  userTurnMessage,
} from "./schema.js";

const SESSION_INIT_TIMEOUT_MS = 20_000;
const STOP_AGENT_TIMEOUT_MS = 10_000;

export type ClaudeProviderEvent =
  | { type: "turn.started"; providerTurnId: string }
  | { type: "assistant.delta"; providerTurnId: string; text: string }
  | { type: "turn.completed"; providerTurnId: string; status: string }
  /** usageLimit is set when the plan's usage limit stopped the turn; resetsAt is when it lifts, if Claude said. */
  | { type: "turn.failed"; providerTurnId: string; message: string; usageLimit?: { resetsAt?: string } }
  | { type: "tool.updated"; providerTurnId: string; tool: ClaudeToolUpdate }
  /** Thinking for one block. The first delta of a block may be empty; it marks the start. */
  | { type: "reasoning.delta"; providerTurnId: string; reasoningId: string; text: string }
  /** text is the whole block, sent only when it was not streamed. */
  | { type: "reasoning.completed"; providerTurnId: string; reasoningId: string; text?: string }
  | { type: "usage.updated"; providerTurnId: string; usage: ProviderUsage }
  /** payload.subAgent names the sub-agent that asks, with the id of the call that started it when that is known. */
  | { type: "approval.requested"; requestId: string; payload: Record<string, unknown> }
  /** Claude asked the person something with AskUserQuestion. payload.questions holds each question and its choices. */
  | { type: "user-input.requested"; requestId: string; payload: Record<string, unknown> }
  /** Claude's guess at the person's next message. Only for a turn that completed with nothing sent since. */
  | { type: "prompt.suggested"; providerTurnId: string; text: string }
  | { type: "protocol.error"; message: string }
  /** The CLI reported a conversation id different from the one it started with. */
  | { type: "session.identified"; sessionId: string }
  | { type: "session.closed"; reason: string };

export type ClaudeToolUpdate = {
  callId: string;
  name: string;
  input?: Record<string, unknown>;
  status: "running" | "completed" | "failed";
  output?: string;
};

export type ClaudeTurnResult = { providerTurnId: string };
export type ClaudeTranscriptTurn = { providerTurnId: string; text: string; status: string };

export type ClaudePeer = {
  /** Undefined for a peer that is not a process. */
  readonly pid?: number | undefined;
  write(line: string): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): Promise<void>;
};

export type ClaudeChild = {
  readonly pid?: number | undefined;
  stdin: {
    write(data: string): boolean;
    readonly destroyed?: boolean;
    on(event: "error", listener: (error: Error) => void): void;
  };
  stdout: {
    setEncoding(encoding: "utf8"): void;
    on(event: "data", listener: (chunk: string | Buffer) => void): void;
  };
  stderr: {
    setEncoding(encoding: "utf8"): void;
    on(event: "data", listener: (chunk: string | Buffer) => void): void;
  };
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  kill(signal?: NodeJS.Signals): boolean;
};

export type ClaudeSpawnOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell: false;
  stdio: readonly ["pipe", "pipe", "pipe"];
  windowsHide: true;
};

/** The Agent call that started a sub-agent, which its row in the chat follows. */
export type ClaudeAgentCall = { turnId: string; callId: string; name: string; input?: Record<string, unknown> };

export type ClaudeCodeClientOptions = {
  cwd: string;
  command?: string;
  env?: NodeJS.ProcessEnv;
  peer?: ClaudePeer;
  spawnProcess?: (command: string, args: readonly string[], options: ClaudeSpawnOptions) => ClaudeChild;
  initTimeoutMs?: number;
  permissionMode?: ClaudePermissionMode;
  /** Tools that run without asking the person, by the name the agent gives them: ZLI's own trusted tools. */
  approveTool?: (name: string, mode: ClaudePermissionMode) => boolean;
  /** Nobody answers prompts as they come: see claudeSessionArgs. */
  unattended?: boolean;
  /** No tools, no MCP servers and no settings files: see claudeSessionArgs. */
  judging?: boolean;
  model?: string;
  /** Conversation id from an earlier process. The CLI continues it instead of starting a new one. */
  resumeSessionId?: string;
  /** An earlier conversation to start from a copy of, under a new id. The earlier one is not touched. */
  forkSessionId?: string;
  /** MCP config file (or JSON) passed as --mcp-config for this session. */
  mcpConfig?: string;
  /**
   * Finds a sub-agent an earlier process of this conversation started, by Claude's task id. A new process can wake
   * one without saying which call started it.
   */
  findAgent?: (taskId: string) => Promise<ClaudeAgentCall | undefined>;
  /** Replaces the clock used for prompt cache expiry. */
  now?: () => number;
  /** The session's display name, passed as --name. */
  name?: string;
  /** Passed as --autocompact. */
  autoCompactTokens?: number;
  /** Passed as --append-system-prompt-file. */
  appendSystemPromptFile?: string;
  /** ZLI's data folder, whose own files an unattended agent's file tools may not touch. */
  privateDir?: string;
  /**
   * Asks Claude to guess the person's next message after each turn. It goes in the initialize request, which an
   * older CLI reads past; the --prompt-suggestions flag would stop one from starting.
   */
  promptSuggestions?: boolean;
};

/** Finished sub-agents remembered, so one that is messaged again shows as working in its own row. */
const MAX_FINISHED_AGENTS = 100;

/** Finished turns a session keeps. ZLI stores every message itself, so a long chat need not be held twice. */
const MAX_TRANSCRIPT_TURNS = 20;

export class ClaudeProviderError extends Error {
  constructor(
    readonly code:
      | "cli_missing"
      | "invalid_response"
      | "request_failed"
      | "closed"
      | "unsupported"
      /** Claude no longer waits for this answer, so trying again cannot help. */
      | "request_gone"
      | "not_running",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ClaudeProviderError";
  }
}

type ActiveTurn = {
  id: string;
  text: string;
  sawPartial: boolean;
  sawText: boolean;
  tools: Map<string, { name: string; input?: Record<string, unknown> }>;
  contextTokens?: number;
  /** Thinking blocks streaming now, by content block index, and how many the turn has had. */
  thinking: Map<number, string>;
  thinkingCount: number;
  sawPartialThinking: boolean;
  /** Set while Claude refuses requests because the plan's usage limit is reached. */
  usageLimit?: { resetsAt?: string };
  /** Steers sent into this turn that no result has answered yet, by uuid. */
  steers: Set<string>;
  /** Claude ended its reply before reading a steer, so it answers the steer next and the turn waits for that. */
  heldForSteer?: true;
  /** Claude started this turn, not the person, as when a background sub-agent reports back. */
  own?: true;
};

const newTurn = (): ActiveTurn => ({
  id: randomUUID(),
  text: "",
  sawPartial: false,
  sawText: false,
  tools: new Map(),
  thinking: new Map(),
  thinkingCount: 0,
  sawPartialThinking: false,
  steers: new Set(),
});

type RunningAgent = { turnId: string; tool: ClaudeToolUpdate; taskId?: string; stopped?: true };

export class ClaudeCodeClient {
  private readonly listeners = new Set<(event: ClaudeProviderEvent) => void>();
  private readonly completed: ClaudeTranscriptTurn[] = [];
  private readonly unsubscribeMessage: () => void;
  private readonly unsubscribeClose: () => void;
  private currentSessionId: string;
  /** Set once the CLI answers initialize or prints its init record, whichever comes first. */
  private ready = false;
  private active: ActiveTurn | undefined;
  private initRequestId = "";
  private initFailure: Error | undefined;
  private initGate: { resolve: () => void; reject: (error: Error) => void } | undefined;
  private readonly pendingApprovals = new Map<
    string,
    { toolName: string; input: Record<string, unknown>; agentId?: string }
  >();
  /** AskUserQuestion calls waiting on the person, with each question's text by the id the card answers with. */
  private readonly pendingQuestions = new Map<
    string,
    { input: Record<string, unknown>; questions: ReadonlyMap<string, string>; agentId?: string }
  >();
  /** Tools the person allowed for the rest of this session. Claude Code does not remember them for us. */
  private readonly sessionAllowedTools = new Set<string>();
  private approveTool?: (name: string, mode: ClaudePermissionMode) => boolean;
  private staleResult = false;
  private readonly agents = new Map<string, RunningAgent>();
  /** Sub-agents that reported, by Claude's task id. A message from the main agent sets one working again. */
  private readonly finishedAgents = new Map<string, RunningAgent>();
  private findAgent: ClaudeCodeClientOptions["findAgent"];
  /** What Claude said about tasks findAgent is still looking up, and what those asked, by task id. */
  private readonly unknownTasks = new Map<string, unknown[]>();
  private readonly pendingStops = new Map<string, (failure?: string) => void>();
  /** The completed turn a suggestion would follow. Cleared by the next turn. */
  private suggestAfter: string | undefined;
  /** Background work still running. Claude carries on by itself when it ends, so nothing is suggested before then. */
  private backgroundTasks = 0;
  /** Claude reports cost as a running session total, so each turn's cost is the change since the last result. */
  private sessionCostUsd: number | undefined;
  /** Undefined is the model's own default, which is how every session starts. */
  private effort: string | undefined;
  /** Fast mode as last set on the session. It starts off. */
  private fast = false;
  private closed = false;
  private now: () => number = Date.now;
  /** How long a cache write lasts in this session, from the last request that wrote one. A request that only reads keeps the same tier. */
  private cacheTtlMs: number | undefined;
  /** When the latest main-conversation request started. Each request restarts the cache's lifetime. */
  private lastRequestAt: number | undefined;

  private constructor(
    private readonly peer: ClaudePeer,
    private readonly command: string,
    private readonly permissionMode: ClaudePermissionMode,
    private model: string | undefined,
    sessionId: string,
  ) {
    this.currentSessionId = sessionId;
    this.unsubscribeMessage = peer.onMessage((message) => this.handleMessage(message));
    this.unsubscribeClose = peer.onClose((error) => this.onPeerClose(error));
  }

  static async start(options: ClaudeCodeClientOptions): Promise<ClaudeCodeClient> {
    const command = options.command ?? "claude";
    // A fork gets a new id of its own; a resume keeps the conversation's.
    const sessionId = (options.forkSessionId?.trim() ? undefined : options.resumeSessionId?.trim()) || randomUUID();
    const peer = options.peer ?? spawnClaudePeer(options, command, sessionId);
    const client = new ClaudeCodeClient(
      peer,
      command,
      options.permissionMode ?? "full-access",
      options.model?.trim() || undefined,
      sessionId,
    );
    if (options.now) client.now = options.now;
    if (options.approveTool) client.approveTool = options.approveTool;
    client.findAgent = options.findAgent;
    try {
      client.sendInitialize(options.promptSuggestions === true);
      await client.waitForInit(options.initTimeoutMs ?? SESSION_INIT_TIMEOUT_MS);
      return client;
    } catch (error) {
      const startup = client.initFailure ?? error;
      await client.close();
      throw startup;
    }
  }

  subscribe(listener: (event: ClaudeProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The CLI's conversation id, which a later process can resume. */
  get sessionId(): string {
    return this.currentSessionId;
  }

  transcript(): readonly ClaudeTranscriptTurn[] {
    return this.completed;
  }

  async sendTurn(input: {
    text: string;
    model?: string;
    reasoningEffort?: string;
    /** Fast mode for this turn and the ones after it, until a turn says otherwise. */
    fast?: boolean;
  }): Promise<ClaudeTurnResult> {
    this.assertOpen();
    const sessionId = this.currentSessionId;
    if (!this.ready) throw new ClaudeProviderError("request_failed", "Claude Code session is not started.");
    if (this.active?.own) {
      // The message crossed with a turn Claude had just started, so it joins that one instead of failing.
      const providerTurnId = this.active.id;
      await this.steerTurn(providerTurnId, input.text);
      return { providerTurnId };
    }
    if (this.active) throw new ClaudeProviderError("request_failed", "Claude Code already has a turn in progress.");
    const model = input.model?.trim();
    const effort = input.reasoningEffort?.trim() || undefined;
    this.active = newTurn();
    const providerTurnId = this.active.id;
    try {
      // The session keeps its model across turns, so only a different one needs a switch.
      if (model && model !== this.model) {
        this.write(setModelRequest(`set_model_${randomUUID()}`, model));
        this.model = model;
      }
      // The level also stays across turns. A turn without one goes back to the default.
      if (effort !== this.effort) {
        this.write(setEffortRequest(`set_effort_${randomUUID()}`, effort ?? null));
        this.effort = effort;
      }
      const fast = input.fast === true;
      if (fast !== this.fast) {
        this.write(setFastModeRequest(`set_fast_${randomUUID()}`, fast));
        this.fast = fast;
      }
      this.write(userTurnMessage(input.text, sessionId));
    } catch (error) {
      this.active = undefined;
      throw error;
    }
    this.suggestAfter = undefined;
    this.emit({ type: "turn.started", providerTurnId });
    return { providerTurnId };
  }

  /** Adds a message to the running turn. Claude reads it between tool calls and answers it in this turn. */
  async steerTurn(providerTurnId: string, text: string): Promise<void> {
    this.assertOpen();
    if (!this.active || this.active.id !== providerTurnId) {
      throw new ClaudeProviderError("request_failed", "Claude Code turn is no longer running.");
    }
    const uuid = randomUUID();
    this.active.steers.add(uuid);
    try {
      this.write(userTurnMessage(text, this.currentSessionId, { uuid }));
    } catch (error) {
      this.active.steers.delete(uuid);
      throw error;
    }
  }

  async interruptTurn(providerTurnId?: string): Promise<void> {
    this.assertOpen();
    if (!this.active) return;
    if (providerTurnId && providerTurnId !== this.active.id) {
      throw new ClaudeProviderError("request_failed", "Claude Code turn does not match the active turn.");
    }
    this.write(interruptRequest(`interrupt_${randomUUID()}`));
    // Claude still sends the stopped turn's result, after the turn has ended here. The next result is that one.
    this.staleResult = true;
    this.finishTurn("interrupted");
  }

  /** Ends one running sub-agent, by the id of the call that started it. */
  async stopAgent(callId: string): Promise<void> {
    this.assertOpen();
    const agent = this.agents.get(callId);
    if (!agent) throw new ClaudeProviderError("not_running", "This sub-agent is not running anymore.");
    if (!agent.taskId)
      throw new ClaudeProviderError("request_failed", "This sub-agent is still starting. Try again in a moment.");
    const requestId = `stop_task_${randomUUID()}`;
    agent.stopped = true;
    const failure = await new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => settle("Claude Code did not answer."), STOP_AGENT_TIMEOUT_MS);
      const settle = (message?: string) => {
        clearTimeout(timer);
        this.pendingStops.delete(requestId);
        resolve(message);
      };
      this.pendingStops.set(requestId, settle);
      try {
        this.write(stopTaskRequest(requestId, agent.taskId as string));
      } catch (error) {
        settle(error instanceof Error ? error.message : String(error));
      }
    });
    if (failure === undefined) return;
    delete agent.stopped;
    throw new ClaudeProviderError("request_failed", `The sub-agent was not stopped. ${failure}`);
  }

  /**
   * Answers a can_use_tool request raised while the session runs supervised. forSession also
   * allows later calls of the same tool without asking.
   */
  async respondToApproval(requestId: string, allow: boolean, options: { forSession?: boolean } = {}): Promise<void> {
    this.assertOpen();
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) throw new ClaudeProviderError("request_gone", `Claude Code approval request not found: ${requestId}`);
    this.write(
      allow
        ? allowToolRequest(requestId, pending.input)
        : denyToolRequest(requestId, "The user declined this tool call."),
    );
    this.pendingApprovals.delete(requestId);
    if (allow && options.forSession) this.sessionAllowedTools.add(pending.toolName);
  }

  /** Answers an AskUserQuestion call. Answers are by question id; Claude reads them by the question's text. */
  async respondToQuestions(requestId: string, answers: Readonly<Record<string, string>>): Promise<void> {
    this.assertOpen();
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) throw new ClaudeProviderError("request_gone", `Claude Code question not found: ${requestId}`);
    const byText: Record<string, string> = {};
    for (const [id, question] of pending.questions) {
      const answer = answers[id]?.trim();
      if (answer) byText[question] = answer;
    }
    this.write(allowToolRequest(requestId, { ...pending.input, answers: byText }));
    this.pendingQuestions.delete(requestId);
  }

  /** The process that close() ends. */
  get processId(): number | undefined {
    return this.peer.pid;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.failAgents("Claude Code session closed.");
    this.closed = true;
    this.unsubscribeMessage();
    this.unsubscribeClose();
    await this.peer.close();
  }

  private sendInitialize(promptSuggestions: boolean): void {
    this.initRequestId = `init_${randomUUID()}`;
    this.write(initializeRequest(this.initRequestId, { promptSuggestions }));
  }

  private waitForInit(timeoutMs: number): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.initFailure) return Promise.reject(this.initFailure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failInit(new ClaudeProviderError("request_failed", "Claude Code CLI did not start a session."));
      }, timeoutMs);
      this.initGate = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== "object") {
      this.emit({ type: "protocol.error", message: "Malformed Claude Code message." });
      return;
    }
    this.handleAgentEvent(raw as Record<string, unknown>);
    this.handleToolBlocks(raw);
    this.handleThinking(raw);
    const contextTokens = claudeContextTokens(raw);
    if (contextTokens !== undefined && this.active) this.active.contextTokens = contextTokens;
    // After a compaction the turn's context is what the summary left, not the last request's prompt.
    const compacted = claudeCompactedTokens(raw);
    if (compacted !== undefined && this.active) this.active.contextTokens = compacted;
    const cacheRequest = claudeCacheRequest(raw);
    if (cacheRequest) {
      this.lastRequestAt = this.now();
      if (cacheRequest.ttlMs !== undefined) this.cacheTtlMs = cacheRequest.ttlMs;
      // Claude goes on by itself when background work ends. What is still streaming after a Stop is not that.
      if (this.ready && !this.active && !this.staleResult) {
        this.active = { ...newTurn(), own: true };
        this.suggestAfter = undefined;
        this.emit({ type: "turn.started", providerTurnId: this.active.id });
      }
    }
    const limit = claudeUsageLimit(raw);
    if (limit && this.active) {
      if (limit.state === "blocked")
        this.active.usageLimit = { ...this.active.usageLimit, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) };
      else delete this.active.usageLimit;
    }
    const message = classifyClaudeMessage(raw);
    switch (message.kind) {
      case "init":
        if (!this.ready) {
          this.currentSessionId = message.sessionId;
          this.resolveInit();
          return;
        }
        if (this.currentSessionId === message.sessionId) return;
        this.currentSessionId = message.sessionId;
        this.emit({ type: "session.identified", sessionId: message.sessionId });
        return;
      case "invalid":
        if (!this.ready && message.reason === "init") {
          this.failInit(
            new ClaudeProviderError("invalid_response", "Claude Code session init did not include a session id."),
          );
          return;
        }
        this.emit({ type: "protocol.error", message: "Malformed Claude Code message." });
        return;
      case "text":
        if (message.subagent) return;
        this.emitText(message.text, message.partial);
        return;
      case "result":
        this.onResult(message);
        return;
      case "prompt_state":
        this.onPromptState(message.promptId, message.state);
        return;
      case "background_tasks":
        this.backgroundTasks = message.running;
        return;
      case "prompt_suggestion": {
        const providerTurnId = this.suggestAfter;
        if (providerTurnId && !this.active && this.backgroundTasks === 0)
          this.emit({ type: "prompt.suggested", providerTurnId, text: message.text });
        return;
      }
      case "control_request": {
        const waiting = message.agentId ? this.unknownTasks.get(message.agentId) : undefined;
        if (waiting) waiting.push(raw);
        else this.answerControl(message);
        return;
      }
      case "control_response":
        if (message.requestId === this.initRequestId && !this.ready) {
          if (message.ok) this.resolveInit();
          else
            this.failInit(
              new ClaudeProviderError("request_failed", message.error ?? "Claude Code rejected session initialize."),
            );
          return;
        }
        if (this.pendingStops.has(message.requestId)) {
          this.pendingStops.get(message.requestId)?.(
            message.ok ? undefined : (message.error ?? "Claude Code refused."),
          );
          return;
        }
        if (!message.ok) {
          this.emit({
            type: "protocol.error",
            message: message.error ?? "Claude Code rejected a control request.",
          });
        }
        return;
      default:
        return;
    }
  }

  private onResult(message: {
    isError: boolean;
    text?: string;
    subtype?: string;
    usage?: ClaudeResultUsage;
    promptIds?: string[];
  }): void {
    // The result of a turn that was stopped arrives late; applied to the next turn, it would fail that one.
    if (this.staleResult) {
      this.staleResult = false;
      return;
    }
    if (!this.active) return;
    this.emitUsage(this.active, message.usage);
    for (const id of message.promptIds ?? []) this.active.steers.delete(id);
    // Claude finished its reply before it read a steer, so it answers the steer next, as a reply of its own
    // with its own result. The turn stays open for it. A CLI that reports no uuids cannot say, so it ends.
    if (!message.isError && !this.active.usageLimit && this.active.steers.size > 0 && message.promptIds?.length) {
      if (!this.active.sawText && message.text?.trim()) this.emitText(message.text, false);
      this.active.heldForSteer = true;
      this.active.sawText = false;
      this.active.sawPartial = false;
      return;
    }
    if (this.active.usageLimit) {
      const usageLimit = this.active.usageLimit;
      this.finishTurn("error", message.text?.trim() || "You've hit your usage limit.", usageLimit);
      return;
    }
    if (message.isError) {
      const detail =
        message.text?.trim() ||
        (message.subtype ? `Claude Code turn failed (${message.subtype}).` : "Claude Code turn failed.");
      this.finishTurn(message.subtype ?? "error", detail);
      return;
    }
    if (!this.active.sawText && message.text?.trim()) this.emitText(message.text, false);
    this.finishTurn("completed");
  }

  /** A steer Claude dropped unread no longer holds the turn open. */
  private onPromptState(promptId: string, state: string): void {
    const active = this.active;
    if (!active?.steers.has(promptId)) return;
    if (state !== "cancelled" && state !== "discarded" && state !== "refused") return;
    active.steers.delete(promptId);
    if (active.heldForSteer && active.steers.size === 0) this.finishTurn("completed");
  }

  private emitUsage(active: ActiveTurn, reported: ClaudeResultUsage | undefined): void {
    const costUsd = growth(reported?.totalCostUsd, this.sessionCostUsd);
    if (reported?.totalCostUsd !== undefined) this.sessionCostUsd = reported.totalCostUsd;
    const usage = compactUsage({
      inputTokens: reported?.inputTokens,
      cachedInputTokens: reported?.cachedInputTokens,
      outputTokens: reported?.outputTokens,
      costUsd,
      contextTokens: active.contextTokens,
      contextWindow: reported?.contextWindow,
      promptCacheExpiresAt:
        this.lastRequestAt !== undefined && this.cacheTtlMs !== undefined
          ? this.lastRequestAt + this.cacheTtlMs
          : undefined,
    });
    if (usage) this.emit({ type: "usage.updated", providerTurnId: active.id, usage });
  }

  private emitText(text: string, partial: boolean): void {
    if (!this.active || text.length === 0) return;
    if (partial && this.active.sawText && !this.active.sawPartial) return;
    if (!partial && this.active.sawPartial) return;
    if (partial) this.active.sawPartial = true;
    this.active.sawText = true;
    this.active.text += text;
    this.emit({ type: "assistant.delta", providerTurnId: this.active.id, text });
  }

  private finishTurn(status: string, errorMessage?: string, usageLimit?: { resetsAt?: string }): void {
    const active = this.active;
    if (!active) return;
    // An interrupted turn can end inside a thinking block, which then never gets its stop event.
    for (const reasoningId of active.thinking.values()) {
      this.emit({ type: "reasoning.completed", providerTurnId: active.id, reasoningId });
    }
    active.thinking.clear();
    if (status !== "completed") {
      for (const [id, agent] of this.agents) {
        if (agent.turnId !== active.id || !active.tools.has(id)) continue;
        this.agents.delete(id);
        this.emit({
          type: "tool.updated",
          providerTurnId: active.id,
          tool: { ...agent.tool, status: "failed", output: errorMessage ?? "Stopped" },
        });
      }
    }
    this.active = undefined;
    this.suggestAfter = status === "completed" && !errorMessage ? active.id : undefined;
    // A sub-agent in the background works on after the turn, so what it asked still waits for the person.
    this.forgetRequests((agentId) => agentId === undefined);
    if (this.completed.length >= MAX_TRANSCRIPT_TURNS) this.completed.shift();
    if (errorMessage) {
      this.completed.push({ providerTurnId: active.id, text: errorMessage, status });
      this.emit({
        type: "turn.failed",
        providerTurnId: active.id,
        message: errorMessage,
        ...(usageLimit ? { usageLimit } : {}),
      });
      return;
    }
    this.completed.push({ providerTurnId: active.id, text: active.text, status });
    this.emit({ type: "turn.completed", providerTurnId: active.id, status });
  }

  /**
   * Streamed thinking is reported as it arrives. The assistant record's copy of a block is only used
   * when nothing streamed, as when the CLI runs without partial messages.
   */
  private handleThinking(raw: unknown): void {
    const active = this.active;
    if (!active) return;
    for (const part of claudeThinking(raw)) {
      if (part.kind === "block") {
        if (active.sawPartialThinking) continue;
        active.thinkingCount += 1;
        this.emit({
          type: "reasoning.completed",
          providerTurnId: active.id,
          reasoningId: `${active.id}-thinking-${active.thinkingCount}`,
          text: part.text,
        });
        continue;
      }
      if (part.kind === "start") {
        active.sawPartialThinking = true;
        active.thinkingCount += 1;
        const reasoningId = `${active.id}-thinking-${active.thinkingCount}`;
        active.thinking.set(part.index, reasoningId);
        this.emit({ type: "reasoning.delta", providerTurnId: active.id, reasoningId, text: "" });
        continue;
      }
      const reasoningId = active.thinking.get(part.index);
      if (!reasoningId) continue;
      if (part.kind === "delta") {
        this.emit({ type: "reasoning.delta", providerTurnId: active.id, reasoningId, text: part.text });
        continue;
      }
      active.thinking.delete(part.index);
      this.emit({ type: "reasoning.completed", providerTurnId: active.id, reasoningId });
    }
  }

  private failAgents(output: string): void {
    for (const { turnId, tool } of this.agents.values()) {
      this.emit({ type: "tool.updated", providerTurnId: turnId, tool: { ...tool, status: "failed", output } });
    }
    this.agents.clear();
    for (const settle of [...this.pendingStops.values()]) settle();
  }

  private forgetRequests(gone: (agentId: string | undefined) => boolean): void {
    for (const pending of [this.pendingApprovals, this.pendingQuestions])
      for (const [requestId, { agentId }] of pending) if (gone(agentId)) pending.delete(requestId);
  }

  private subAgentPayload(agentId: string | undefined) {
    if (!agentId) return {};
    const call = [...this.agents.values()].find((agent) => agent.taskId === agentId)?.tool;
    const name = call?.input?.description;
    return {
      subAgent: {
        ...(call ? { callId: call.callId } : {}),
        name: typeof name === "string" && name.trim() ? name.trim() : "Sub-agent",
      },
    };
  }

  private agentFinished({ stopped: _stopped, ...agent }: RunningAgent): void {
    this.agents.delete(agent.tool.callId);
    if (!agent.taskId) return;
    this.forgetRequests((agentId) => agentId === agent.taskId);
    if (this.finishedAgents.size >= MAX_FINISHED_AGENTS)
      this.finishedAgents.delete(this.finishedAgents.keys().next().value as string);
    this.finishedAgents.set(agent.taskId, agent);
  }

  /** Claude names the call that sent the message here, not the one that started the sub-agent. */
  private resumeAgent(taskId: string): void {
    const agent = this.finishedAgents.get(taskId);
    if (!agent) {
      void this.recallAgent(taskId);
      return;
    }
    this.finishedAgents.delete(taskId);
    this.agents.set(agent.tool.callId, agent);
    this.emit({
      type: "tool.updated",
      providerTurnId: agent.turnId,
      tool: { ...agent.tool, status: "running", output: "Reading a new message" },
    });
  }

  /** A sub-agent from before this process started. It can ask or finish while it is looked up, so that waits. */
  private async recallAgent(taskId: string): Promise<void> {
    if (!this.findAgent || this.unknownTasks.has(taskId)) return;
    const waiting: unknown[] = [];
    this.unknownTasks.set(taskId, waiting);
    const call = await this.findAgent(taskId).catch(() => undefined);
    this.unknownTasks.delete(taskId);
    if (this.closed) return;
    if (call && !this.agents.has(call.callId)) {
      const { turnId, ...tool } = call;
      this.finishedAgents.set(taskId, { turnId, taskId, tool: { ...tool, status: "completed" } });
      this.resumeAgent(taskId);
    }
    // Claude waits for an answer to what was asked, also when nobody knows the sub-agent.
    for (const raw of waiting) {
      const message = classifyClaudeMessage(raw);
      if (message.kind === "control_request") this.answerControl(message);
      else if (call) this.handleAgentEvent(raw as Record<string, unknown>);
    }
  }

  private handleAgentEvent(frame: Record<string, unknown>): void {
    if (frame.type !== "system" || typeof frame.task_id !== "string") return;
    const waiting = this.unknownTasks.get(frame.task_id);
    if (waiting) {
      waiting.push(frame);
      return;
    }
    const agent =
      (typeof frame.tool_use_id === "string" ? this.agents.get(frame.tool_use_id) : undefined) ??
      [...this.agents.values()].find((entry) => entry.taskId === frame.task_id);
    if (!agent) {
      if (frame.subtype === "task_started") this.resumeAgent(frame.task_id);
      return;
    }
    if (frame.subtype === "task_started") {
      agent.taskId = frame.task_id;
      return;
    }
    const finished = frame.subtype === "task_notification";
    if (!finished && frame.subtype !== "task_progress") return;
    // It can finish its work before the stop reaches it.
    const stopped = agent.stopped && frame.status !== "completed";
    const output = !finished ? frame.description : stopped ? "Stopped" : frame.summary;
    if (finished) this.agentFinished({ ...agent, taskId: frame.task_id });
    this.emit({
      type: "tool.updated",
      providerTurnId: agent.turnId,
      tool: {
        ...agent.tool,
        status: !finished ? "running" : frame.status === "completed" ? "completed" : "failed",
        ...(typeof output === "string" ? { output } : {}),
      },
    });
  }

  private handleToolBlocks(raw: unknown): void {
    const active = this.active;
    for (const block of claudeToolBlocks(raw)) {
      if (block.kind === "use") {
        if (!active || this.agents.has(block.id)) continue;
        const tool = { name: block.name, ...(block.input ? { input: block.input } : {}) };
        active.tools.set(block.id, tool);
        if (block.name === "Agent" || block.name === "Task") {
          this.agents.set(block.id, { turnId: active.id, tool: { callId: block.id, ...tool, status: "running" } });
        }
        this.emit({
          type: "tool.updated",
          providerTurnId: active.id,
          tool: { callId: block.id, ...tool, status: "running" },
        });
        continue;
      }
      const pending = this.agents.get(block.toolUseId);
      const started = pending?.tool ?? active?.tools.get(block.toolUseId);
      const providerTurnId = pending?.turnId ?? active?.id;
      if (!providerTurnId) continue;
      if (!started && /^Async agent launched\b/i.test(block.output ?? "")) continue;
      active?.tools.delete(block.toolUseId);
      if (started?.name === "Agent" || started?.name === "Task") {
        const agent = pending;
        if (!agent) continue;
        const result = (raw as { tool_use_result?: { status?: unknown; agentId?: unknown } }).tool_use_result;
        if (
          !block.isError &&
          (result?.status === "async_launched" || /^Async agent launched\b/i.test(block.output ?? ""))
        ) {
          const id = result?.agentId ?? /agentId:\s*([\w-]+)/i.exec(block.output ?? "")?.[1];
          if (typeof id === "string") agent.taskId ??= id;
          continue;
        }
        this.agentFinished(typeof result?.agentId === "string" ? { ...agent, taskId: result.agentId } : agent);
      }
      this.emit({
        type: "tool.updated",
        providerTurnId,
        tool: {
          callId: block.toolUseId,
          name: started?.name ?? "Tool",
          ...(started?.input ? { input: started.input } : {}),
          status: block.isError ? "failed" : "completed",
          ...(block.output ? { output: block.output } : {}),
        },
      });
    }
  }

  private answerControl(message: {
    requestId: string;
    subtype: string;
    toolName?: string;
    input?: Record<string, unknown>;
    toolUseId?: string;
    agentId?: string;
  }): void {
    const { requestId, subtype, agentId } = message;
    try {
      if (subtype === "can_use_tool" && message.toolName === "AskUserQuestion") {
        this.askQuestions(requestId, message.input ?? {}, agentId);
        return;
      }
      if (subtype === "can_use_tool" && this.permissionMode !== "full-access") {
        const input = message.input ?? {};
        const toolName = message.toolName ?? "Tool";
        if (this.sessionAllowedTools.has(toolName) || this.approveTool?.(toolName, this.permissionMode)) {
          this.write(allowToolRequest(requestId, input));
          return;
        }
        this.pendingApprovals.set(requestId, { toolName, input, ...(agentId ? { agentId } : {}) });
        this.emit({
          type: "approval.requested",
          requestId,
          payload: {
            toolName,
            input,
            ...(message.toolUseId ? { toolUseId: message.toolUseId } : {}),
            ...this.subAgentPayload(agentId),
          },
        });
        return;
      }
      if (subtype === "can_use_tool") {
        // Full access: the prompt tool is on for questions, and anything else Claude still asks about runs.
        this.write(allowToolRequest(requestId, message.input ?? {}));
        return;
      }
      this.write(unsupportedControlResponse(requestId));
    } catch (error) {
      this.emit({
        type: "protocol.error",
        message: error instanceof Error ? error.message : "Claude Code control response failed.",
      });
    }
  }

  /** Shows Claude's questions as a question card. A call with no readable question is sent back unanswered. */
  private askQuestions(requestId: string, input: Record<string, unknown>, agentId?: string): void {
    const asked = Array.isArray(input.questions) ? input.questions : [];
    const questions = new Map<string, string>();
    const cards: Array<Record<string, unknown>> = [];
    asked.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return;
      const item = entry as Record<string, unknown>;
      const text = typeof item.question === "string" ? item.question.trim() : "";
      if (!text) return;
      const id = `q${index + 1}`;
      questions.set(id, text);
      const options = (Array.isArray(item.options) ? item.options : []).flatMap((option) => {
        const record = option && typeof option === "object" ? (option as Record<string, unknown>) : undefined;
        const label = typeof record?.label === "string" ? record.label : undefined;
        if (!label) return [];
        const description = typeof record?.description === "string" ? record.description : undefined;
        return [{ label, ...(description ? { description } : {}) }];
      });
      cards.push({
        id,
        question: text,
        ...(typeof item.header === "string" && item.header.trim() ? { header: item.header.trim() } : {}),
        options,
        // The person can always type an answer of their own, as Claude Code's own picker allows.
        isOther: true,
      });
    });
    if (cards.length === 0) {
      this.write(allowToolRequest(requestId, { ...input, answers: {} }));
      return;
    }
    this.pendingQuestions.set(requestId, { input, questions, ...(agentId ? { agentId } : {}) });
    this.emit({
      type: "user-input.requested",
      requestId,
      payload: { questions: cards, ...this.subAgentPayload(agentId) },
    });
  }

  private onPeerClose(error?: Error): void {
    if (!this.ready) {
      this.failInit(this.startupError(error));
      return;
    }
    if (this.closed) return;
    const reason = error?.message ?? "Claude Code process closed.";
    this.failAgents(reason);
    if (this.active) this.finishTurn("error", reason);
    this.closed = true;
    this.unsubscribeMessage();
    this.unsubscribeClose();
    this.emit({ type: "session.closed", reason });
  }

  private startupError(error: Error | undefined): ClaudeProviderError {
    if (errnoOf(error) === "ENOENT") {
      return new ClaudeProviderError("cli_missing", `Claude Code CLI was not found at ${this.command}.`, {
        cause: error,
      });
    }
    const detail = sanitizeDetail(error?.message ?? "");
    const message = detail
      ? `Claude Code CLI exited before the session started: ${detail}`
      : "Claude Code CLI exited before the session started.";
    return error
      ? new ClaudeProviderError("request_failed", message, { cause: error })
      : new ClaudeProviderError("request_failed", message);
  }

  private failInit(error: Error): void {
    if (this.ready || this.initFailure) return;
    this.initFailure = error;
    const gate = this.initGate;
    this.initGate = undefined;
    gate?.reject(error);
  }

  private resolveInit(): void {
    if (this.ready || this.initFailure) return;
    this.ready = true;
    const gate = this.initGate;
    this.initGate = undefined;
    gate?.resolve();
  }

  private assertOpen(): void {
    if (this.closed) throw new ClaudeProviderError("closed", "Claude Code session is closed.");
  }

  private write(message: unknown): void {
    if (this.closed) throw new ClaudeProviderError("closed", "Claude Code session is closed.");
    this.peer.write(encodeClaudeMessage(message));
  }

  private emit(event: ClaudeProviderEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A listener cannot take down the CLI transport.
      }
    }
  }
}

function spawnClaudePeer(options: ClaudeCodeClientOptions, command: string, sessionId: string): ClaudePeer {
  if (!options.spawnProcess) {
    assertWorktree(options.cwd);
    if (isPathCommand(command)) assertClaudeBinary(command);
  }
  if (!command.trim()) {
    throw new ClaudeProviderError("cli_missing", "Claude Code CLI was not found.");
  }
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const args = claudeSessionArgs({
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    ...(options.unattended ? { unattended: true } : {}),
    ...(options.judging ? { judging: true } : {}),
    ...(options.model?.trim() ? { model: options.model.trim() } : {}),
    ...(options.forkSessionId?.trim()
      ? { forkSessionId: options.forkSessionId.trim(), sessionId }
      : options.resumeSessionId?.trim()
        ? { resumeSessionId: options.resumeSessionId.trim() }
        : { sessionId }),
    ...(options.mcpConfig ? { mcpConfig: options.mcpConfig } : {}),
    ...(options.name ? { name: options.name } : {}),
    ...(options.autoCompactTokens !== undefined ? { autoCompactTokens: options.autoCompactTokens } : {}),
    ...(options.appendSystemPromptFile ? { appendSystemPromptFile: options.appendSystemPromptFile } : {}),
    ...(options.privateDir ? { privateDir: options.privateDir } : {}),
  });
  const child = spawnProcess(command, args, {
    cwd: options.cwd,
    env: sessionEnv(options),
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return new JsonlClaudePeer(child);
}

function defaultSpawn(command: string, args: readonly string[], options: ClaudeSpawnOptions): ClaudeChild {
  const child = spawnCli(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!child.stdin || !child.stdout || !child.stderr) {
    child.kill();
    throw new ClaudeProviderError("request_failed", "Claude Code CLI did not provide stdio pipes.");
  }
  return child as ClaudeChild;
}

/** How Claude Code reports who started it. ZLI names itself rather than passing on another app's value. */
export const ZLI_CLAUDE_ENTRYPOINT = "zli";

/**
 * The entrypoint is set over the inherited one: a ZLI started from inside Claude Code inherits
 * `cli`, which would misreport these headless sessions as the interactive app. `options.env` and the
 * `env` block of the user's Claude settings, which the CLI applies after start, still win.
 * Tool search is on unless the user chose otherwise, so MCP tool definitions load when the agent
 * needs one instead of riding along on every request.
 * A resumed session's first request would otherwise go out before its MCP servers connect, and
 * Claude Code tells the agent they disconnected, which can cost a turn of it working around them.
 */
function sessionEnv(options: ClaudeCodeClientOptions): NodeJS.ProcessEnv {
  const resuming = Boolean(options.resumeSessionId?.trim() || options.forkSessionId?.trim());
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_CODE_ENTRYPOINT: ZLI_CLAUDE_ENTRYPOINT,
    ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH ?? "true",
    ...(resuming && process.env.MCP_CONNECTION_NONBLOCKING === undefined ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
    ...(options.env ?? {}),
    PWD: options.cwd,
  };
  delete env.CLAUDECODE;
  return env;
}

function assertWorktree(cwd: string): void {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(cwd);
  } catch (error) {
    const message =
      errnoOf(error) === "ENOENT"
        ? `Claude Code working directory does not exist: ${cwd}.`
        : `Claude Code working directory is not available: ${cwd}.`;
    if (error instanceof Error) throw new ClaudeProviderError("request_failed", message, { cause: error });
    throw new ClaudeProviderError("request_failed", message);
  }
  if (!stat.isDirectory()) {
    throw new ClaudeProviderError("request_failed", `Claude Code working directory is not a directory: ${cwd}.`);
  }
}

function assertClaudeBinary(command: string): void {
  try {
    accessSync(command, constants.X_OK);
  } catch (error) {
    if (errnoOf(error) === "ENOENT") {
      throw new ClaudeProviderError("cli_missing", `Claude Code CLI was not found at ${command}.`);
    }
    const message = `Claude Code CLI is not executable at ${command}.`;
    if (error instanceof Error) throw new ClaudeProviderError("request_failed", message, { cause: error });
    throw new ClaudeProviderError("request_failed", message);
  }
}

function isPathCommand(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function errnoOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function sanitizeDetail(value: string): string {
  return value.replace(/\s+/gu, " ").trim().slice(0, 180);
}

class JsonlClaudePeer implements ClaudePeer {
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly queued: unknown[] = [];
  private buffer = "";
  private stderr = "";
  private failError: Error | undefined;
  private isClosed = false;

  get pid(): number | undefined {
    return this.child.pid;
  }

  constructor(private readonly child: ClaudeChild) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.consume(chunk));
    child.stderr.on("data", (chunk) => {
      if (this.stderr.length < 500) this.stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    // EPIPE on a dead CLI is reported by the process error handler.
    child.stdin.on("error", () => undefined);
    child.once("error", (error) => this.fail(error));
    child.once("close", (code, signal) => this.fail(processExitError(code, signal, this.stderr)));
  }

  write(line: string): void {
    if (this.isClosed || this.child.stdin.destroyed) {
      throw new ClaudeProviderError("closed", "Claude Code session is closed.");
    }
    this.child.stdin.write(line);
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    const queued = this.queued.splice(0);
    for (const message of queued) listener(message);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    if (this.failError) listener(this.failError);
    return () => this.closeListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      this.child.kill();
    } catch (error) {
      if (errnoOf(error) !== "ESRCH") throw error;
    }
    this.fail(new Error("Claude Code session closed."));
  }

  private consume(chunk: string | Buffer): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    this.buffer += text;
    // Only the new part can end the line. Searching the whole buffer each time makes a long line's cost quadratic.
    if (!text.includes("\n")) {
      if (this.buffer.length <= MAX_CLAUDE_LINE_CHARS) return;
      this.buffer = "";
      this.deliver(undefined);
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const decoded = decodeClaudeLine(line);
      if (decoded.type === "invalid") this.deliver(undefined);
      else if (decoded.type === "message") this.deliver(decoded.value);
      newline = this.buffer.indexOf("\n");
    }
  }

  private deliver(message: unknown): void {
    if (this.messageListeners.size === 0) {
      this.queued.push(message);
      return;
    }
    for (const listener of this.messageListeners) listener(message);
  }

  private fail(error: Error): void {
    if (this.failError) return;
    this.failError = error;
    this.isClosed = true;
    for (const listener of this.closeListeners) listener(error);
  }
}

function processExitError(code: number | null, signal: NodeJS.Signals | null, stderr: string): Error {
  const status = `${code ?? "unknown"}${signal ? `/${signal}` : ""}`;
  const detail = sanitizeDetail(stderr);
  return new Error(detail ? `Claude Code CLI exited (${status}): ${detail}` : `Claude Code CLI exited (${status}).`);
}
