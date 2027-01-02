import {
  isImageMimeType,
  type ProviderCapabilities,
  type ProviderKind,
  ReasoningEffort,
  type ThreadId,
} from "@zli-v2/contracts";
import {
  AcpClient,
  type AcpClientOptions,
  AcpProviderError,
  type AcpProviderEvent,
  type AcpSessionModes,
  type AcpToolUpdate,
} from "@zli-v2/provider-acp";
import { processTreesStopped, windowsTreesStopped } from "@zli-v2/shared";

import {
  acpMcpServer,
  agentEnv,
  agentZliMcpServerSpecs,
  type BrowserToolConfig,
  bindAgentCaller,
  type McpServerSource,
  zliMcpServerSpecs,
} from "../browser-tool/browserTool.js";
import { agentFolderTrust } from "../terminal/agentTrust.js";
import { approvalAllowed } from "./ClaudeCodeProviderAdapter.js";
import type {
  ProviderAdapter,
  ProviderEvent,
  ProviderSession,
  ProviderSessionStart,
  ProviderTurnInput,
} from "./ProviderService.js";
import type { ReasoningState } from "./ReasoningMemory.js";
import { type ProviderActivity, toolActivity } from "./toolActivity.js";

export type AcpProviderKind = Exclude<ProviderKind, "codex" | "claude-code" | "cursor-agent" | "droid">;

/** The worktree's Metro port variables, read when each session starts. */
export type MetroEnvSource = (worktreeId: string | undefined) => Promise<Record<string, string>>;

export type AcpProviderConfig = {
  provider: AcpProviderKind;
  displayName: string;
  resolveCommand: () => Promise<string>;
  /** Arguments that start the CLI's ACP server on stdio. */
  acpArgs: readonly string[];
  /** The ACP server's own executable, for CLIs that ship it beside the main one. Missing: the CLI itself. */
  acpCommand?: (cliPath: string) => string;
  /** Shown when the agent reports that it needs a login. */
  authHint: string;
  /** ZLI's own tools, which run without asking the person. */
  approveTool?: AcpClientOptions["approveTool"];
  /** ZLI's data folder: permission requests for ZLI's own files there are refused. */
  privateDir?: string;
  /** Offered to every session as an MCP server, with its shell shim on PATH. */
  browserTool?: BrowserToolConfig;
  /** MCP servers added in Settings, read when each session starts. */
  mcpServers?: McpServerSource;
  metroEnv?: MetroEnvSource;
  /** The agent's own compact command, which ZLI sends as an ordinary prompt. Missing: no native compaction. */
  compaction?: AcpCompaction;
  /** The agent's own session mode for each permission mode, for agents whose default mode edits without asking. */
  sessionModes?: AcpSessionModes;
  /** Extra environment variables configured for a registry or custom ACP agent. */
  extraEnv?: Readonly<Record<string, string>>;
};

/**
 * How an ACP agent compacts its own session. `command` is the agent's name for it ("/compress" for Qwen Code),
 * and `instructions` says whether text after it steers the summary.
 */
export type AcpCompaction = { command: string; instructions: boolean };

type AcpSessionClient = Pick<
  AcpClient,
  "sendTurn" | "interruptTurn" | "respondToPermission" | "transcript" | "subscribe" | "close"
> &
  Partial<Pick<AcpClient, "reasoningEfforts" | "reasoningEffort" | "modelId" | "agentSessionId" | "processId">>;
type ClientStart = Pick<
  ProviderSessionStart,
  | "cwd"
  | "permissionMode"
  | "model"
  | "worktreeId"
  | "account"
  | "resumeSessionId"
  | "forkSessionId"
  | "trustedProjectPath"
  | "judging"
> & { callerThreadId?: string };

const MAX_TITLE = 500;

function acpCommand(config: Pick<AcpProviderConfig, "acpCommand">, cliPath: string): string {
  return config.acpCommand ? config.acpCommand(cliPath) : cliPath;
}
const GENERIC_TITLES = new Set(["Read file", "Edit files", "Search", "List files", "Tool call"]);

/** One adapter per ACP agent CLI. Each session is one long-lived `<cli> <acpArgs>` process. */
export class AcpProviderAdapter implements ProviderAdapter {
  readonly provider: AcpProviderKind;
  readonly capabilities: ProviderCapabilities;

  private readonly sessions = new Map<
    string,
    { session: ProviderSession; client: AcpSessionClient; unsubscribe: () => void }
  >();
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly createClient: (input: ClientStart) => Promise<AcpSessionClient>;

  constructor(
    private readonly config: AcpProviderConfig,
    options: { createClient?: (input: ClientStart) => Promise<AcpSessionClient> } = {},
  ) {
    this.provider = config.provider;
    this.capabilities = {
      exactResume: false,
      structuredApproval: true,
      structuredUserInput: false,
      conversationRollback: false,
      modelSwitch: "in-session",
      permissionSwitch: "in-session",
      ...(config.compaction ? { compaction: "native" as const } : {}),
      ...(config.compaction?.instructions ? { compactionInstructions: true } : {}),
    };
    this.createClient =
      options.createClient ??
      (async ({ worktreeId, callerThreadId, account, trustedProjectPath, judging, ...input }) => {
        const browserTool = judging ? undefined : config.browserTool;
        const trust = trustedProjectPath
          ? await agentFolderTrust(config.provider, {
              projectPath: trustedProjectPath,
              cwd: input.cwd,
              env: { ...process.env, ...account?.env },
            })
          : undefined;
        const browserEnv = browserTool ? agentEnv(browserTool, worktreeId) : undefined;
        const extraPath = config.extraEnv?.PATH ?? config.extraEnv?.Path;
        const mergedPath =
          browserEnv?.PATH && extraPath
            ? `${browserEnv.PATH}${process.platform === "win32" ? ";" : ":"}${extraPath}`
            : undefined;
        const env = {
          ...config.extraEnv,
          ...browserEnv,
          ...(mergedPath ? { PATH: mergedPath } : {}),
          ...(await config.metroEnv?.(worktreeId)),
          ...trust?.env,
          ...account?.env,
        };
        return AcpClient.start({
          ...input,
          command: acpCommand(config, await config.resolveCommand()),
          // Devin's trust flag is global and `devin acp` rejects it after the subcommand. vibe-acp takes no trust flag.
          args:
            config.provider === "devin"
              ? [...(trust?.args ?? []), ...config.acpArgs]
              : config.provider === "vibe"
                ? [...config.acpArgs]
                : [...config.acpArgs, ...(trust?.args ?? [])],
          displayName: config.displayName,
          authHint: config.authHint,
          ...(config.approveTool && !judging ? { approveTool: config.approveTool } : {}),
          ...(config.privateDir ? { privateDir: config.privateDir } : {}),
          ...(config.sessionModes ? { sessionModes: config.sessionModes } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          mcpServers: async (supportsHttp) => {
            if (judging) return [];
            const added =
              (await config.mcpServers?.({ ...(worktreeId ? { worktreeId } : {}), appsDirect: supportsHttp })) ?? [];
            if (!browserTool) return added.map(acpMcpServer);
            const builtIn = supportsHttp
              ? await agentZliMcpServerSpecs(browserTool, worktreeId, input.cwd)
              : zliMcpServerSpecs(browserTool, worktreeId);
            const proof =
              worktreeId && callerThreadId ? browserTool.callerProof?.(worktreeId, callerThreadId) : undefined;
            return [...bindAgentCaller(builtIn, proof), ...added].map(acpMcpServer);
          },
        });
      });
  }

  async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
    const client = await this.createClient({
      cwd: input.cwd,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.worktreeId ? { worktreeId: input.worktreeId, callerThreadId: input.threadId } : {}),
      ...(input.account ? { account: input.account } : {}),
      ...(input.judging ? { judging: true } : {}),
      ...(input.forkSessionId
        ? { forkSessionId: input.forkSessionId }
        : input.resumeSessionId
          ? { resumeSessionId: input.resumeSessionId }
          : {}),
      ...(input.trustedProjectPath ? { trustedProjectPath: input.trustedProjectPath } : {}),
    });
    const reasoningEfforts = offeredLevels(client);
    const providerSessionId = client.agentSessionId;
    const session: ProviderSession = {
      threadId: input.threadId,
      provider: this.provider,
      cwd: input.cwd,
      status: "idle",
      ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
      ...(providerSessionId ? { providerSessionId } : {}),
      ...(input.forkSessionId ? { forked: true as const } : {}),
    };
    const previous = this.sessions.get(input.threadId);
    if (previous) {
      previous.unsubscribe();
      void previous.client.close().catch(() => undefined);
    }
    const unsubscribe = client.subscribe((event) => this.onAcpEvent(input.threadId, input.cwd, event));
    this.sessions.set(input.threadId, { session, client, unsubscribe });
    return session;
  }

  /** The model the session runs now and the levels it takes; both can change when a turn switches models. */
  reasoningState(input: { threadId: ThreadId }): ReasoningState | undefined {
    const client = this.sessions.get(input.threadId)?.client;
    if (!client) return undefined;
    const current = client.reasoningEffort;
    return {
      model: client.modelId,
      levels: offeredLevels(client),
      ...(current && current !== AGENT_DEFAULT_LEVEL ? { current } : {}),
    };
  }

  async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
    const context = this.context(input.threadId);
    const attachments = input.attachments
      ?.filter((attachment) => isImageMimeType(attachment.mimeType))
      .map((attachment) => ({ mimeType: attachment.mimeType, path: attachment.path }));
    const result = await context.client.sendTurn({
      text: acpCompactText(input.text, this.config.compaction) ?? input.text,
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
    return { turnId: result.providerTurnId };
  }

  async interruptTurn(input: { threadId: ThreadId; turnId?: string }): Promise<void> {
    const context = this.context(input.threadId);
    await context.client.interruptTurn(input.turnId);
  }

  async respondToRequest(input: { threadId: ThreadId; requestId: string; decision: unknown }): Promise<void> {
    const context = this.context(input.threadId);
    const optionId = chosenOption(input.decision);
    await context.client.respondToPermission(input.requestId, {
      allow: approvalAllowed(input.decision),
      ...(optionId ? { optionId } : {}),
    });
  }

  async respondToUserInput(input: {
    threadId: ThreadId;
    requestId: string;
    answers: Record<string, string>;
  }): Promise<void> {
    this.context(input.threadId);
    throw new AcpProviderError(
      "unsupported",
      `${this.config.displayName} adapter does not handle structured user input.`,
    );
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
    throw new AcpProviderError(
      "unsupported",
      `${this.config.displayName} adapter does not support conversation rollback.`,
    );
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
    client: AcpSessionClient;
    unsubscribe: () => void;
  } {
    const context = this.sessions.get(threadId);
    if (!context) throw new Error(`${this.config.displayName} session does not exist: ${threadId}`);
    return context;
  }

  private onAcpEvent(threadId: ThreadId, cwd: string, event: AcpProviderEvent): void {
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
      case "usage.updated":
        this.emit({ type: "usage", threadId, turnId: event.providerTurnId, usage: event.usage });
        return;
      case "tool.updated":
        this.emit({ type: "activity", threadId, turnId: event.providerTurnId, activity: acpActivity(event.tool, cwd) });
        return;
      case "approval.requested":
        this.emit({ type: "approval.requested", threadId, requestId: event.requestId, payload: event.payload });
        return;
      case "session.titled":
        this.emit({ type: "session.titled", threadId, title: event.title });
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
    void context.client.close().catch(() => undefined);
  }

  private emit(event: ProviderEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/** ACP tools carry a human title; it replaces the classifier's fallback when the input says too little. */
export function acpActivity(tool: AcpToolUpdate, cwd: string): ProviderActivity {
  const activity = toolActivity(tool, cwd);
  const title = tool.title?.replace(/\s+/gu, " ").trim();
  if (!title || !(GENERIC_TITLES.has(activity.title) || activity.title === tool.name)) return activity;
  return { ...activity, title: title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title };
}

/**
 * ZLI's "/compact [focus]" in the agent's own words, or undefined when the text is not a compact command or
 * the agent has none. Focus text goes along only where the agent takes it.
 */
export function acpCompactText(text: string, compaction: AcpCompaction | undefined): string | undefined {
  const match = /^\/compact(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!match || !compaction) return undefined;
  const focus = compaction.instructions ? match[1]?.trim() : undefined;
  return focus ? `${compaction.command} ${focus}` : compaction.command;
}

/** A client may name the exact ACP option, such as allow_always, instead of a plain approve or reject. */
function chosenOption(decision: unknown): string | undefined {
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) return undefined;
  const optionId = (decision as Record<string, unknown>).optionId;
  return typeof optionId === "string" && optionId.length > 0 ? optionId : undefined;
}

/** OpenCode lists "default" among its levels for "the model's own"; ZLI offers that as sending no level. */
const AGENT_DEFAULT_LEVEL = "default";

/**
 * Agents name their own levels; only ones the runtime can carry and pass back are offered. A list that is only
 * "off" (Goose, for a model that cannot think) is no choice at all, so nothing is offered.
 */
function offeredLevels(client: Partial<Pick<AcpClient, "reasoningEfforts">>): string[] {
  const levels = (client.reasoningEfforts ?? [])
    .filter((level) => level !== AGENT_DEFAULT_LEVEL && ReasoningEffort.safeParse(level).success)
    .slice(0, 20);
  return levels.every((level) => NO_REASONING.has(level.toLowerCase())) ? [] : levels;
}

const NO_REASONING = new Set(["off", "none"]);
