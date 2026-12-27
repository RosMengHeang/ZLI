import { randomUUID } from "node:crypto";

import {
  CommandId,
  type ListedProviderKind,
  type RuntimeEventEnvelope,
  type TerminalAgentLaunch,
  TerminalId,
  type WorktreeProjection,
} from "@zli-v2/contracts";
import type { AccountResolver } from "../accounts/AccountStore.js";
import { accountLoginArgs } from "../accounts/accountEnv.js";
import {
  agentZliMcpServerSpecs,
  type BrowserToolConfig,
  browserToolEnv,
  codexMcpArgs,
  type McpServerSource,
  type McpServerSpec,
  type writeAgentMcpConfig,
  zliMcpServerSpecs,
} from "../browser-tool/browserTool.js";
import { metroEnv, projectionMetroEnv } from "../mobile/metroEnv.js";
import type { Engine } from "../orchestration/Engine.js";
import {
  AGENT_PTY_ENV,
  AgentLaunchError,
  agentCliMissingMessage,
  agentMcpLaunch,
  agentModeEnv,
  buildAgentArgs,
  takesAppsDirectly,
  type WorktreeFileWriter,
} from "./agentLaunch.js";
import { type AgentFolderTrustLaunch, agentFolderTrust, trustedProject } from "./agentTrust.js";
import { interactiveShell } from "./defaultShell.js";
import type { TerminalService } from "./TerminalService.js";

type CreateIntent = Extract<RuntimeEventEnvelope["event"], { type: "terminal.create.requested" }>;

/** Returns the absolute path of an installed agent CLI, or undefined when it is not installed. */
export type AgentCliResolver = (provider: ListedProviderKind) => Promise<string | undefined>;

export type TerminalReactorOptions = {
  resolveAgentCli?: AgentCliResolver;
  /** When set, every terminal can run `zli-browser` and agent CLIs get it as an MCP server. */
  browserTool?: BrowserToolConfig;
  /** MCP servers added in Settings, read at each launch so a change applies to the next agent. */
  mcpServers?: McpServerSource;
  /** Where per-launch MCP config files go when there is no browser tool. */
  mcpConfigDir?: string;
  writeMcpConfig?: typeof writeAgentMcpConfig;
  /** Writes the project MCP file in the worktree for CLIs that read one. Without it they get no servers. */
  writeWorktreeFile?: WorktreeFileWriter;
  /** The environment agent settings such as OPENCODE_CONFIG_CONTENT are merged with. */
  env?: NodeJS.ProcessEnv;
  /** The environment for an agent's account; without it every agent uses the usual login. */
  resolveAccount?: AccountResolver;
};

type AgentCommand = { file: string; args: string[]; env: Record<string, string> };

/** A terminal brought back after a restart opens plain Claude Code, so it never uses a second free reset. */
function withoutFreeReset(intent: CreateIntent): CreateIntent {
  if (!intent.terminal.agent?.freeReset) return intent;
  const { freeReset: _used, ...agent } = intent.terminal.agent;
  return { ...intent, terminal: { ...intent.terminal, agent } };
}

export class TerminalReactor {
  private readonly intents = new Map<string, CreateIntent>();
  private worktrees: readonly WorktreeProjection[] | undefined;
  /** Sequence for projection reads, so a slow older read never overwrites a newer answer. */
  private worktreeReads = 0;
  /** Terminals whose session was deleted. Their exit and startup results have no record to update. */
  private readonly deleted = new Set<string>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly unsubscribe: () => void;
  private readonly unsubscribeExit: () => void;

  constructor(
    private readonly engine: Engine,
    private readonly service: TerminalService,
    private readonly options: TerminalReactorOptions = {},
  ) {
    this.unsubscribe = engine.subscribe((envelope) => this.onEvent(envelope));
    this.refreshWorktrees();
    this.unsubscribeExit = service.subscribeExit((terminalId, event) => {
      if (this.deleted.has(terminalId)) return;
      this.track(this.dispatchStatus(terminalId, "exited", undefined, event.code));
    });
  }

  stop(): void {
    this.unsubscribe();
    this.unsubscribeExit();
  }

  async waitForIdle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks]);
    await this.engine.projection();
  }

  async restore(): Promise<void> {
    await this.startRestore();
    await this.waitForIdle();
  }

  /**
   * Starts bringing back the terminals that were running, without waiting for them: a slow daemon or CLI must not
   * hold up the app. Once this returns each one counts as starting, so input and stops for it wait their turn.
   */
  async startRestore(): Promise<void> {
    const projection = await this.engine.projection();
    const events = await this.engine.eventsOfTypes(["terminal.create.requested"]);
    for (const envelope of events) {
      if (envelope.event.type !== "terminal.create.requested") continue;
      const intent = envelope.event;
      const terminal = projection.terminals.find((candidate) => candidate.terminalId === intent.terminal.terminalId);
      if (
        !terminal ||
        (terminal.status !== "running" && terminal.status !== "starting") ||
        this.intents.has(terminal.terminalId)
      )
        continue;
      this.intents.set(terminal.terminalId, intent);
      this.startCreate(withoutFreeReset(intent));
    }
  }

  private onEvent(envelope: RuntimeEventEnvelope): void {
    if (envelope.event.type.startsWith("worktree.")) this.refreshWorktrees();
    switch (envelope.event.type) {
      case "terminal.create.requested":
        this.intents.set(envelope.event.terminal.terminalId, envelope.event);
        this.startCreate(envelope.event);
        return;
      case "terminal.write.requested":
        this.track(this.runWrite(envelope.event.terminalId, envelope.event.data));
        return;
      case "terminal.resize.requested":
        this.track(this.runResize(envelope.event.terminalId, envelope.event.cols, envelope.event.rows));
        return;
      case "terminal.stop.requested":
        this.track(this.runStop(envelope.event.terminalId));
        return;
      case "session.deleted":
        for (const terminalId of envelope.event.terminalIds) this.forget(terminalId);
        return;
      default:
        return;
    }
  }

  private startCreate(intent: CreateIntent): void {
    const task = this.runCreate(intent);
    this.service.trackStart(TerminalId.parse(intent.terminal.terminalId), task);
    this.track(task);
  }

  /** False when the terminal was still starting and its start failed, which is already reported. */
  private async startSettled(terminalId: string): Promise<boolean> {
    const id = TerminalId.parse(terminalId);
    const starting = this.service.starting(id);
    if (!starting) return true;
    await starting;
    return this.service.has(id);
  }

  private async runCreate(intent: CreateIntent): Promise<void> {
    try {
      const worktreePath = intent.worktreePath ?? (await this.worktreePath(intent.terminal.worktreeId));
      if (!worktreePath) throw new Error(`Worktree does not exist: ${intent.terminal.worktreeId}`);
      const worktreeId = intent.terminal.worktreeId;
      const launch = intent.terminal.agent;
      const resolveAccount = this.options.resolveAccount;
      // An await with no resolver would still delay the spawn past callers that only wait on the engine.
      const account = launch && resolveAccount ? await resolveAccount(launch.provider, launch.accountId) : undefined;
      if (launch?.login && !account) throw new AgentLaunchError("Choose an account to sign in to.");
      const [agent, trust] = launch
        ? await Promise.all([
            this.agentCommand(launch, worktreeId, worktreePath),
            launch.login ? undefined : this.folderTrust(launch.provider, worktreeId, worktreePath, account?.env),
          ])
        : [];
      const browserTool = this.options.browserTool;
      const metro = this.cachedMetroEnv(worktreeId) ?? (await projectionMetroEnv(this.engine, worktreeId));
      const envOverrides = {
        ...(agent ? AGENT_PTY_ENV : {}),
        ...(browserTool ? browserToolEnv(browserTool, worktreeId) : {}),
        ...metro,
        ...agent?.env,
        ...trust?.env,
        ...account?.env,
      };
      const created = await this.service.create({
        terminalId: intent.terminal.terminalId,
        worktreeId,
        worktreePath,
        cwd: intent.cwd,
        // With arguments the shell runs one command written for it, such as a setup step.
        shell: agent?.file ?? (intent.args ? intent.shell : interactiveShell(intent.shell)),
        ...(agent ? { args: [...agent.args, ...(trust?.args ?? [])] } : intent.args ? { args: intent.args } : {}),
        ...(Object.keys(envOverrides).length > 0 ? { envOverrides } : {}),
        ...(browserTool ? { pathPrepend: browserTool.shimDir } : {}),
        cols: intent.cols,
        rows: intent.rows,
        title: intent.terminal.title,
      });
      if (this.deleted.has(intent.terminal.terminalId)) {
        this.release(intent.terminal.terminalId);
        return;
      }
      // One the daemon kept that ended while ZLI was closed has already reported its exit.
      if (created.status === "running") await this.dispatchStatus(intent.terminal.terminalId, "running");
    } catch (error) {
      if (this.deleted.has(intent.terminal.terminalId)) return;
      await this.dispatchStatus(
        intent.terminal.terminalId,
        "failed",
        describeTerminalError(error, "Terminal startup failed."),
      );
    }
  }

  private async runWrite(terminalId: string, data: string): Promise<void> {
    if (!(await this.startSettled(terminalId))) return;
    try {
      this.service.write(TerminalId.parse(terminalId), data);
    } catch (error) {
      await this.dispatchStatus(
        terminalId,
        "failed",
        error instanceof Error ? error.message : "Terminal write failed.",
      );
    }
  }

  private async runResize(terminalId: string, cols: number, rows: number): Promise<void> {
    if (!(await this.startSettled(terminalId))) return;
    try {
      this.service.resize(TerminalId.parse(terminalId), cols, rows);
    } catch (error) {
      await this.dispatchStatus(
        terminalId,
        "failed",
        error instanceof Error ? error.message : "Terminal resize failed.",
      );
    }
  }

  private async runStop(terminalId: string): Promise<void> {
    if (!(await this.startSettled(terminalId))) return;
    try {
      this.service.stop(TerminalId.parse(terminalId));
    } catch (error) {
      await this.dispatchStatus(terminalId, "failed", error instanceof Error ? error.message : "Terminal stop failed.");
    }
  }

  private forget(terminalId: string): void {
    this.deleted.add(terminalId);
    this.intents.delete(terminalId);
    this.release(terminalId);
  }

  /** Stops the terminal if it runs and drops its output; a terminal not started yet is skipped. */
  private release(terminalId: string): void {
    this.service.release(TerminalId.parse(terminalId));
  }

  private async agentCommand(
    agent: TerminalAgentLaunch,
    worktreeId: string,
    worktreePath: string,
  ): Promise<AgentCommand> {
    const login = agent.login ? accountLoginArgs(agent.provider) : undefined;
    if (agent.login && !login) throw new AgentLaunchError("This agent has no sign-in that ZLI can start.");
    if (agent.freeReset && agent.provider !== "claude-code") {
      throw new AgentLaunchError("Only Claude Code uses its free resets in a terminal.");
    }
    const plain = login ?? (agent.freeReset ? ["/limit-reset"] : undefined);
    const args = plain ?? buildAgentArgs(agent);
    let file: string | undefined;
    try {
      file = await this.options.resolveAgentCli?.(agent.provider);
    } catch {
      file = undefined;
    }
    if (!file) throw new AgentLaunchError(agentCliMissingMessage(agent.provider));
    if (plain) return { file, args, env: {} };
    const modeEnv = agentModeEnv(agent);
    const provider = agent.provider;
    const tools = this.options.browserTool;
    const shared =
      provider === "claude-code" || provider === "copilot" || provider === "opencode" || provider === "codex";
    const builtins = !tools
      ? []
      : shared && tools.toolHost
        ? await agentZliMcpServerSpecs(tools, worktreeId, worktreePath)
        : zliMcpServerSpecs(tools, worktreeId);
    const added = this.options.mcpServers ? await this.addedMcpServers(worktreeId, provider) : [];
    if (provider === "codex" && builtins[0]?.transport === "http") {
      const bearer = builtins[0].headers.Authorization?.slice("Bearer ".length);
      if (bearer) {
        modeEnv.ZLI_TOOL_HOST_BEARER = bearer;
        for (const spec of builtins) {
          if (spec.transport !== "http") continue;
          args.push(
            ...codexMcpArgs({ ...spec, headers: {} }),
            "-c",
            `mcp_servers.${spec.name}.bearer_token_env_var='ZLI_TOOL_HOST_BEARER'`,
          );
        }
        builtins.length = 0;
      }
    }
    const mcp = await this.mcpLaunch([...builtins, ...added], agent, worktreeId, worktreePath);
    return { file, args: [...args, ...mcp.args], env: { ...modeEnv, ...mcp.env } };
  }

  private async addedMcpServers(worktreeId: string, provider: ListedProviderKind): Promise<readonly McpServerSpec[]> {
    try {
      return (await this.options.mcpServers?.({ worktreeId, appsDirect: takesAppsDirectly(provider) })) ?? [];
    } catch {
      return [];
    }
  }

  /** MCP servers are extras; a failure to prepare them never blocks the agent from starting. */
  private async mcpLaunch(
    specs: readonly McpServerSpec[],
    agent: TerminalAgentLaunch,
    worktreeId: string,
    worktreePath: string,
  ): Promise<{ args: string[]; env: Record<string, string> }> {
    const configDir = this.options.browserTool?.mcpConfigDir ?? this.options.mcpConfigDir;
    const tool = this.options.browserTool;
    return agentMcpLaunch(agent.provider, specs, {
      worktreeId,
      worktreePath,
      ...(configDir ? { configDir } : {}),
      ...(this.options.writeWorktreeFile ? { writeWorktreeFile: this.options.writeWorktreeFile } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
      ...(tool?.connectScript ? { connectTool: { command: tool.command, script: tool.connectScript } } : {}),
      ...(this.options.writeMcpConfig ? { writeMcpConfig: this.options.writeMcpConfig } : {}),
    });
  }

  private async folderTrust(
    provider: ListedProviderKind,
    worktreeId: string,
    worktreePath: string,
    accountEnv: Readonly<Record<string, string>> | undefined,
  ): Promise<AgentFolderTrustLaunch | undefined> {
    const projectPath = await trustedProject(this.engine, worktreeId);
    if (!projectPath) return undefined;
    return agentFolderTrust(provider, {
      projectPath,
      cwd: worktreePath,
      env: { ...(this.options.env ?? process.env), ...accountEnv },
    });
  }

  /**
   * Reading the projection at launch would queue behind the engine's commands and delay every spawn, so the
   * worktree list is kept from worktree events. A worktree not seen yet falls back to a projection read.
   */
  private refreshWorktrees(): void {
    const read = ++this.worktreeReads;
    this.engine.projection().then(
      (projection) => {
        if (read === this.worktreeReads) this.worktrees = projection.worktrees;
      },
      () => undefined,
    );
  }

  private cachedMetroEnv(worktreeId: string): Record<string, string> | undefined {
    const worktrees = this.worktrees;
    if (!worktrees?.some((entry) => entry.worktreeId === worktreeId)) return undefined;
    return metroEnv(worktreeId, worktrees);
  }

  private async worktreePath(worktreeId: string): Promise<string | undefined> {
    const projection = await this.engine.projection();
    return projection.worktrees.find((candidate) => candidate.worktreeId === worktreeId)?.path;
  }

  private dispatchStatus(
    terminalId: string,
    status: "running" | "exited" | "failed",
    errorMessage?: string,
    _exitCode?: number,
  ): Promise<void> {
    return this.engine
      .dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "terminal.status",
          terminalId: TerminalId.parse(terminalId),
          status,
          ...(errorMessage ? { errorMessage } : {}),
          ...(status === "exited" ? { lastSequence: this.service.get(TerminalId.parse(terminalId)).lastSequence } : {}),
        },
      })
      .then(() => undefined);
  }

  private track(task: Promise<void>): void {
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
  }
}

function describeTerminalError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  const cause =
    error.cause instanceof Error ? error.cause.message : typeof error.cause === "string" ? error.cause : undefined;
  return cause && !error.message.endsWith(`(${cause})`) ? `${error.message} (${cause})` : error.message;
}
