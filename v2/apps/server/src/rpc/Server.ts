import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import {
  ACCOUNT_COMMAND_TYPES,
  type AccountCommand,
  type AccountDraft,
  type AccountListResult,
  type AccountSignIn,
  type AccountSignInResult,
  type AcpRegistryListResult,
  AGENT_SETTINGS_COMMAND_TYPES,
  type AgentSettings,
  type AgentSettingsCommand,
  type AgentToolAccess,
  type AgentToolScope,
  CHECKPOINT_COMMAND_TYPES,
  type CheckpointCommand,
  ClientWireMessage,
  CommandId,
  type ConnectedAppsStatus,
  type DynamicAcpProviderId,
  type EnvironmentDescriptor,
  FILE_COMMAND_TYPES,
  type FileCommand,
  FileDataResult,
  FileDiffResult,
  FileListResult,
  FileReadResult,
  FileSearchResult,
  FileWriteResult,
  FORGE_COMMAND_TYPES,
  type ForgeCommand,
  GIT_CHANGES_COMMAND_TYPES,
  type GitChangesCommand,
  HISTORY_COMMAND_TYPES,
  type HistoryCommand,
  type IdleCompactPlan,
  ISSUE_COMMAND_TYPES,
  type IssueCommand,
  isAppDraft,
  isSecretCard,
  LIMITS_COMMAND_TYPES,
  type LimitsCommand,
  type ListedProviderKind,
  MCP_COMMAND_TYPES,
  type McpCommand,
  type McpImportResult,
  type McpListResult,
  type McpServerConfig,
  type McpSignInStart,
  type McpTestResult,
  type McpToolLoading,
  type McpToolsCallResult,
  type McpToolsFindResult,
  PLUGIN_COMMAND_TYPES,
  type PlanLimitsResult,
  type PluginCommand,
  type ProviderDiscovery,
  PULL_REQUEST_COMMAND_TYPES,
  type PullRequestCommand,
  type RpcRequest,
  type RuntimeError,
  type SavedAcpAgent,
  SECRET_COMMAND_TYPES,
  type SecretCommand,
  SKILL_COMMAND_TYPES,
  type SkillCommand,
  type SubAgentTranscriptResult,
  TerminalId,
  type TerminalReadResult,
  type ThreadId,
  type ThreadProjection,
  type ThreadVisualData,
  USAGE_COMMAND_TYPES,
  type UsageCommand,
  type UsageRange,
  type UsageReport,
  type UsageSettings,
  type UseResetResult,
  VideoChunkResult,
} from "@zli-v2/contracts";
import { type RawData, WebSocket, WebSocketServer } from "ws";

import { CheckpointError, type TurnCheckpoints } from "../checkpoints/TurnCheckpoints.js";
import { parkableThreads } from "../db/StepParking.js";
import { AgentServers } from "../devservers/agentServers.js";
import { BackgroundCommands, stopBackgroundCommand } from "../devservers/backgroundCommands.js";
import { errorCode, FileService, FileServiceError } from "../files/FileService.js";
import { CloneError, cloneRepository } from "../forges/clone.js";
import { ForgeService } from "../forges/ForgeService.js";
import { PublishError, publishRepository } from "../forges/publish.js";
import { huddleScopeError } from "../huddles/huddleScope.js";
import type { TerminalInputTracker } from "../huddles/TerminalInputTracker.js";
import type { AgentHistoryScanner } from "../import/AgentHistoryScanner.js";
import { defaultIssueSources, IssueError, type IssueSources, runIssueCommand } from "../issues/IssueService.js";
import { McpRequestError } from "../mcp/McpServerStore.js";
import { SignInError } from "../mcp/signIn/oauth.js";
import { MoveError } from "../move/GitPackage.js";
import { isMoveCommand, type MoveService } from "../move/MoveService.js";
import { DomainError } from "../orchestration/decider.js";
import type { Engine } from "../orchestration/Engine.js";
import { isPluginError, type PluginStore } from "../plugins/PluginStore.js";
import { runPluginCommand } from "../plugins/runPluginCommand.js";
import { forgetCachedCliModels, unavailableProviderDiscovery } from "../providers/discoverCliProviders.js";
import {
  checkProviderUpdates,
  forgetLatestVersions,
  installedUpdatePlan,
  parseVersion,
  runUpdateCommand,
} from "../providers/providerUpdates.js";
import { GitChangesError, GitChangesService, runGitChangesCommand } from "../review/GitChangesService.js";
import {
  branchChanges,
  PullRequestError,
  PullRequestService,
  redactSecrets,
  runPullRequestCommand,
} from "../review/PullRequestService.js";
import { SecretError } from "../secrets/AgentSecretStore.js";
import type { SecretRequests } from "../secrets/SecretRequests.js";
import { runSkillCommand } from "../skills/runSkillCommand.js";
import type { SkillStore } from "../skills/SkillStore.js";
import { SkillError } from "../skills/skillFolders.js";
import type { TerminalService, TerminalSubscription } from "../terminal/TerminalService.js";
import { readableTerminalText } from "../terminal/terminalText.js";
import { readZliConfig } from "../worktrees/zliConfig.js";
import { AttachmentError, readThreadAttachment, storeThreadAttachments, withAttachedPaths } from "./attachments.js";

/** Fits thread.send or thread.queue with eight 10 MiB images as base64 (about 112 MB) plus the JSON envelope. */
const MAX_FRAME_BYTES = 128 * 1024 * 1024;
/** Before hello only a small handshake is expected, so large frames are dropped without parsing them. */
const MAX_UNAUTHENTICATED_FRAME_BYTES = 64 * 1024;
const MAX_PENDING_CLIENTS = 32;
const HELLO_TIMEOUT_MS = 5_000;
/**
 * Provider discovery spawns each installed CLI and can take seconds (model listing has a 10 s budget).
 * A projection waits this long for it, then goes out with the last known providers, or none, and the
 * client gets a fresh projection once discovery finishes.
 */
const PROVIDER_DISCOVERY_WAIT_MS = 250;
/** Terminal output held in a client's socket before its terminals wait for it to catch up. */
const MAX_TERMINAL_BUFFERED_BYTES = 1024 * 1024;

type RpcServerOptions = {
  engine: Engine;
  environment: EnvironmentDescriptor;
  token: string;
  terminalService?: TerminalService;
  /** Told about the person's keystrokes, so huddle messages wait while they type in a terminal. */
  terminalInput?: TerminalInputTracker;
  fileService?: FileService;
  discoverProviders?: () => Promise<readonly ProviderDiscovery[]>;
  /** Root for uploaded thread images. Without it, image uploads are rejected. */
  attachmentsDir?: string;
  pullRequestService?: PullRequestService;
  gitChangesService?: GitChangesService;
  /** GitHub issues through gh, and Linear when a key path is configured. */
  issues?: IssueSources;
  forges?: ForgeService;
  /** Turn diffs and restores. Without it, checkpoint commands are answered as unavailable. */
  checkpoints?: Pick<TurnCheckpoints, "run">;
  /** Moves chats to and from other machines. Without it, those commands are answered as unavailable. */
  moves?: Pick<MoveService, "run">;
  /** The MCP servers from Settings. Without it, MCP commands are answered as unavailable. */
  mcpServers?: McpServerCommands;
  /** Secrets the person gives agents. Without it, secret commands are answered as unavailable. */
  secrets?: Pick<SecretRequests, "run" | "withoutForeignCodes">;
  /** Takes the answers to an agent's own masked questions, which the event log then holds only as hidden. */
  holdAnswers?: (requestId: string, answers: Record<string, string>) => void;
  /** The skills from Settings. Without it, skills commands are answered as unavailable. */
  skills?: SkillStore;
  /** Installed plugins. Without it, plugin commands are answered as unavailable. */
  plugins?: PluginStore;
  /** Accounts per agent CLI. Without it, account commands are answered as unavailable. */
  accounts?: {
    list(): Promise<AccountListResult>;
    save(account: AccountDraft): Promise<AccountListResult>;
    delete(accountId: string): Promise<AccountListResult>;
    setDefault(provider: ListedProviderKind, accountId?: string): Promise<AccountListResult>;
  };
  /** Background sign-ins for saved accounts. Without it, Sign in answers that it runs in a terminal. */
  accountSignIns?: {
    signOut?(accountId: string): Promise<void>;
    start(accountId: string): Promise<AccountSignIn | undefined>;
    status(accountId: string): AccountSignIn | undefined;
    cancel(accountId: string): AccountSignIn | undefined;
  };
  /** Plan limits per login. Without it, limits commands are answered as unavailable. */
  limits?: {
    read(refresh?: boolean, options?: { partial?: boolean }): Promise<PlanLimitsResult>;
    useReset?(login: { provider: string; accountId: string }): Promise<UseResetResult | undefined>;
  };
  /** Called after a free reset emptied a login's limits. */
  onLimitsReset?(login: { provider: string; accountId: string }): void;
  /** Tokens and cost from the agents' session logs. Without it, usage commands are answered as unavailable. */
  usage?: {
    read(range: UsageRange, timeZone?: string): Promise<UsageReport>;
    readSettings?(): Promise<UsageSettings>;
    saveSettings?(settings: UsageSettings): Promise<UsageSettings>;
  };
  /** Settings applied when chat agents start. Without it, agent settings commands are answered as unavailable. */
  agentSettings?: {
    read(): AgentSettings;
    save(settings: AgentSettings): Promise<AgentSettings>;
    idleCompact?(plan: IdleCompactPlan): void;
  };
  /** Reads a sub-agent's conversation from its CLI's files. Without it, there is never one to show. */
  subAgentTranscript?: (
    thread: ThreadProjection,
    request: { threadId: string; activityId: string; known?: string | undefined },
    /** The chat's folder. */
    cwd: string | undefined,
  ) => Promise<SubAgentTranscriptResult>;
  /** Ends one sub-agent an agent started by itself. Without it, that is answered as unavailable. */
  stopSubAgent?: (input: { threadId: ThreadId; activityId: string }) => Promise<void>;
  /** Folders found in past Claude Code and Codex sessions. Without it, the scan is answered as unavailable. */
  history?: Pick<AgentHistoryScanner, "scan">;
  /** Looks for agent CLIs again without the cache. */
  refreshProviders?: () => Promise<readonly ProviderDiscovery[]>;
  /** Forgets the account failure recorded from an agent's last run. */
  clearProviderProblem?: (provider: ListedProviderKind) => void;
  /** Called when what discovery reports changes without a new scan, such as a run failing for want of a plan. */
  onProvidersChanged?: (listener: () => void) => () => void;
  /** Official ACP Registry + user-defined custom ACP agents. */
  acpAgents?: {
    listRegistry(refresh?: boolean): Promise<AcpRegistryListResult>;
    list(): Promise<readonly SavedAcpAgent[]>;
    addRegistry(registryId: string): Promise<SavedAcpAgent>;
    saveCustom(input: {
      id?: DynamicAcpProviderId;
      name: string;
      command: string;
      args: string[];
      env?: Record<string, string>;
      description?: string;
    }): Promise<SavedAcpAgent>;
    remove(id: DynamicAcpProviderId): Promise<boolean>;
  };
  host?: string;
  port?: number;
};

export class RpcServer {
  private readonly engine: Engine;
  private readonly environment: EnvironmentDescriptor;
  private readonly token: string;
  private readonly terminalService: TerminalService | undefined;
  private readonly terminalInput: TerminalInputTracker | undefined;
  private readonly fileService: FileService;
  private readonly discoverProviders: RpcServerOptions["discoverProviders"];
  private readonly attachmentsDir: string | undefined;
  private readonly pullRequestService: PullRequestService;
  private readonly agentServers = new AgentServers();
  private readonly backgroundCommands = new BackgroundCommands();
  private readonly gitChangesService: GitChangesService;
  private readonly issues: IssueSources;
  private readonly forges: ForgeService;
  private readonly checkpoints: RpcServerOptions["checkpoints"];
  private readonly moves: RpcServerOptions["moves"];
  private readonly mcpServers: RpcServerOptions["mcpServers"];
  private readonly secrets: RpcServerOptions["secrets"];
  private readonly holdAnswers: RpcServerOptions["holdAnswers"];
  private readonly skills: SkillStore | undefined;
  private readonly plugins: PluginStore | undefined;
  private readonly accounts: RpcServerOptions["accounts"];
  private readonly accountSignIns: RpcServerOptions["accountSignIns"];
  private readonly subAgentTranscript: RpcServerOptions["subAgentTranscript"];
  private readonly stopSubAgent: RpcServerOptions["stopSubAgent"];
  private readonly history: RpcServerOptions["history"];
  private readonly refreshProviders: RpcServerOptions["refreshProviders"];
  private readonly clearProviderProblem: RpcServerOptions["clearProviderProblem"];
  private readonly stopProvidersWatch: (() => void) | undefined;
  private readonly acpAgents: RpcServerOptions["acpAgents"];
  private readonly limits: RpcServerOptions["limits"];
  private readonly onLimitsReset: RpcServerOptions["onLimitsReset"];
  private readonly usage: RpcServerOptions["usage"];
  private readonly agentSettings: RpcServerOptions["agentSettings"];
  private readonly host: string;
  private readonly port: number;
  private httpServer: HttpServer | undefined;
  private webSocketServer: WebSocketServer | undefined;
  private boundPort: number | undefined;
  private lastProviders: ProviderDiscovery[] | undefined;
  /** Agents whose CLI is being updated now, so a second click does not start a second install. */
  private readonly updatingProviders = new Set<string>();
  private readonly clients = new Set<WebSocket>();
  private readonly pendingClients = new Set<WebSocket>();
  /** Clients that read quiet chats' steps when they need them, with the chats whose steps each was not sent. */
  private readonly parkedStepsClients = new WeakMap<WebSocket, Set<string>>();
  private readonly keepsStepsClients = new WeakSet<WebSocket>();
  /** The agents each client was last sent, so discovering the same ones again does not resend its projection. */
  private readonly sentProviders = new WeakMap<WebSocket, string>();
  /** Terminals whose snapshot is still in the client's socket. */
  private readonly unsentSnapshots = new WeakMap<WebSocket, Set<string>>();
  private readonly clientCleanup = new Map<WebSocket, () => void>();

  constructor(options: RpcServerOptions) {
    if (options.token.length === 0) {
      throw new Error("RPC token is required");
    }
    this.engine = options.engine;
    this.environment = options.environment;
    this.token = options.token;
    this.terminalService = options.terminalService;
    this.terminalInput = options.terminalInput;
    this.fileService = options.fileService ?? new FileService();
    this.discoverProviders = options.discoverProviders;
    this.subAgentTranscript = options.subAgentTranscript;
    this.stopSubAgent = options.stopSubAgent;
    this.history = options.history;
    this.refreshProviders = options.refreshProviders;
    this.clearProviderProblem = options.clearProviderProblem;
    this.stopProvidersWatch = options.onProvidersChanged?.(() => void this.broadcastProviders());
    this.acpAgents = options.acpAgents;
    this.attachmentsDir = options.attachmentsDir;
    this.pullRequestService = options.pullRequestService ?? new PullRequestService();
    this.gitChangesService = options.gitChangesService ?? new GitChangesService();
    this.issues = options.issues ?? defaultIssueSources();
    this.forges = options.forges ?? new ForgeService();
    this.checkpoints = options.checkpoints;
    this.moves = options.moves;
    this.mcpServers = options.mcpServers;
    this.secrets = options.secrets;
    this.holdAnswers = options.holdAnswers;
    this.skills = options.skills;
    this.plugins = options.plugins;
    this.accounts = options.accounts;
    this.accountSignIns = options.accountSignIns;
    this.limits = options.limits;
    this.onLimitsReset = options.onLimitsReset;
    this.usage = options.usage;
    this.agentSettings = options.agentSettings;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
  }

  async start(): Promise<void> {
    if (this.httpServer) return;
    const httpServer = createServer((_request, response) => {
      response.statusCode = 404;
      response.end();
    });
    const webSocketServer = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_FRAME_BYTES,
    });
    httpServer.on("upgrade", (request, socket, head) => {
      if (
        !isLoopback(request) ||
        request.url !== "/rpc" ||
        !isAllowedUpgradeHeaders(request, this.boundPort) ||
        this.pendingClients.size >= MAX_PENDING_CLIENTS
      ) {
        socket.destroy();
        return;
      }
      webSocketServer.handleUpgrade(request, socket, head, (client) => {
        webSocketServer.emit("connection", client, request);
      });
    });
    webSocketServer.on("connection", (client) => this.accept(client));
    this.httpServer = httpServer;
    this.webSocketServer = webSocketServer;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        httpServer.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        const address = httpServer.address();
        if (!address || typeof address === "string") {
          reject(new Error("RPC server did not receive a TCP address"));
          return;
        }
        this.boundPort = (address as AddressInfo).port;
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(this.port, this.host);
    });
  }

  /** `onLateProviders` runs when discovery outlasts the wait, once fresh providers are available. */
  private async sendSnapshot(client: WebSocket): Promise<number> {
    const providers = await this.providersWithinWait((late) => void this.sendWithProviders(client, late));
    // Read after discovery so the snapshot is not older than the events sent while it ran.
    return this.sendProjection(client, providers);
  }

  /** Sends the projection, whole unless the client asked for quiet chats' steps to be left out. */
  private async sendProjection(client: WebSocket, providers: ProviderDiscovery[] | undefined): Promise<number> {
    const extra = providers ? { providers } : {};
    if (providers) this.sentProviders.set(client, JSON.stringify(providers));
    if (this.parkedStepsClients.has(client)) {
      // Quiet chats go without their steps even before they are parked, as on the first start after an update.
      const { projection, parkedThreads } = await this.engine.projectionAndParked((current) =>
        parkableThreads(current, Date.now()),
      );
      this.parkedStepsClients.set(client, new Set(parkedThreads));
      send(client, { type: "projection", projection: { ...projection, ...extra, parkedThreads } });
      return projection.lastSequence;
    }
    const { json, lastSequence } = await this.engine.projectionJson(extra);
    if (client.readyState === WebSocket.OPEN) client.send(`{"type":"projection","projection":${json}}`);
    return lastSequence;
  }

  /** Has clients that leave quiet chats' steps to the runtime drop the ones parked since their last projection. */
  async sendParkedSteps(): Promise<void> {
    const { parkedThreads } = await this.engine.projectionAndParked();
    for (const client of this.clients) {
      const without = this.keepsStepsClients.has(client) ? undefined : this.parkedStepsClients.get(client);
      if (without && parkedThreads.some((threadId) => !without.has(threadId)))
        void this.sendProjection(client, this.lastProviders).catch(() => undefined);
    }
  }

  private async providersWithinWait(
    onLate?: (providers: ProviderDiscovery[]) => void,
  ): Promise<ProviderDiscovery[] | undefined> {
    if (!this.discoverProviders) return undefined;
    const discovery = this.discoverProviders().then(
      (providers) => [...providers],
      () => unavailableProviderDiscovery(),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, PROVIDER_DISCOVERY_WAIT_MS, undefined);
    });
    const providers = await Promise.race([discovery, timeout]);
    clearTimeout(timer);
    if (providers) {
      this.lastProviders = providers;
      return providers;
    }
    void discovery.then((late) => {
      this.lastProviders = late;
      onLate?.(late);
    });
    return this.lastProviders;
  }

  private async sendWithProviders(client: WebSocket, providers: ProviderDiscovery[]): Promise<void> {
    if (client.readyState !== WebSocket.OPEN) return;
    if (this.sentProviders.get(client) === JSON.stringify(providers)) return;
    try {
      await this.sendProjection(client, providers);
    } catch {
      // The client asks for a projection again when it notices a gap.
    }
  }

  url(): string {
    if (this.boundPort === undefined) {
      throw new Error("RPC server is not started");
    }
    return `ws://${this.host}:${this.boundPort}/rpc`;
  }

  /** Sends every client the agents as discovery now reports them, from its cache. */
  private async broadcastProviders(): Promise<void> {
    if (!this.discoverProviders) return;
    try {
      const providers = [...(await this.discoverProviders())];
      this.lastProviders = providers;
      for (const client of this.clients) void this.sendWithProviders(client, providers);
    } catch {
      // The next projection carries them.
    }
  }

  async stop(): Promise<void> {
    this.stopProvidersWatch?.();
    for (const client of this.clients) {
      client.close(1001, "server stopping");
    }
    this.clients.clear();
    for (const client of this.pendingClients) {
      client.close(1001, "server stopping");
    }
    this.pendingClients.clear();
    for (const cleanup of this.clientCleanup.values()) cleanup();
    this.clientCleanup.clear();
    const webSocketServer = this.webSocketServer;
    const httpServer = this.httpServer;
    this.webSocketServer = undefined;
    this.httpServer = undefined;
    this.boundPort = undefined;
    if (webSocketServer) {
      await new Promise<void>((resolve) => webSocketServer.close(() => resolve()));
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }

  private accept(client: WebSocket): void {
    this.pendingClients.add(client);
    const terminalSubscriptions = new Map<string, TerminalSubscription>();
    let authenticated = false;
    let unsubscribe: (() => void) | undefined;
    const helloTimer = setTimeout(() => {
      if (!authenticated) {
        sendError(client, { code: "unauthorized", message: "RPC hello required.", retryable: false });
        client.close(1008, "hello required");
      }
    }, HELLO_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(helloTimer);
      unsubscribe?.();
      for (const subscription of terminalSubscriptions.values()) subscription.close();
      terminalSubscriptions.clear();
      this.pendingClients.delete(client);
      this.clients.delete(client);
      this.clientCleanup.delete(client);
    };
    this.clientCleanup.set(client, cleanup);
    client.on("close", cleanup);
    client.on("error", cleanup);
    client.on("message", (raw) => {
      void this.receive(
        client,
        raw,
        () => authenticated,
        (value) => {
          authenticated = value;
          if (value) {
            clearTimeout(helloTimer);
            this.pendingClients.delete(client);
            this.clients.add(client);
          }
        },
        (nextUnsubscribe) => {
          unsubscribe?.();
          unsubscribe = nextUnsubscribe;
        },
        terminalSubscriptions,
      );
    });
  }

  /**
   * Keystrokes and resizes go straight to the live PTY. They are never committed to the event log,
   * which keeps typed secrets out of durable storage and keeps the log from growing per keypress.
   */
  private handleTerminalInput(client: WebSocket, request: RpcRequest): boolean {
    const command = request.command;
    if (command.type !== "terminal.write" && command.type !== "terminal.resize" && command.type !== "terminal.read")
      return false;
    const terminalService = this.terminalService;
    if (!terminalService) return false;
    const starting = terminalService.starting(command.terminalId);
    if (starting) {
      void starting.then(() => this.handleTerminalInput(client, request));
      return true;
    }
    try {
      if (command.type === "terminal.read") {
        const output = terminalService.recentOutput(command.terminalId, command.maxBytes ?? 64 * 1024);
        const readable = readableTerminalText(output.data);
        const result: TerminalReadResult = {
          terminalId: command.terminalId,
          text: readable.text,
          truncated: output.truncated || readable.cutLines,
        };
        send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
        return true;
      }
      if (command.type === "terminal.write") {
        terminalService.write(command.terminalId, command.data);
        this.terminalInput?.record(command.terminalId, command.data);
      } else terminalService.resize(command.terminalId, command.cols, command.rows);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true } });
    } catch (error) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: {
            code: "invalid_request",
            message: error instanceof Error ? error.message : "Terminal input failed.",
            retryable: false,
          },
        },
      });
    }
    return true;
  }

  /** File reads and saves touch only the worktree on disk; contents never enter the event log. */
  private async handleFileCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isFileCommand(command)) return false;
    try {
      const projection = await this.engine.projection();
      const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === command.worktreeId);
      if (!worktree) throw new FileServiceError("Worktree does not exist.");
      if (worktree.status !== "ready") throw new FileServiceError("Worktree is not ready.");
      const result = await this.runFileCommand(worktree.path, command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message: fileErrorMessage(command, error), retryable: false },
        },
      });
    }
    return true;
  }

  /** zli.json is read fresh from the project folder, so edits show up without a restart. */
  private async handleProjectConfig(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "project.config") return false;
    const projection = await this.engine.projection();
    const project = projection.projects.find((candidate) => candidate.projectId === command.projectId);
    if (!project) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message: "Project does not exist.", retryable: false },
        },
      });
      return true;
    }
    const result = await readZliConfig(project.path);
    send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    return true;
  }

  /** The branch is read fresh from the project folder, so a checkout made outside ZLI shows up. */
  private async handleProjectBranch(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "project.branch") return false;
    const reject = (message: string, retryable: boolean) =>
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message, retryable },
        },
      });
    const projection = await this.engine.projection();
    const project = projection.projects.find((candidate) => candidate.projectId === command.projectId);
    if (!project) {
      reject("Project does not exist.", false);
      return true;
    }
    // A worktree of this project only: a worktree id from another project is refused, not read.
    const worktree = command.worktreeId
      ? projection.worktrees.find(
          (candidate) => candidate.worktreeId === command.worktreeId && candidate.projectId === project.projectId,
        )
      : undefined;
    if (command.worktreeId && !worktree) {
      reject("That worktree is not part of this project.", false);
      return true;
    }
    try {
      const result = await this.gitChangesService.checkedOutBranch(worktree?.path ?? project.path);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      reject(error instanceof GitChangesError ? error.message : "The project's branch could not be read.", true);
    }
    return true;
  }

  /** A chat's older messages come from the database a page at a time; reading them records nothing. */
  private async handleThreadHistory(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "thread.history") return false;
    try {
      const result = await this.engine.history(command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: {
            code: "internal",
            message: error instanceof Error ? error.message : "Older messages could not be read.",
            retryable: true,
          },
        },
      });
    }
    return true;
  }

  /** The steps of chats the client's projection left out. Reading them records nothing. */
  private async handleThreadSteps(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "thread.steps") return false;
    try {
      // Sent from inside the read, so no later event reaches the client before the steps it adds to.
      await this.engine.threadSteps(command.threadIds, (result) =>
        send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } }),
      );
    } catch (error) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: {
            code: "internal",
            message: error instanceof Error ? error.message : "The chat's steps could not be read.",
            retryable: true,
          },
        },
      });
    }
    return true;
  }

  /** What a sub-agent the CLI started by itself said and did, from the CLI's own files. Reading it records nothing. */
  private async handleSubAgentTranscript(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "subAgent.transcript") return false;
    try {
      const { threads, worktrees } = await this.engine.projection();
      const thread = threads.find((entry) => entry.threadId === command.threadId);
      const cwd = worktrees.find((entry) => entry.worktreeId === thread?.worktreeId)?.path;
      const result: SubAgentTranscriptResult =
        thread && this.subAgentTranscript ? await this.subAgentTranscript(thread, command, cwd) : { state: "none" };
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: {
            code: "internal",
            message: error instanceof Error ? error.message : "The sub-agent's conversation could not be read.",
            retryable: true,
          },
        },
      });
    }
    return true;
  }

  private async handleSubAgentStop(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "subAgent.stop") return false;
    try {
      if (!this.stopSubAgent) throw new Error("Sub-agents cannot be stopped here.");
      await this.stopSubAgent({ threadId: command.threadId, activityId: command.activityId });
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true } });
    } catch (error) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: {
            code: "internal",
            message: error instanceof Error ? error.message : "The sub-agent was not stopped.",
            retryable: true,
          },
        },
      });
    }
    return true;
  }

  /** The server list lives in a file beside the database, outside the event log. */
  private async handleMcpCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isMcpCommand(command)) return false;
    const store = this.mcpServers;
    if (!store) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "unavailable", message: "MCP servers are not available here.", retryable: false },
        },
      });
      return true;
    }
    try {
      const result = await runMcpCommand(store, command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error:
            error instanceof SignInError || error instanceof McpRequestError
              ? { code: "invalid_request", message, retryable: true }
              : { code: "internal", message: `${mcpFailurePrefix(command)} ${message}`, retryable: true },
        },
      });
    }
    return true;
  }

  /** Every command is kept in the event log, so what was typed into a masked field goes to the agent another way. */
  private async withoutMaskedAnswers(request: RpcRequest): Promise<RpcRequest> {
    const { command } = request;
    if (command.type !== "thread.user-input" || !this.holdAnswers) return request;
    const open = ((await this.engine.projection()).requests ?? []).find(
      (entry) => entry.requestId === command.requestId && entry.threadId === command.threadId,
    );
    const questions: unknown[] = Array.isArray(open?.payload.questions) ? open.payload.questions : [];
    const masked = new Set(
      questions.flatMap((question) => {
        const { id, isSecret } = (question ?? {}) as { id?: unknown; isSecret?: unknown };
        return isSecret === true && typeof id === "string" ? [id] : [];
      }),
    );
    if (!Object.keys(command.answers).some((id) => masked.has(id))) return request;
    this.holdAnswers(command.requestId, command.answers);
    const answers = Object.fromEntries(
      Object.entries(command.answers).map(([id, answer]) => [id, masked.has(id) ? "[hidden]" : answer]),
    );
    return { ...request, command: { ...command, answers } };
  }

  /** Secrets are kept sealed in a file beside the database, outside the event log. */
  private async handleSecretCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isSecretCommand(command)) return false;
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (!this.secrets) {
      reject({ code: "unavailable", message: "Secrets are not available here.", retryable: false });
      return true;
    }
    try {
      const result = await this.secrets.run(command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      reject(
        error instanceof SecretError
          ? { code: "invalid_request", message: error.message, retryable: false }
          : { code: "internal", message: "ZLI could not read or save its secrets file.", retryable: true },
      );
    }
    return true;
  }

  /** Skills live in folders on disk, outside the event log. */
  private async handleSkillCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isSkillCommand(command)) return false;
    const store = this.skills;
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (!store) {
      reject({ code: "unavailable", message: "Skills are not available here.", retryable: false });
      return true;
    }
    try {
      const result = await runSkillCommand(store, command, async (projectId) => {
        const projection = await this.engine.projection();
        return projection.projects.find((candidate) => candidate.projectId === projectId)?.path;
      });
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reject(
        error instanceof SkillError
          ? { code: "invalid_request", message, retryable: false }
          : { code: "internal", message: `The skill change did not go through. ${message}`, retryable: true },
      );
    }
    return true;
  }

  /** Plugins live in folders beside the database, outside the event log. */
  private async handlePluginCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isPluginCommand(command)) return false;
    const store = this.plugins;
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (!store) {
      reject({ code: "unavailable", message: "Plugins are not available here.", retryable: false });
      return true;
    }
    try {
      const result = await runPluginCommand(store, command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reject(
        isPluginError(error)
          ? { code: "invalid_request", message, retryable: false }
          : { code: "internal", message: `The plugin change did not go through. ${message}`, retryable: true },
      );
    }
    return true;
  }

  /** Accounts live in an owner-only file beside the database, outside the event log, since it holds keys. */
  private async handleAccountCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isAccountCommand(command)) return false;
    const reject = (code: RuntimeError["code"], message: string, retryable: boolean) =>
      send(client, {
        type: "response",
        response: { commandId: request.commandId, accepted: false, error: { code, message, retryable } },
      });
    const store = this.accounts;
    if (!store) {
      reject("unavailable", "Accounts are not available here.", false);
      return true;
    }
    try {
      if (
        command.type === "accounts.signIn" ||
        command.type === "accounts.signInStatus" ||
        command.type === "accounts.signInCancel"
      ) {
        const signIns = this.accountSignIns;
        const signIn = !signIns
          ? undefined
          : command.type === "accounts.signIn"
            ? await signIns.start(command.accountId)
            : command.type === "accounts.signInStatus"
              ? signIns.status(command.accountId)
              : signIns.cancel(command.accountId);
        const result: AccountSignInResult = signIn ? { signIn } : {};
        send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
        return true;
      }
      if (command.type === "accounts.signOut") {
        if (!this.accountSignIns?.signOut) throw new Error("Sign out is not available here.");
        await this.accountSignIns.signOut(command.accountId);
      }
      if (command.type === "accounts.delete") this.accountSignIns?.cancel(command.accountId);
      const result =
        command.type === "accounts.list" || command.type === "accounts.signOut"
          ? await store.list()
          : command.type === "accounts.save"
            ? await store.save(command.account)
            : command.type === "accounts.delete"
              ? await store.delete(command.accountId)
              : await store.setDefault(command.provider, command.accountId);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      // Messages come from the store, which never puts a key in one.
      reject("invalid_request", error instanceof Error ? error.message : "The account was not saved.", false);
    }
    return true;
  }

  /**
   * Setup asks for agents again and for the folders past agent sessions ran in; neither writes anything.
   * Settings checks agent CLIs for new versions and updates one when the person asks.
   */
  private async handleAcpCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (
      command.type !== "acp.registry.list" &&
      command.type !== "acp.agents.list" &&
      command.type !== "acp.agents.addRegistry" &&
      command.type !== "acp.agents.saveCustom" &&
      command.type !== "acp.agents.remove"
    ) {
      return false;
    }
    const respond = (result: unknown) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (!this.acpAgents) {
      reject({ code: "unavailable", message: "ACP agents are not available here.", retryable: false });
      return true;
    }
    const discover = this.refreshProviders ?? this.discoverProviders;
    const refreshAndBroadcast = async () => {
      const providers = discover ? [...(await discover())] : [];
      this.lastProviders = providers;
      for (const other of this.clients) void this.sendWithProviders(other, providers);
      return providers;
    };
    try {
      if (command.type === "acp.registry.list") {
        respond(await this.acpAgents.listRegistry(command.refresh));
      } else if (command.type === "acp.agents.list") {
        respond({ agents: await this.acpAgents.list() });
      } else if (command.type === "acp.agents.addRegistry") {
        const agent = await this.acpAgents.addRegistry(command.registryId);
        const providers = await refreshAndBroadcast();
        respond({ agent, providers });
      } else if (command.type === "acp.agents.saveCustom") {
        const draft = command.agent;
        const agent = await this.acpAgents.saveCustom({
          ...(draft.id ? { id: draft.id } : {}),
          name: draft.name,
          command: draft.command,
          args: draft.args ?? [],
          ...(draft.env ? { env: draft.env } : {}),
          ...(draft.description ? { description: draft.description } : {}),
        });
        const providers = await refreshAndBroadcast();
        respond({ agent, providers });
      } else {
        const removed = await this.acpAgents.remove(command.id);
        const providers = await refreshAndBroadcast();
        respond({ removed, providers });
      }
    } catch (error) {
      reject({
        code: "invalid_request",
        message: error instanceof Error ? error.message : "ACP agent request failed.",
        retryable: false,
      });
    }
    return true;
  }

  private async handleHistoryCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isHistoryCommand(command)) return false;
    const respond = (result: unknown) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (command.type === "providers.discover") {
      const discover = this.refreshProviders ?? this.discoverProviders;
      if (!discover) {
        reject({ code: "unavailable", message: "Agent discovery is not available here.", retryable: false });
        return true;
      }
      try {
        if (command.clearProblem) this.clearProviderProblem?.(command.clearProblem);
        const providers = [...(await discover())];
        this.lastProviders = providers;
        respond({ providers });
        for (const other of this.clients) void this.sendWithProviders(other, providers);
      } catch {
        reject({ code: "internal", message: "ZLI could not look for agents. Try again.", retryable: true });
      }
      return true;
    }

    if (command.type === "providers.checkUpdates" || command.type === "providers.update") {
      const discover = this.refreshProviders ?? this.discoverProviders;
      if (!discover) {
        reject({ code: "unavailable", message: "Agent updates are not available here.", retryable: false });
        return true;
      }
      if (command.type === "providers.checkUpdates") {
        try {
          const providers = [...(await discover())];
          this.lastProviders = providers;
          for (const other of this.clients) void this.sendWithProviders(other, providers);
          forgetLatestVersions();
          respond({ updates: await checkProviderUpdates(providers) });
        } catch {
          reject({ code: "internal", message: "ZLI could not check for agent updates. Try again.", retryable: true });
        }
        return true;
      }
      const { provider } = command;
      if (this.updatingProviders.has(provider)) {
        reject({ code: "invalid_request", message: "This agent is already updating.", retryable: false });
        return true;
      }
      this.updatingProviders.add(provider);
      try {
        const before = (this.lastProviders ?? [...(await discover())]).find((entry) => entry.provider === provider);
        if (before?.status !== "found") {
          reject({ code: "invalid_request", message: "This agent is not installed.", retryable: false });
          return true;
        }
        if (before.bundled) {
          reject({ code: "invalid_request", message: "Grok Build updates with ZLI.", retryable: false });
          return true;
        }
        const plan = installedUpdatePlan(before);
        if (!plan.command || !plan.args) {
          reject({
            code: "invalid_request",
            message: "ZLI cannot tell how this agent was installed. Run the update command yourself.",
            retryable: false,
          });
          return true;
        }
        const run = await runUpdateCommand(plan.command, plan.args);
        forgetLatestVersions();
        forgetCachedCliModels(provider);
        const providers = [...(await discover())];
        this.lastProviders = providers;
        for (const other of this.clients) void this.sendWithProviders(other, providers);
        const after = providers.find((entry) => entry.provider === provider);
        const oldVersion = parseVersion(before.version);
        const newVersion = after?.status === "found" ? parseVersion(after.version) : undefined;
        const moved = newVersion !== undefined && newVersion !== oldVersion;
        const updates = await checkProviderUpdates(providers);
        const stillBehind = updates.some((entry) => entry.provider === provider && entry.status === "behind");
        const name = before.displayName;
        respond({
          provider,
          outcome: !run.ok || stillBehind ? "failed" : moved ? "updated" : "unchanged",
          message:
            !run.ok || stillBehind
              ? `${name} did not update.`
              : moved
                ? `${name} is now on ${newVersion}.`
                : `${name} is already up to date${newVersion ? ` on ${newVersion}` : ""}.`,
          ...(!run.ok && run.output ? { output: run.output } : {}),
          updates,
        });
      } catch {
        reject({ code: "internal", message: "The update could not start. Try again.", retryable: true });
      } finally {
        this.updatingProviders.delete(provider);
      }
      return true;
    }
    const history = this.history;
    if (!history) {
      reject({ code: "unavailable", message: "Past sessions are not available here.", retryable: false });
      return true;
    }
    try {
      respond({ folders: await history.scan() });
    } catch {
      reject({ code: "internal", message: "Past sessions could not be read. Try again.", retryable: true });
    }
    return true;
  }

  /** Plan limits come from each provider on demand and are cached in memory, outside the event log. */
  private async handleLimitsCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isLimitsCommand(command)) return false;
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (!this.limits) {
      reject({ code: "unavailable", message: "Plan limits are not available here.", retryable: false });
      return true;
    }
    if (command.type === "limits.useReset") {
      try {
        const result = await this.limits.useReset?.(command);
        if (!result) {
          reject({ code: "unavailable", message: "ZLI cannot use a free reset for this login.", retryable: false });
          return true;
        }
        if (result.outcome === "reset") {
          this.onLimitsReset?.({ provider: command.provider, accountId: command.accountId });
        }
        send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
      } catch {
        reject({
          code: "internal",
          message: "The reset was not confirmed. Try again: it will not use a second one.",
          retryable: true,
        });
      }
      return true;
    }
    try {
      const result = await this.limits.read(command.refresh === true, { partial: command.partial === true });
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch {
      reject({ code: "internal", message: "Plan limits could not be read.", retryable: true });
    }
    return true;
  }

  /** Token use and cost are read from the agents' own session logs on demand, outside the event log. */
  private async handleUsageCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isUsageCommand(command)) return false;
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (!this.usage) {
      reject({ code: "unavailable", message: "Usage is not available here.", retryable: false });
      return true;
    }
    const usage = this.usage;
    const answer = async (work: () => Promise<unknown> | undefined, failure: string) => {
      const pending = work();
      if (!pending) {
        reject({ code: "unavailable", message: "Usage settings are not available here.", retryable: false });
        return;
      }
      try {
        const result = await pending;
        send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
      } catch {
        reject({ code: "internal", message: failure, retryable: true });
      }
    };
    if (command.type === "usage.settings.read") {
      await answer(() => usage.readSettings?.(), "Usage settings could not be read.");
    } else if (command.type === "usage.settings.save") {
      await answer(() => usage.saveSettings?.(command.settings), "Usage settings could not be saved.");
    } else {
      await answer(() => usage.read(command.range, command.timeZone), "Usage could not be read.");
    }
    return true;
  }

  /** Kept by the runtime, which reads them each time it starts a chat agent. */
  private async handleAgentSettingsCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isAgentSettingsCommand(command)) return false;
    const reject = (error: RuntimeError) =>
      send(client, { type: "response", response: { commandId: request.commandId, accepted: false, error } });
    if (!this.agentSettings) {
      reject({ code: "unavailable", message: "Agent settings are not available here.", retryable: false });
      return true;
    }
    if (command.type === "agentSettings.idleCompact") {
      this.agentSettings.idleCompact?.(command.plan);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true } });
      return true;
    }
    try {
      const result =
        command.type === "agentSettings.save"
          ? await this.agentSettings.save(command.settings)
          : this.agentSettings.read();
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch {
      reject({ code: "internal", message: "Agent settings could not be saved.", retryable: true });
    }
    return true;
  }

  private async runFileCommand(root: string, command: FileCommand): Promise<unknown> {
    switch (command.type) {
      case "files.list":
        return FileListResult.parse(await this.fileService.listSince(root, command.known));
      case "files.read":
        return FileReadResult.parse(await this.fileService.read(root, command.path));
      case "files.readData":
        return FileDataResult.parse(await this.fileService.readData(root, command.path));
      case "files.readImage":
        return FileDataResult.parse(await this.fileService.readImage(root, command.path));
      case "files.readVideo":
        return VideoChunkResult.parse(await this.fileService.readVideo(root, command.path, command.offset));
      case "files.diff":
        return FileDiffResult.parse(await this.fileService.diff(root, command.path));
      case "files.write":
        return FileWriteResult.parse(
          await this.fileService.write(root, {
            path: command.path,
            content: command.content,
            expectedVersion: command.expectedVersion,
            ...(command.bom !== undefined ? { bom: command.bom } : {}),
            ...(command.overwrite !== undefined ? { overwrite: command.overwrite } : {}),
          }),
        );
      case "files.search":
        return FileSearchResult.parse(
          await this.fileService.search(root, command.query, {
            ...(command.caseSensitive !== undefined ? { caseSensitive: command.caseSensitive } : {}),
            ...(command.regex !== undefined ? { regex: command.regex } : {}),
            ...(command.maxResults !== undefined ? { maxResults: command.maxResults } : {}),
          }),
        );
    }
  }

  /** A file a message carried, read back for the chat. Only paths the thread's own messages recorded are served. */
  private async handleAttachmentRead(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "thread.attachment.read") return false;
    try {
      const projection = await this.engine.projection();
      const known = (projection.messages ?? [])
        .filter((message) => message.threadId === command.threadId)
        .flatMap((message) => message.attachments ?? [])
        .find((attachment) => attachment.path === command.path);
      const result = await readThreadAttachment(known);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: {
            code: "invalid_request",
            message: error instanceof AttachmentError ? error.message : "The attachment could not be read.",
            retryable: false,
          },
        },
      });
    }
    return true;
  }

  /** The page an agent showed, for a phone, whose copy of the message leaves it out. */
  private async handleVisualRead(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type !== "thread.visual.read") return false;
    const visual = (await this.engine.projection()).messages?.find(
      (message) => message.threadId === command.threadId && message.messageId === command.messageId,
    )?.visual;
    const { commandId } = request;
    if (visual?.kind === "html") {
      const result: ThreadVisualData = { html: visual.html };
      send(client, { type: "response", response: { commandId, accepted: true, result } });
      return true;
    }
    const message = "That page is not part of the conversation.";
    send(client, {
      type: "response",
      response: { commandId, accepted: false, error: { code: "invalid_request", message, retryable: false } },
    });
    return true;
  }

  /**
   * The local servers chat agents started themselves, read from their steps and a port check, and the
   * commands they left running in the background, found among ZLI's own processes.
   */
  private async handleAgentServers(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (command.type === "devserver.stopBackground") {
      return this.handleStopRunning(client, request, "That command is no longer running.", async () =>
        stopBackgroundCommand(await this.engine.threadSteps([command.threadId]), command.threadId, command.activityId),
      );
    }
    if (command.type === "devserver.stopAgentServer") {
      return this.handleStopRunning(client, request, "ZLI could not stop that server.", async () =>
        this.agentServers.stop(await this.engine.threadSteps(command.threadIds), command.threadIds, command.port),
      );
    }
    if (command.type !== "devserver.agentServers") return false;
    try {
      const projection = await this.engine.threadSteps(command.threadIds);
      const [servers, background] = await Promise.all([
        // Without the ports or processes, ZLI cannot tell the chat's servers from other programs, so it names none.
        this.agentServers.find(projection, command.threadIds).catch(() => []),
        this.backgroundCommands.find(projection, command.threadIds).catch(() => []),
      ]);
      send(client, {
        type: "response",
        response: { commandId: request.commandId, accepted: true, result: { servers, background } },
      });
    } catch {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "internal", message: "ZLI could not check the agent's servers.", retryable: true },
        },
      });
    }
    return true;
  }

  private async handleStopRunning(
    client: WebSocket,
    request: RpcRequest,
    refusal: string,
    stop: () => Promise<boolean>,
  ): Promise<boolean> {
    try {
      const stopped = await stop();
      send(client, {
        type: "response",
        response: stopped
          ? { commandId: request.commandId, accepted: true, result: { stopped } }
          : {
              commandId: request.commandId,
              accepted: false,
              error: { code: "invalid_request", message: refusal, retryable: false },
            },
      });
    } catch {
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "internal", message: "ZLI could not stop it.", retryable: true },
        },
      });
    }
    return true;
  }

  /** Pull request commands run git and gh in the worktree and answer directly, outside the event log. */
  private async handlePullRequestCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isPullRequestCommand(command)) return false;
    try {
      const projection = await this.engine.projection();
      const result = await runPullRequestCommand(this.pullRequestService, projection, command, (worktree, branches) =>
        this.recordBranches(branchChanges(projection, worktree, branches)),
      );
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      const message =
        error instanceof PullRequestError
          ? error.message
          : `The pull request command failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`;
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message, retryable: false },
        },
      });
    }
    return true;
  }

  /** Staging, discard, and stash commands run git in the worktree and answer directly, outside the event log. */
  private async handleGitChangesCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isGitChangesCommand(command)) return false;
    try {
      const result = await runGitChangesCommand(this.gitChangesService, await this.engine.projection(), command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      const message =
        error instanceof GitChangesError
          ? error.message
          : `The Git command failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`;
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message, retryable: false },
        },
      });
    }
    return true;
  }

  /**
   * Git can switch or rename a worktree's branch outside the event log, so the branch it reports is
   * recorded through a command. A failure here leaves the old name until the next branch list.
   */
  private async recordBranches(changes: ReturnType<typeof branchChanges>): Promise<void> {
    for (const change of changes) {
      try {
        await this.engine.dispatchPromise({
          protocolVersion: 1,
          commandId: CommandId.parse(randomUUID()),
          command: { type: "worktree.branch", worktreeId: change.worktreeId, branch: change.branch },
        });
      } catch {
        // The Git action itself succeeded; the next branch list records the branch again.
      }
    }
  }

  /** Issue commands read GitHub or Linear and answer directly, outside the event log. */
  private async handleIssueCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isIssueCommand(command)) return false;
    try {
      const result = await runIssueCommand(this.issues, await this.engine.projection(), command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      const message =
        error instanceof IssueError
          ? error.message
          : `The issue command failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`;
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message, retryable: false },
        },
      });
    }
    return true;
  }

  /** Forge status runs each forge's CLI and answers directly, outside the event log. */
  private async handleForgeCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isForgeCommand(command)) return false;
    try {
      const result =
        command.type === "project.publish"
          ? await this.publish(command)
          : command.type === "project.clone"
            ? await cloneRepository({
                source: command.source,
                forge: command.forge,
                parent: command.parent,
                name: command.name,
              })
            : command.type === "forges.rescan"
              ? await this.forges.rescan()
              : await this.forges.status();
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      const message =
        error instanceof CloneError || error instanceof PublishError
          ? error.message
          : `The forge command failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`;
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message, retryable: true },
        },
      });
    }
    return true;
  }

  private async publish(command: Extract<ForgeCommand, { type: "project.publish" }>) {
    const projection = await this.engine.projection();
    const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === command.worktreeId);
    if (!worktree) throw new PublishError("Worktree does not exist.");
    const url = (
      await publishRepository(worktree.path, {
        forge: command.forge,
        owner: command.owner,
        name: command.name,
        private: command.private,
      })
    ).url;
    // The forge is there now; status checks run the CLIs again so pull requests show at once.
    void this.forges.rescan();
    return { url };
  }

  /** Turn diffs and restores read and write the worktree with Git and answer directly. */
  private async handleCheckpointCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const command = request.command;
    if (!isCheckpointCommand(command)) return false;
    const reject = (message: string) =>
      send(client, {
        type: "response",
        response: {
          commandId: request.commandId,
          accepted: false,
          error: { code: "invalid_request", message, retryable: false },
        },
      });
    if (!this.checkpoints) {
      reject("Turn changes are not available in this runtime.");
      return true;
    }
    try {
      const result = await this.checkpoints.run(command);
      send(client, { type: "response", response: { commandId: request.commandId, accepted: true, result } });
    } catch (error) {
      reject(
        error instanceof CheckpointError
          ? error.message
          : `The turn's changes could not be read: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
      );
    }
    return true;
  }

  /** A chat's package goes chunk by chunk through these answers, so none of it reaches the event log. */
  private async handleMoveCommand(client: WebSocket, request: RpcRequest): Promise<boolean> {
    const { command, commandId } = request;
    if (!isMoveCommand(command)) return false;
    try {
      if (!this.moves) throw new MoveError("This ZLI cannot move chats. Update it, then try again.");
      const result = await this.moves.run(command);
      send(client, { type: "response", response: { commandId, accepted: true, result } });
    } catch (error) {
      const known = error instanceof MoveError || error instanceof DomainError;
      const message = known
        ? error.message
        : `The chat could not be moved: ${redactSecrets(error instanceof Error ? error.message : String(error))}`;
      send(client, {
        type: "response",
        response: { commandId, accepted: false, error: { code: "invalid_request", message, retryable: !known } },
      });
    }
    return true;
  }

  /** Image bytes are written to disk before dispatch; the command that reaches the event log carries only paths. */
  private async storeAttachments(request: RpcRequest): Promise<RpcRequest> {
    const command = request.command;
    if (command.type === "thread.show") {
      if (!command.image) return request;
      const [image] = await storeThreadAttachments(this.attachmentsDir, command.threadId, [command.image]);
      return { ...request, command: { ...command, image } };
    }
    if (command.type === "buddy.chat.send" || command.type === "buddies.team.send") {
      if (!command.attachments || command.attachments.length === 0) return request;
      const folder =
        command.type === "buddy.chat.send" ? `buddy-${command.buddyId}` : `group-${command.groupId ?? "team"}`;
      const stored = await storeThreadAttachments(this.attachmentsDir, folder, command.attachments);
      const { attachments: _uploads, ...rest } = command;
      const text = withAttachedPaths(
        stored.map((file) => file.path),
        command.text,
      );
      return { ...request, command: { ...rest, text } };
    }
    if (command.type !== "thread.send" && command.type !== "thread.queue") return request;
    if (!command.attachments || command.attachments.length === 0) return request;
    const attachments = await storeThreadAttachments(this.attachmentsDir, command.threadId, command.attachments);
    return { ...request, command: { ...command, attachments } };
  }

  private async receive(
    client: WebSocket,
    raw: RawData,
    isAuthenticated: () => boolean,
    setAuthenticated: (value: boolean) => void,
    setUnsubscribe: (unsubscribe: () => void) => void,
    terminalSubscriptions: Map<string, TerminalSubscription>,
  ): Promise<void> {
    const size = Array.isArray(raw)
      ? raw.reduce((total, part) => total + part.length, 0)
      : raw instanceof ArrayBuffer
        ? raw.byteLength
        : raw.length;
    if (size > (isAuthenticated() ? MAX_FRAME_BYTES : MAX_UNAUTHENTICATED_FRAME_BYTES)) {
      sendError(client, { code: "invalid_request", message: "RPC frame is too large.", retryable: false });
      client.close(1009, "frame too large");
      return;
    }
    const text = raw.toString();
    if (Buffer.byteLength(text, "utf8") > MAX_FRAME_BYTES) {
      sendError(client, { code: "invalid_request", message: "RPC frame is too large.", retryable: false });
      client.close(1009, "frame too large");
      return;
    }
    let input: unknown;
    try {
      input = JSON.parse(text) as unknown;
    } catch {
      sendError(client, { code: "invalid_request", message: "RPC frame must be valid JSON.", retryable: false });
      client.close(1003, "invalid JSON");
      return;
    }
    const message = ClientWireMessage.safeParse(input);
    if (!message.success) {
      sendError(client, { code: "invalid_request", message: "RPC message failed validation.", retryable: false });
      return;
    }

    if (!isAuthenticated()) {
      if (message.data.type !== "hello") {
        sendError(client, { code: "unauthorized", message: "RPC hello required.", retryable: false });
        client.close(1008, "hello required");
        return;
      }
      if (!secureEqual(message.data.token, this.token)) {
        sendError(client, { code: "unauthorized", message: "Invalid RPC token.", retryable: false });
        client.close(1008, "unauthorized");
        return;
      }
      if (message.data.environmentId !== this.environment.environmentId) {
        sendError(client, { code: "environment_mismatch", message: "Wrong environment.", retryable: false });
        client.close(1008, "environment mismatch");
        return;
      }
      setAuthenticated(true);
      send(client, {
        type: "hello",
        protocolVersion: 1,
        environment: this.environment,
      });
      return;
    }

    switch (message.data.type) {
      case "command":
        if (this.terminalService && this.handleTerminalInput(client, message.data.request)) return;
        if (await this.handleAgentServers(client, message.data.request)) return;
        if (await this.handleFileCommand(client, message.data.request)) return;
        if (await this.handleAttachmentRead(client, message.data.request)) return;
        if (await this.handleVisualRead(client, message.data.request)) return;
        if (await this.handlePullRequestCommand(client, message.data.request)) return;
        if (await this.handleGitChangesCommand(client, message.data.request)) return;
        if (await this.handleIssueCommand(client, message.data.request)) return;
        if (await this.handleForgeCommand(client, message.data.request)) return;
        if (await this.handleCheckpointCommand(client, message.data.request)) return;
        if (await this.handleMoveCommand(client, message.data.request)) return;
        if (await this.handleProjectConfig(client, message.data.request)) return;
        if (await this.handleProjectBranch(client, message.data.request)) return;
        if (await this.handleThreadHistory(client, message.data.request)) return;
        if (await this.handleThreadSteps(client, message.data.request)) return;
        if (await this.handleSubAgentTranscript(client, message.data.request)) return;
        if (await this.handleSubAgentStop(client, message.data.request)) return;
        if (await this.handleMcpCommand(client, message.data.request)) return;
        if (await this.handleSecretCommand(client, message.data.request)) return;
        if (await this.handleSkillCommand(client, message.data.request)) return;
        if (await this.handlePluginCommand(client, message.data.request)) return;
        if (await this.handleAccountCommand(client, message.data.request)) return;
        if (await this.handleLimitsCommand(client, message.data.request)) return;
        if (await this.handleUsageCommand(client, message.data.request)) return;
        if (await this.handleAgentSettingsCommand(client, message.data.request)) return;
        if (await this.handleAcpCommand(client, message.data.request)) return;
        if (await this.handleHistoryCommand(client, message.data.request)) return;
        try {
          let request: RpcRequest;
          try {
            const own = (await this.secrets?.withoutForeignCodes(message.data.request)) ?? message.data.request;
            request = await this.storeAttachments(own);
          } catch (error) {
            if (!(error instanceof AttachmentError)) throw error;
            send(client, {
              type: "response",
              response: {
                commandId: message.data.request.commandId,
                accepted: false,
                error: { code: "invalid_request", message: error.message, retryable: false },
              },
            });
            return;
          }
          // An app card runs in the person's apps when answered, so only ZLI's own relay makes one: a client
          // (or a program holding the daemon token) cannot plant a card and then answer it.
          const scopeError =
            request.command.type === "thread.request" && isAppDraft(request.command.request.requestId)
              ? "App cards come only from ZLI's connected apps relay."
              : request.command.type === "thread.start" && request.command.carries !== undefined
                ? // It names an agent session on this computer, which may belong to a chat the client cannot see.
                  "Only a chat that arrives from another machine brings its agent's session."
                : request.command.type === "thread.user-input" && isSecretCard(request.command.requestId)
                  ? // An older phone app would send the secret itself this way, and this command is kept in the log.
                    "Update this app to answer a request for a secret, or answer it on the computer."
                  : request.command.type === "huddle.create" || request.command.type === "huddle.join"
                    ? huddleScopeError(
                        await this.engine.projection(),
                        request.command,
                        this.mcpServers?.list().agentScope ?? "project",
                      )
                    : undefined;
          if (scopeError) {
            send(client, {
              type: "response",
              response: {
                commandId: request.commandId,
                accepted: false,
                error: { code: "invalid_request", message: scopeError, retryable: false },
              },
            });
            return;
          }
          const receipt = await this.engine.dispatchPromise(await this.withoutMaskedAnswers(request));
          if (receipt.status === "accepted") {
            send(client, {
              type: "response",
              response: {
                commandId: message.data.request.commandId,
                accepted: true,
                ...(receipt.result ? { result: receipt.result } : {}),
              },
            });
          } else {
            send(client, {
              type: "response",
              response: {
                commandId: message.data.request.commandId,
                accepted: false,
                error: {
                  code: "invalid_request",
                  message: receipt.error?.message ?? "Command rejected.",
                  retryable: false,
                },
              },
            });
          }
        } catch (error) {
          sendError(client, {
            code: "internal",
            message: error instanceof Error ? error.message : "Command failed.",
            retryable: true,
          });
        }
        return;
      case "subscribe": {
        if (message.data.parkedSteps) this.parkedStepsClients.set(client, new Set());
        else this.parkedStepsClients.delete(client);
        if (message.data.keepsSteps) this.keepsStepsClients.add(client);
        else this.keepsStepsClients.delete(client);
        const unsubscribe = this.engine.subscribe((envelope) => {
          // The client folds this step in, so it holds some of the chat's steps from here on.
          if (envelope.event.type === "thread.activity.updated")
            this.parkedStepsClients.get(client)?.delete(envelope.event.activity.threadId);
          send(client, { type: "event", envelope });
        });
        setUnsubscribe(unsubscribe);
        try {
          const lastSequence = await this.sendSnapshot(client);
          // The snapshot already folds in every event up to its lastSequence; replaying those would make
          // a first subscribe send the whole event log for the client to discard as duplicates.
          const after = Math.max(message.data.afterSequence, lastSequence);
          for (const event of await this.engine.eventsAfter(after)) {
            send(client, { type: "event", envelope: event });
          }
        } catch (error) {
          sendError(client, {
            code: "internal",
            message: error instanceof Error ? error.message : "Subscription failed.",
            retryable: true,
          });
        }
        return;
      }
      case "projection.get":
        await this.sendSnapshot(client);
        return;
      case "terminal.attach": {
        if (!this.terminalService) {
          sendError(client, { code: "unavailable", message: "Terminal streaming is unavailable.", retryable: true });
          return;
        }
        const key = message.data.terminalId as string;
        const unsent = this.unsentSnapshots.get(client) ?? new Set();
        this.unsentSnapshots.set(client, unsent);
        // A client that reads slowly asks again until the snapshot arrives. Each one can be the whole scrollback,
        // so another is not queued behind the one on its way.
        if (unsent.has(key)) return;
        terminalSubscriptions.get(key)?.close();
        try {
          const attachment = this.terminalService.attach(TerminalId.parse(key), message.data.afterSequence);
          terminalSubscriptions.set(key, attachment.subscription);
          unsent.add(key);
          void send(client, { type: "terminal.snapshot", snapshot: attachment.snapshot }).then(() =>
            unsent.delete(key),
          );
          void pumpTerminal(client, key, attachment.subscription, terminalSubscriptions, unsent);
        } catch (error) {
          sendError(client, {
            code: "unavailable",
            message: error instanceof Error ? error.message : "Terminal attach failed.",
            retryable: true,
          });
        }
        return;
      }
      case "hello":
        sendError(client, { code: "invalid_request", message: "RPC hello was already completed.", retryable: false });
        return;
    }
  }
}

function isAccountCommand(command: RpcRequest["command"]): command is AccountCommand {
  return (ACCOUNT_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isLimitsCommand(command: RpcRequest["command"]): command is LimitsCommand {
  return (LIMITS_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isUsageCommand(command: RpcRequest["command"]): command is UsageCommand {
  return (USAGE_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isAgentSettingsCommand(command: RpcRequest["command"]): command is AgentSettingsCommand {
  return (AGENT_SETTINGS_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isHistoryCommand(command: RpcRequest["command"]): command is HistoryCommand {
  return (HISTORY_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isMcpCommand(command: RpcRequest["command"]): command is McpCommand {
  return (MCP_COMMAND_TYPES as readonly string[]).includes(command.type);
}

export type McpServerCommands = {
  list(): McpListResult;
  save(servers: readonly McpServerConfig[]): Promise<McpListResult>;
  setAgentAccess(access: AgentToolAccess): Promise<McpListResult>;
  setAgentScope(scope: AgentToolScope): Promise<McpListResult>;
  setToolLoading?(loading: McpToolLoading): Promise<McpListResult>;
  findTools?(command: { worktreeId?: string; query: string; limit?: number }): Promise<McpToolsFindResult>;
  callTool?(command: {
    worktreeId?: string;
    server: string;
    tool: string;
    arguments?: Record<string, unknown>;
  }): Promise<McpToolsCallResult>;
  signIn?(name: string): Promise<McpSignInStart>;
  waitForSignIn?(attemptId: string): Promise<McpListResult>;
  cancelSignIn?(attemptId: string): McpListResult;
  signOut?(name: string): Promise<McpListResult>;
  /** Rereads saved logins before a list, since connect bridges may have found one expired. */
  reloadSignIns?(): Promise<void>;
  test?(name: string): Promise<McpTestResult>;
  scanImports?(): Promise<McpImportResult>;
  appsStatus?(): Promise<ConnectedAppsStatus>;
  appsKey?(key: string): Promise<ConnectedAppsStatus>;
  appsConnect?(app: string): Promise<{ url: string }>;
  appsDisconnect?(accountId: string): Promise<ConnectedAppsStatus>;
};

function mcpFailurePrefix(command: McpCommand): string {
  if (command.type.startsWith("mcp.sign")) return "The sign-in did not go through.";
  if (command.type === "mcp.test") return "The test did not run.";
  if (command.type === "mcp.import.scan") return "ZLI could not look for servers in other apps.";
  if (command.type === "mcp.list") return "MCP servers could not be listed.";
  if (command.type === "mcp.tools.find") return "ZLI could not look up tools.";
  if (command.type === "mcp.tools.call") return "The tool call did not go through.";
  if (command.type.startsWith("mcp.apps")) return "Connected apps did not answer.";
  return "MCP servers were not saved.";
}

function runMcpCommand(
  store: McpServerCommands,
  command: McpCommand,
): Promise<
  | McpListResult
  | McpSignInStart
  | McpTestResult
  | McpImportResult
  | ConnectedAppsStatus
  | McpToolsFindResult
  | McpToolsCallResult
  | { url: string }
> {
  const missing = () => Promise.reject(new SignInError("Signing in is not available here."));
  const unavailable = (what: string) => Promise.reject(new McpRequestError(`${what} is not available here.`));
  switch (command.type) {
    case "mcp.list":
      return store.reloadSignIns
        ? store
            .reloadSignIns()
            .catch(() => undefined)
            .then(() => store.list())
        : Promise.resolve(store.list());
    case "mcp.save":
      return store.save(command.servers);
    case "mcp.agentAccess":
      return store.setAgentAccess(command.access);
    case "mcp.agentScope":
      return store.setAgentScope(command.scope);
    case "mcp.toolLoading":
      return store.setToolLoading ? store.setToolLoading(command.loading) : unavailable("Loading tools on demand");
    case "mcp.tools.find":
      return store.findTools
        ? store.findTools({
            query: command.query,
            ...(command.worktreeId ? { worktreeId: command.worktreeId } : {}),
            ...(command.limit ? { limit: command.limit } : {}),
          })
        : unavailable("Finding tools");
    case "mcp.tools.call":
      return store.callTool
        ? store.callTool({
            server: command.server,
            tool: command.tool,
            ...(command.worktreeId ? { worktreeId: command.worktreeId } : {}),
            ...(command.arguments ? { arguments: command.arguments } : {}),
          })
        : unavailable("Calling tools");
    case "mcp.signIn":
      return store.signIn ? store.signIn(command.name) : missing();
    case "mcp.signIn.wait":
      return store.waitForSignIn ? store.waitForSignIn(command.attemptId) : missing();
    case "mcp.signIn.cancel":
      return store.cancelSignIn ? Promise.resolve(store.cancelSignIn(command.attemptId)) : missing();
    case "mcp.signOut":
      return store.signOut ? store.signOut(command.name) : missing();
    case "mcp.test":
      return store.test ? store.test(command.name) : unavailable("Testing servers");
    case "mcp.import.scan":
      return store.scanImports ? store.scanImports() : unavailable("Importing servers");
    case "mcp.apps.status":
      return store.appsStatus ? store.appsStatus() : unavailable("Connected apps");
    case "mcp.apps.key":
      return store.appsKey ? store.appsKey(command.key) : unavailable("Connected apps");
    case "mcp.apps.connect":
      return store.appsConnect ? store.appsConnect(command.app) : unavailable("Connected apps");
    case "mcp.apps.disconnect":
      return store.appsDisconnect ? store.appsDisconnect(command.accountId) : unavailable("Connected apps");
  }
}

function isPluginCommand(command: RpcRequest["command"]): command is PluginCommand {
  return (PLUGIN_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isSecretCommand(command: RpcRequest["command"]): command is SecretCommand {
  return (SECRET_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isSkillCommand(command: RpcRequest["command"]): command is SkillCommand {
  return (SKILL_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isFileCommand(command: RpcRequest["command"]): command is FileCommand {
  return (FILE_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isPullRequestCommand(command: RpcRequest["command"]): command is PullRequestCommand {
  return (PULL_REQUEST_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isGitChangesCommand(command: RpcRequest["command"]): command is GitChangesCommand {
  return (GIT_CHANGES_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isForgeCommand(command: RpcRequest["command"]): command is ForgeCommand {
  return (FORGE_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isIssueCommand(command: RpcRequest["command"]): command is IssueCommand {
  return (ISSUE_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function isCheckpointCommand(command: RpcRequest["command"]): command is CheckpointCommand {
  return (CHECKPOINT_COMMAND_TYPES as readonly string[]).includes(command.type);
}

function fileErrorMessage(command: FileCommand, error: unknown): string {
  if (error instanceof FileServiceError) return error.message;
  const path = "path" in command ? command.path : undefined;
  const code = errorCode(error);
  if (path && code === "ENOENT") return `File not found: ${path}`;
  if (path && (code === "EACCES" || code === "EPERM")) return `Permission denied: ${path}`;
  if (path && code === "EISDIR") return `That path is a folder: ${path}`;
  if (path && (code === "EBUSY" || code === "ETXTBSY")) return `File is locked by another program: ${path}`;
  const detail = error instanceof Error ? error.message : "Unknown error.";
  const action =
    command.type === "files.write"
      ? "save"
      : command.type === "files.read" ||
          command.type === "files.readData" ||
          command.type === "files.readImage" ||
          command.type === "files.readVideo"
        ? "open"
        : command.type === "files.diff"
          ? "read the diff of"
          : command.type === "files.search"
            ? "search"
            : "list";
  return `Could not ${action}${path ? ` ${path}` : " files"}: ${detail}`;
}

function isLoopback(request: IncomingMessage): boolean {
  const address = request.socket.remoteAddress?.replace(/^::ffff:/u, "");
  return address === "127.0.0.1" || address === "::1";
}

function isAllowedUpgradeHeaders(request: IncomingMessage, boundPort: number | undefined): boolean {
  // Browsers always attach Origin on WebSocket upgrades; native RPC clients do not.
  if (request.headers.origin !== undefined) return false;
  const host = request.headers.host;
  if (host === undefined) return true;
  const normalized = host.toLowerCase();
  const allowedHosts = boundPort
    ? [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]
    : ["127.0.0.1", "localhost", "[::1]"];
  return allowedHosts.includes(normalized);
}

function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

/** Resolves once the message left this process, or the socket closed. */
function send(client: WebSocket, message: unknown): Promise<void> {
  if (client.readyState !== WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve) => client.send(JSON.stringify(message), () => resolve()));
}

function sendError(client: WebSocket, error: RuntimeError): void {
  send(client, { type: "error", error });
}

async function pumpTerminal(
  client: WebSocket,
  terminalId: string,
  subscription: TerminalSubscription,
  subscriptions: Map<string, TerminalSubscription>,
  unsentSnapshots: Set<string>,
): Promise<void> {
  try {
    while (subscriptions.get(terminalId) === subscription) {
      const message = await subscription.next();
      if (!message) return;
      // A client that reads slower than the terminal prints: the rest waits in the subscription, which is bounded
      // and has the client read the scrollback again when it overflows, instead of piling up in the socket.
      const behind = client.bufferedAmount > MAX_TERMINAL_BUFFERED_BYTES;
      // The client attaches once more when it reads this, and that attach must be answered.
      if (message.kind === "snapshot_required") unsentSnapshots.delete(terminalId);
      const written = send(client, { type: "terminal.stream", message });
      // After snapshot_required output is missing here, so nothing may follow it: the client attaches again and gets
      // the rest from there, the exit last.
      if (message.kind !== "chunk") return;
      if (behind) await written;
    }
  } finally {
    if (subscriptions.get(terminalId) === subscription) subscriptions.delete(terminalId);
    subscription.close();
  }
}
