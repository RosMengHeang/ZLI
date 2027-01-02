import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { compactUsage, growth, type ProviderUsage, spawnCli, sumCounts, tokenCount } from "@zli-v2/shared";

import { decodeJsonRpc, encodeJsonRpc, JsonRpcId, JsonRpcMessage, JsonRpcResponse } from "./protocol.js";
import {
  type CodexSubAgent,
  type CodexToolUpdate,
  codexItemTool,
  codexReasoningDelta,
  codexReasoningItem,
  codexSubAgent,
  ThreadReadResponse,
  ThreadStartResponse,
  TurnStartResponse,
} from "./schema.js";

export type CodexPeer = {
  /** Undefined for a peer that is not a process. */
  readonly pid?: number | undefined;
  request(method: string, params?: unknown): Promise<unknown>;
  notify?(method: string, params?: unknown): Promise<void>;
  respond(requestId: JsonRpcId, result: unknown): Promise<void>;
  respondError(requestId: JsonRpcId, error: { code: number; message: string }): Promise<void>;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: (error?: Error) => void): () => void;
  close(): Promise<void>;
};

export type CodexProviderEvent =
  | { type: "thread.started"; providerThreadId: string }
  | { type: "turn.started"; providerThreadId: string; providerTurnId: string }
  | { type: "assistant.delta"; providerThreadId: string; providerTurnId: string; text: string }
  | {
      type: "turn.completed";
      providerThreadId: string;
      providerTurnId: string;
      status: string;
      /** What Codex said went wrong, for a turn that failed. */
      errorMessage?: string;
    }
  | { type: "tool.updated"; providerThreadId: string; providerTurnId: string; tool: CodexToolUpdate }
  /** The thread started a sub-agent or wrote to one. The sub-agent's own events carry its own thread id. */
  | { type: "subagent.seen"; providerThreadId: string; providerTurnId: string; subAgent: CodexSubAgent }
  /** Reasoning for one item. The first delta, which may be empty, starts it. reasoningId is the item id. */
  | { type: "reasoning.delta"; providerThreadId: string; providerTurnId: string; reasoningId: string; text: string }
  /** text is the whole item, sent only when none of it streamed. */
  | {
      type: "reasoning.completed";
      providerThreadId: string;
      providerTurnId: string;
      reasoningId: string;
      text?: string;
    }
  | { type: "usage.updated"; providerThreadId: string; providerTurnId: string; usage: ProviderUsage }
  | {
      type: "approval.requested";
      requestId: string;
      providerThreadId: string;
      providerTurnId: string;
      payload: Record<string, unknown>;
    }
  | {
      type: "user-input.requested";
      requestId: string;
      providerThreadId: string;
      providerTurnId: string;
      payload: Record<string, unknown>;
    }
  | { type: "protocol.notification"; method: string; payload: unknown }
  | { type: "protocol.error"; message: string }
  | { type: "session.closed"; reason: string };

export type CodexAppServerClientOptions = {
  peer?: CodexPeer;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** MCP tools that run without asking the person, by server and tool name: the app's own trusted tools. */
  approveTool?: (server: string, tool: string, readOnly: boolean) => boolean;
};

export type CodexSessionStartInput = {
  cwd: string;
  model?: string;
  approvalPolicy?: unknown;
  sandboxPolicy?: unknown;
  /** Dotted config keys overridden for this thread only, like `-c` on the command line. */
  config?: Record<string, unknown>;
  /** Codex keeps the thread in memory only, out of the person's session list. */
  ephemeral?: boolean;
};
/** Continues a thread an earlier app server ran, with the same per-thread settings a fresh start takes. */
export type CodexSessionResumeInput = CodexSessionStartInput & { providerThreadId: string };
export type CodexTurnInput = {
  providerThreadId: string;
  text: string;
  model?: string;
  effort?: string;
  /** A faster service tier for this turn only, such as "fast". Omitted runs at the thread's own speed. */
  serviceTier?: string;
  /** Local image files sent as localImage inputs next to the text. */
  imagePaths?: readonly string[];
  /** An approval policy for this turn and the ones after it. */
  approvalPolicy?: unknown;
  /** A sandbox policy object, such as { type: "readOnly" }, for this turn and the ones after it. */
  sandboxPolicy?: unknown;
};
/** A started or resumed thread, with the policies Codex reports it runs under. */
export type CodexSessionStarted = { providerThreadId: string; approvalPolicy?: unknown; sandboxPolicy?: unknown };
export type CodexTurnResult = { providerTurnId: string };

export class CodexProviderError extends Error {
  constructor(
    readonly code: "invalid_response" | "request_failed" | "closed" | "cli_missing",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CodexProviderError";
  }
}

export class CodexAppServerClient {
  private readonly eventListeners = new Set<(event: CodexProviderEvent) => void>();
  /** Requests from the app server waiting on the person. Codex blocks the turn until each is answered. */
  private readonly serverRequests = new Map<string, PendingServerRequest>();
  /** Codex reports a running total per thread; a turn's usage is the growth since the previous turn ended. */
  private readonly tokenTotals = new Map<string, { turnId: string; before?: TokenBreakdown; latest: TokenBreakdown }>();
  /**
   * Resumed threads that have not started a new turn yet. Codex replays the restored usage total for an
   * old turn right after thread/resume; that is history, so it only sets the baseline for the next turn.
   */
  private readonly restoring = new Set<string>();
  /** Threads whose turns may only look, where ZLI approves fewer of its own tools. */
  private readonly readOnlyThreads = new Set<string>();
  private readonly ownThreads = new Set<string>();
  /** The thread that started each sub-agent, by the sub-agent's own thread. */
  private readonly startedBy = new Map<string, string>();
  /**
   * Reasoning items in progress, by item id, with the stream they follow. Codex can send both a
   * summary and the raw reasoning; the first one to arrive is kept so the text is not doubled.
   */
  private readonly reasoningItems = new Map<string, { source?: "summary" | "content"; streamed: boolean }>();
  /** What each unfinished file change would do, by item id: a request to approve one only names the item. */
  private readonly fileChanges = new Map<string, { threadId: unknown; changes: unknown[] }>();
  private readonly unsubscribeMessage: () => void;
  private readonly unsubscribeClose: () => void;
  private closed = false;

  private constructor(
    private readonly peer: CodexPeer,
    private readonly approveTool?: (server: string, tool: string, readOnly: boolean) => boolean,
  ) {
    this.unsubscribeMessage = peer.onMessage((message) => this.handleMessage(message));
    this.unsubscribeClose = peer.onClose((error) => {
      if (this.closed) return;
      this.closed = true;
      this.emit({ type: "session.closed", reason: error?.message ?? "Codex process closed." });
    });
  }

  static async connect(options: CodexAppServerClientOptions = {}): Promise<CodexAppServerClient> {
    const peer = options.peer ?? (await spawnCodexPeer(options));
    const client = new CodexAppServerClient(peer, options.approveTool);
    try {
      await peer.request("initialize", {
        clientInfo: { name: "zli-v2", version: "0.0.0" },
        capabilities: { experimentalApi: true, optOutNotificationMethods: [] },
      });
      await peer.notify?.("initialized", {});
      return client;
    } catch (error) {
      await peer.close();
      // Say why: the process's own words (a crash, a half-installed package) beat a bare "failed".
      const reason = error instanceof Error && error.message.trim() ? ` ${error.message.trim()}` : "";
      throw new CodexProviderError("request_failed", `Codex app-server initialization failed.${reason}`, {
        cause: error,
      });
    }
  }

  subscribe(listener: (event: CodexProviderEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async startSession(input: CodexSessionStartInput): Promise<CodexSessionStarted> {
    const result = ThreadStartResponse.parse(await this.request("thread/start", threadSettings(input)));
    this.noteSandbox(result.thread.id, result.sandbox ?? input.sandboxPolicy);
    return started(result);
  }

  /** The response carries the thread's past turns; they are history and are not reported as events. */
  async resumeSession(input: CodexSessionResumeInput): Promise<CodexSessionStarted> {
    // Marked before the request: the replayed usage can share a read with the response and be handled first.
    this.restoring.add(input.providerThreadId);
    try {
      const result = ThreadStartResponse.parse(
        await this.request("thread/resume", { threadId: input.providerThreadId, ...threadSettings(input) }),
      );
      if (result.thread.id !== input.providerThreadId) {
        this.restoring.delete(input.providerThreadId);
        this.restoring.add(result.thread.id);
      }
      this.noteSandbox(result.thread.id, result.sandbox ?? input.sandboxPolicy);
      return started(result);
    } catch (error) {
      this.restoring.delete(input.providerThreadId);
      throw error;
    }
  }

  /**
   * A new thread that starts from a copy of another one's conversation, which is left as it was. Like a resumed
   * thread, it carries the past turns as history, and Codex replays their usage total as a baseline.
   */
  async forkSession(input: CodexSessionResumeInput): Promise<CodexSessionStarted> {
    const result = ThreadStartResponse.parse(
      await this.request("thread/fork", { threadId: input.providerThreadId, ...threadSettings(input) }),
    );
    this.restoring.add(result.thread.id);
    this.noteSandbox(result.thread.id, result.sandbox ?? input.sandboxPolicy);
    return started(result);
  }

  /**
   * A thread keeps its sandbox until one is named again. Threads take its name, turns an object. What Codex answers
   * with counts over what was asked, since its own config decides when nothing was.
   */
  private noteSandbox(providerThreadId: string, policy: unknown): void {
    this.ownThreads.add(providerThreadId);
    if (policy === undefined) return;
    const type = typeof policy === "string" ? policy : (policy as { type?: unknown } | null)?.type;
    if (type === "read-only" || type === "readOnly") this.readOnlyThreads.add(providerThreadId);
    else this.readOnlyThreads.delete(providerThreadId);
  }

  /**
   * A sub-agent may do what the thread that started it may. Its first call can come before Codex names that thread;
   * until then it counts as read-only while any thread here is.
   */
  private isReadOnly(providerThreadId: string): boolean {
    let owner = providerThreadId;
    const passed = new Set<string>();
    for (let next = this.startedBy.get(owner); next && !passed.has(next); next = this.startedBy.get(owner)) {
      passed.add(next);
      owner = next;
    }
    return this.readOnlyThreads.has(owner) || (!this.ownThreads.has(owner) && this.readOnlyThreads.size > 0);
  }

  async sendTurn(input: CodexTurnInput): Promise<CodexTurnResult> {
    // Noted before the request, because the turn's first tool call can arrive together with its answer.
    const wasReadOnly = this.readOnlyThreads.has(input.providerThreadId);
    this.noteSandbox(input.providerThreadId, input.sandboxPolicy);
    const result = TurnStartResponse.parse(
      await this.request("turn/start", {
        threadId: input.providerThreadId,
        input: [
          { type: "text", text: input.text },
          ...(input.imagePaths ?? []).map((path) => ({ type: "localImage", path })),
        ],
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.serviceTier ? { serviceTierForTurn: input.serviceTier } : {}),
        ...(input.approvalPolicy === undefined ? {} : { approvalPolicy: input.approvalPolicy }),
        ...(input.sandboxPolicy === undefined ? {} : { sandboxPolicy: input.sandboxPolicy }),
      }).catch((error: unknown) => {
        if (wasReadOnly) this.readOnlyThreads.add(input.providerThreadId);
        else this.readOnlyThreads.delete(input.providerThreadId);
        throw error;
      }),
    );
    return { providerTurnId: result.turn.id };
  }

  /**
   * Codex's own compaction of the thread's context. thread/compact/start answers with nothing, and the work
   * runs as a turn that streams turn/started, a contextCompaction item, and turn/completed; the turn's id
   * comes from that turn/started.
   */
  async compactThread(providerThreadId: string, timeoutMs = 30_000): Promise<CodexTurnResult> {
    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = new Promise<string>((resolve, reject) => {
      unsubscribe = this.subscribe((event) => {
        if (event.type === "turn.started" && event.providerThreadId === providerThreadId) resolve(event.providerTurnId);
      });
      timer = setTimeout(
        () => reject(new CodexProviderError("request_failed", "Codex did not start compacting the thread.")),
        timeoutMs,
      );
    });
    // Handled below; this keeps a timeout during the request from surfacing as an unhandled rejection.
    started.catch(() => undefined);
    try {
      await this.request("thread/compact/start", { threadId: providerThreadId });
      return { providerTurnId: await started };
    } finally {
      unsubscribe();
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Adds input to the running turn with turn/steer. Codex reads it at its next step and keeps working in the
   * same turn. It fails when providerTurnId is no longer the thread's running turn.
   */
  async steerTurn(input: {
    providerThreadId: string;
    providerTurnId: string;
    text: string;
    imagePaths?: readonly string[];
  }): Promise<void> {
    await this.request("turn/steer", {
      threadId: input.providerThreadId,
      expectedTurnId: input.providerTurnId,
      input: [
        { type: "text", text: input.text },
        ...(input.imagePaths ?? []).map((path) => ({ type: "localImage", path })),
      ],
    });
  }

  async interruptTurn(providerThreadId: string, providerTurnId: string): Promise<void> {
    await this.request("turn/interrupt", { threadId: providerThreadId, turnId: providerTurnId });
  }

  async respondToRequest(requestId: string | number, result: unknown): Promise<void> {
    const key = String(requestId);
    const pending = this.serverRequests.get(key);
    this.serverRequests.delete(key);
    try {
      await this.peer.respond(
        pending?.id ?? JsonRpcId.parse(requestId),
        pending ? serverRequestResult(pending, result) : result,
      );
    } catch (error) {
      if (pending) this.serverRequests.set(key, pending);
      throw error;
    }
  }

  async readThread(providerThreadId: string): Promise<{ providerThreadId: string; turns: unknown[] }> {
    const result = ThreadReadResponse.parse(
      await this.request("thread/read", { threadId: providerThreadId, includeTurns: true }),
    );
    return { providerThreadId: result.thread.id, turns: result.thread.turns ?? [] };
  }

  async rollbackThread(
    providerThreadId: string,
    numTurns: number,
  ): Promise<{ providerThreadId: string; turns: unknown[] }> {
    if (!Number.isInteger(numTurns) || numTurns < 1)
      throw new CodexProviderError("request_failed", "Rollback requires at least one turn.");
    const result = ThreadReadResponse.parse(
      await this.request("thread/rollback", { threadId: providerThreadId, numTurns }),
    );
    return { providerThreadId: result.thread.id, turns: result.thread.turns ?? [] };
  }

  /** The signed-in plan's usage windows. Sent with no params, which every app server since 0.48 accepts. */
  async readRateLimits(): Promise<unknown> {
    return this.request("account/rateLimits/read", undefined);
  }

  /**
   * Spends one of the login's free limit resets; Codex picks which. Sending the same key again never
   * spends a second one.
   */
  async consumeRateLimitReset(idempotencyKey: string): Promise<unknown> {
    return this.request("account/rateLimitResetCredit/consume", { idempotencyKey });
  }

  /** The process that close() ends. */
  get processId(): number | undefined {
    return this.peer.pid;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeMessage();
    this.unsubscribeClose();
    await this.peer.close();
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) throw new CodexProviderError("closed", "Codex app-server is closed.");
    try {
      return await this.peer.request(method, params);
    } catch (error) {
      throw new CodexProviderError("request_failed", `Codex request failed: ${method}.`, { cause: error });
    }
  }

  private handleMessage(raw: unknown): void {
    const parsed = JsonRpcMessage.safeParse(raw);
    if (!parsed.success) {
      this.emit({ type: "protocol.error", message: "Malformed Codex server message." });
      return;
    }
    if (!("method" in parsed.data)) return;
    const params = asRecord(parsed.data.params);
    const method = parsed.data.method;
    if ("id" in parsed.data) {
      this.handleServerRequest(parsed.data.id, method, params ?? {});
      return;
    }
    this.noteFileChange(method, params);
    if (method === "item/completed") {
      const seen = codexSubAgent(params);
      if (seen?.subAgent.kind === "started") this.startedBy.set(seen.subAgent.agentThreadId, seen.providerThreadId);
      const event = seen && ({ type: "subagent.seen", ...seen } as const);
      if (event && !this.isRestoredHistory(event)) this.emit(event);
    }
    if (method === "thread/tokenUsage/updated") {
      const usage = this.turnUsage(params);
      if (usage) this.emit(usage);
      return;
    }
    const event = this.reasoningEvent(method, params) ?? normalizeNotification(method, params);
    if (event && this.isRestoredHistory(event)) return;
    if (event) this.emit(event);
    else if (isKnownNotificationMethod(method))
      this.emit({ type: "protocol.error", message: "Malformed Codex server message." });
    else this.emit({ type: "protocol.notification", method, payload: parsed.data.params });
  }

  private noteFileChange(method: string, params: Record<string, unknown> | undefined): void {
    if (method === "turn/completed") {
      for (const [itemId, change] of this.fileChanges)
        if (change.threadId === params?.threadId) this.fileChanges.delete(itemId);
      return;
    }
    const patch = method === "item/fileChange/patchUpdated";
    if (!patch && method !== "item/started" && method !== "item/completed") return;
    const item = patch ? { id: params?.itemId, type: "fileChange", changes: params?.changes } : asRecord(params?.item);
    if (item?.type !== "fileChange" || typeof item.id !== "string") return;
    if (method === "item/completed") this.fileChanges.delete(item.id);
    else if (Array.isArray(item.changes))
      this.fileChanges.set(item.id, { threadId: params?.threadId, changes: item.changes });
  }

  private handleServerRequest(id: JsonRpcId, method: string, params: Record<string, unknown>): void {
    const kind = serverRequestKind(method);
    if (!kind) {
      // Unanswered, the app server waits forever and the turn never ends.
      this.rejectServerRequest(id, method);
      return;
    }
    const requestId = String(id);
    this.serverRequests.set(requestId, { id, kind, params });
    const tool = kind === "elicitation" ? mcpToolCall(params) : undefined;
    if (tool && this.approveTool?.(tool.server, tool.tool, this.isReadOnly(String(params.threadId ?? "")))) {
      void this.respondToRequest(requestId, { decision: "accept" }).catch(() => undefined);
      return;
    }
    const ids = {
      requestId,
      providerThreadId: String(params.threadId ?? ""),
      providerTurnId: String(params.turnId ?? ""),
    };
    if (kind === "user-input") {
      this.emit({ type: "user-input.requested", ...ids, payload: params });
      return;
    }
    const change = typeof params.itemId === "string" ? this.fileChanges.get(params.itemId) : undefined;
    const fileChanges = change?.threadId === params.threadId ? change?.changes : undefined;
    const decisions =
      kind === "elicitation" ? elicitationDecisions(params) : kind === "permissions" ? DEFAULT_DECISIONS : undefined;
    this.emit({
      type: "approval.requested",
      ...ids,
      payload: decisions
        ? {
            ...params,
            availableDecisions: decisions,
            // Accepting a form answers it with these, so the card has to show them.
            ...(kind === "elicitation" ? { formValues: elicitationContent(params) } : {}),
          }
        : fileChanges
          ? { ...params, fileChanges }
          : params,
    });
  }

  private rejectServerRequest(id: JsonRpcId, method: string): void {
    void Promise.resolve()
      .then(() => this.peer.respondError(id, { code: -32601, message: `Method not found: ${method}` }))
      .catch(() => undefined);
  }

  private turnUsage(params: Record<string, unknown> | undefined): CodexProviderEvent | undefined {
    const threadId = params?.threadId;
    const turnId = params?.turnId;
    const tokenUsage = asRecord(params?.tokenUsage);
    if (typeof threadId !== "string" || typeof turnId !== "string" || !tokenUsage) return undefined;
    const total = tokenBreakdown(tokenUsage.total);
    if (!total) return undefined;
    const previous = this.tokenTotals.get(threadId);
    const before = previous?.turnId === turnId ? previous.before : previous?.latest;
    this.tokenTotals.set(threadId, { turnId, ...(before ? { before } : {}), latest: total });
    if (this.restoring.has(threadId)) return undefined;
    const last = tokenBreakdown(tokenUsage.last);
    const usage = compactUsage({
      inputTokens: growth(total.inputTokens, before?.inputTokens),
      cachedInputTokens: growth(total.cachedInputTokens, before?.cachedInputTokens),
      outputTokens: growth(total.outputTokens, before?.outputTokens),
      contextTokens: last?.totalTokens ?? sumCounts(last?.inputTokens, last?.outputTokens),
      contextWindow: tokenCount(tokenUsage.modelContextWindow),
    });
    return usage ? { type: "usage.updated", providerThreadId: threadId, providerTurnId: turnId, usage } : undefined;
  }

  private reasoningEvent(method: string, params: Record<string, unknown> | undefined): CodexProviderEvent | undefined {
    if (method === "item/started" || method === "item/completed") {
      const item = codexReasoningItem(params);
      if (!item) return undefined;
      const ids = {
        providerThreadId: item.providerThreadId,
        providerTurnId: item.providerTurnId,
        reasoningId: item.itemId,
      };
      if (method === "item/started") {
        this.reasoningItems.set(item.itemId, { streamed: false });
        return { type: "reasoning.delta", ...ids, text: "" };
      }
      const streamed = this.reasoningItems.get(item.itemId)?.streamed ?? false;
      this.reasoningItems.delete(item.itemId);
      return { type: "reasoning.completed", ...ids, ...(!streamed && item.text ? { text: item.text } : {}) };
    }
    const source =
      method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/summaryPartAdded"
        ? "summary"
        : method === "item/reasoning/textDelta"
          ? "content"
          : undefined;
    if (!source) return undefined;
    const delta = codexReasoningDelta(params);
    if (!delta) return undefined;
    const state = this.reasoningItems.get(delta.itemId) ?? { streamed: false };
    this.reasoningItems.set(delta.itemId, state);
    state.source ??= source;
    const ids = { providerThreadId: delta.threadId, providerTurnId: delta.turnId, reasoningId: delta.itemId };
    // Ignored deltas still count as handled so they are not reported as unknown notifications.
    if (state.source !== source) return { type: "reasoning.delta", ...ids, text: "" };
    // Each summary part after the first is its own paragraph.
    const text =
      method === "item/reasoning/summaryPartAdded"
        ? state.streamed && (delta.summaryIndex ?? 0) > 0
          ? "\n\n"
          : ""
        : delta.delta;
    if (text) state.streamed = true;
    return { type: "reasoning.delta", ...ids, text };
  }

  private isRestoredHistory(event: CodexProviderEvent): boolean {
    if (!("providerTurnId" in event) || !this.restoring.has(event.providerThreadId)) return false;
    if (event.type !== "turn.started") return true;
    this.restoring.delete(event.providerThreadId);
    return false;
  }

  private emit(event: CodexProviderEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Event consumers cannot invalidate the provider transport.
      }
    }
  }
}

function started(result: ThreadStartResponse): CodexSessionStarted {
  return {
    providerThreadId: result.thread.id,
    ...(result.approvalPolicy === undefined ? {} : { approvalPolicy: result.approvalPolicy }),
    ...(result.sandbox === undefined ? {} : { sandboxPolicy: result.sandbox }),
  };
}

function threadSettings(input: CodexSessionStartInput): Record<string, unknown> {
  return {
    cwd: input.cwd,
    ...(input.model ? { model: input.model } : {}),
    ...(input.approvalPolicy === undefined ? {} : { approvalPolicy: input.approvalPolicy }),
    ...(input.sandboxPolicy === undefined ? {} : { sandbox: input.sandboxPolicy }),
    ...(input.config ? { config: input.config } : {}),
    ...(input.ephemeral ? { ephemeral: true } : {}),
  };
}

type SpawnedPeer = CodexPeer & { notify(method: string, params?: unknown): Promise<void> };

async function spawnCodexPeer(options: CodexAppServerClientOptions): Promise<SpawnedPeer> {
  const child = spawnCli(options.command ?? "codex", ["app-server", ...(options.args ?? [])], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!child.stdin || !child.stdout || !child.stderr) {
    child.kill();
    throw new CodexProviderError("request_failed", "Codex did not provide stdio pipes.");
  }
  // Stderr is always read, or it would fill the pipe and stall the app server. The peer keeps its last lines.
  return new JsonlCodexPeer(child as ChildProcessWithoutNullStreams);
}

const STDERR_TAIL_CHARS = 4_000;
const REQUEST_TIMEOUT_MS = 60_000;
const SLOW_REQUEST_TIMEOUT_MS = 300_000;
const SLOW_CODEX_METHODS = new Set(["thread/resume", "thread/fork", "thread/compact/start"]);
const MAX_JSONL_LINE_CHARS = 16 * 1024 * 1024;

/** The last few non-empty lines of a process's stderr, on one line. */
export function lastLines(text: string, count = 3): string {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-count)
    .join(" ")
    .slice(-600);
}

class JsonlCodexPeer implements SpawnedPeer {
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private nextId = 1;
  private buffer = "";
  private isClosed = false;
  /** The end of what the process wrote to stderr, to say why it exited. */
  private stderrTail = "";

  get pid(): number | undefined {
    return this.child.pid;
  }

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdin.on("error", (error) => this.fail(error));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.consume(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.once("error", (error) => this.fail(error));
    child.once("close", (code, signal) => {
      const said = lastLines(this.stderrTail);
      this.fail(
        new Error(`Codex process exited (${code ?? "unknown"}${signal ? `/${signal}` : ""}).${said ? ` ${said}` : ""}`),
      );
    });
  }

  request(method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = String(this.nextId++);
      const timer = setTimeout(
        () => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          entry.reject(new CodexProviderError("request_failed", `Codex request "${method}" timed out.`));
        },
        SLOW_CODEX_METHODS.has(method) ? SLOW_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      );
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id: Number(id), method, ...(params === undefined ? {} : { params }) });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  respond(requestId: JsonRpcId, result: unknown): Promise<void> {
    this.write({ jsonrpc: "2.0", id: requestId, result });
    return Promise.resolve();
  }

  respondError(requestId: JsonRpcId, error: { code: number; message: string }): Promise<void> {
    this.write({ jsonrpc: "2.0", id: requestId, error });
    return Promise.resolve();
  }

  notify(method: string, params?: unknown): Promise<void> {
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    return Promise.resolve();
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.child.kill();
    this.fail(new Error("Codex app-server closed."));
  }

  private write(message: JsonRpcMessage): void {
    if (this.isClosed || this.child.stdin.destroyed)
      throw new CodexProviderError("closed", "Codex app-server is closed.");
    this.child.stdin.write(encodeJsonRpc(message));
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    // Only the new part can end the line. Searching the whole buffer each time makes a long line's cost quadratic.
    if (!chunk.includes("\n")) {
      if (this.buffer.length <= MAX_JSONL_LINE_CHARS) return;
      this.buffer = "";
      this.child.kill();
      this.fail(new CodexProviderError("invalid_response", "Codex output line exceeded the maximum size."));
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > MAX_JSONL_LINE_CHARS) {
        this.buffer = "";
        this.child.kill();
        this.fail(new CodexProviderError("invalid_response", "Codex output line exceeded the maximum size."));
        return;
      }
      const message = decodeJsonRpc(line);
      if (!message) {
        for (const listener of this.messageListeners) listener(undefined);
      } else if ("id" in message && !("method" in message)) {
        const pending = this.pending.get(String(message.id));
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(String(message.id));
          const response = JsonRpcResponse.parse(message);
          if (response.error) pending.reject(new Error(response.error.message));
          else pending.resolve(response.result);
        }
      } else {
        for (const listener of this.messageListeners) listener(message);
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  private fail(error: Error): void {
    if (this.isClosed && this.pending.size === 0) return;
    this.isClosed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(error);
  }
}

function normalizeNotification(
  method: string,
  params: Record<string, unknown> | undefined,
): CodexProviderEvent | undefined {
  if (!params) return undefined;
  if (method === "item/started" || method === "item/completed") {
    const tool = codexItemTool(params, method === "item/completed");
    return tool ? { type: "tool.updated", ...tool } : undefined;
  }
  const threadId = params.threadId;
  // app-server v2 nests the turn ({ threadId, turn: { id, status } }); older builds sent turnId at the top level.
  const turn = asRecord(params.turn);
  const turnId = params.turnId ?? turn?.id;
  if (method === "thread/started") {
    const providerThreadId = typeof threadId === "string" ? threadId : asRecord(params.thread)?.id;
    return typeof providerThreadId === "string" && providerThreadId.length > 0
      ? { type: "thread.started", providerThreadId }
      : undefined;
  }
  if (typeof threadId !== "string" || typeof turnId !== "string") return undefined;
  if (method === "turn/started") return { type: "turn.started", providerThreadId: threadId, providerTurnId: turnId };
  // Codex keeps its plan outside the tool calls; it reads as one plan call per turn that each update replaces.
  if (method === "turn/plan/updated" && Array.isArray(params.plan))
    return {
      type: "tool.updated",
      providerThreadId: threadId,
      providerTurnId: turnId,
      tool: { callId: `plan-${turnId}`, name: "update_plan", input: { todos: params.plan }, status: "completed" },
    };
  if (method === "item/agentMessage/delta")
    return {
      type: "assistant.delta",
      providerThreadId: threadId,
      providerTurnId: turnId,
      text: String(params.delta ?? params.text ?? ""),
    };
  if (method === "turn/completed") {
    const errorMessage = asRecord(turn?.error)?.message;
    return {
      type: "turn.completed",
      providerThreadId: threadId,
      providerTurnId: turnId,
      status: String(params.status ?? turn?.status ?? "completed"),
      ...(typeof errorMessage === "string" && errorMessage.trim() ? { errorMessage: errorMessage.trim() } : {}),
    };
  }
  return undefined;
}

type TokenBreakdown = {
  totalTokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
};

function tokenBreakdown(value: unknown): TokenBreakdown | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const breakdown: TokenBreakdown = {};
  for (const key of ["totalTokens", "inputTokens", "cachedInputTokens", "outputTokens"] as const) {
    const count = tokenCount(record[key]);
    if (count !== undefined) breakdown[key] = count;
  }
  return Object.keys(breakdown).length > 0 ? breakdown : undefined;
}

function isKnownNotificationMethod(method: string): boolean {
  return (
    method === "thread/started" ||
    method === "turn/started" ||
    method === "item/agentMessage/delta" ||
    method === "turn/completed"
  );
}

type ServerRequestKind = "approval" | "permissions" | "elicitation" | "user-input";
type PendingServerRequest = { id: JsonRpcId; kind: ServerRequestKind; params: Record<string, unknown> };

const DEFAULT_DECISIONS = ["accept", "acceptForSession", "decline"] as const;

function serverRequestKind(method: string): ServerRequestKind | undefined {
  if (method === "mcpServer/elicitation/request") return "elicitation";
  if (method === "item/permissions/requestApproval") return "permissions";
  if (method.includes("requestUserInput") || method.includes("request_user_input")) return "user-input";
  if (method.includes("requestApproval")) return "approval";
  return undefined;
}

/** The UI answers every approval with { decision }; each request kind takes its own response shape. */
function serverRequestResult(pending: PendingServerRequest, result: unknown): unknown {
  if (pending.kind !== "elicitation" && pending.kind !== "permissions") return result;
  const decision = asRecord(result)?.decision;
  const accepted = decision === "accept" || decision === "acceptForSession";
  if (pending.kind === "permissions") {
    if (!accepted) return { permissions: {}, scope: "turn" };
    return {
      permissions: withoutNulls(asRecord(pending.params.permissions) ?? {}),
      scope: decision === "acceptForSession" ? "session" : "turn",
    };
  }
  if (!accepted) return { action: decision === "cancel" ? "cancel" : "decline", content: null, _meta: null };
  const content = elicitationContent(pending.params);
  if (!content) return { action: "decline", content: null, _meta: null };
  return {
    action: "accept",
    content,
    _meta:
      decision === "acceptForSession" && elicitationPersists(pending.params, "session") ? { persist: "session" } : null,
  };
}

/** Accepting a form fills each field with its default; a required field without one cannot be accepted. */
function elicitationContent(params: Record<string, unknown>): Record<string, unknown> | undefined {
  if (params.mode === "url") return undefined;
  const schema = asRecord(params.requestedSchema);
  const properties = asRecord(schema?.properties) ?? {};
  const content: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(properties)) {
    const value = asRecord(field)?.default;
    if (value !== undefined && value !== null) content[key] = value;
  }
  const required = Array.isArray(schema?.required) ? schema.required : [];
  return required.every((key) => typeof key === "string" && key in content) ? content : undefined;
}

function elicitationPersists(params: Record<string, unknown>, scope: string): boolean {
  const persist = asRecord(params._meta)?.persist;
  return persist === scope || (Array.isArray(persist) && persist.includes(scope));
}

function elicitationDecisions(params: Record<string, unknown>): string[] {
  if (!elicitationContent(params)) return ["decline"];
  return elicitationPersists(params, "session") ? [...DEFAULT_DECISIONS] : ["accept", "decline"];
}

function withoutNulls(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null && value !== undefined));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The server and tool an MCP tool-call approval is about, from Codex's elicitation. */
function mcpToolCall(params: Record<string, unknown>): { server: string; tool: string } | undefined {
  const meta = asRecord(params._meta);
  if (meta?.codex_approval_kind !== "mcp_tool_call") return undefined;
  const server = typeof params.serverName === "string" ? params.serverName : undefined;
  const tool = typeof params.message === "string" ? /run tool "([^"]+)"/u.exec(params.message)?.[1] : undefined;
  return server && tool ? { server, tool } : undefined;
}
