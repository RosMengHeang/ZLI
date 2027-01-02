import { createHmac, randomBytes } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  type AgentLogin,
  BUDDY_HOMES_FOLDER,
  EnvironmentId,
  GROK_BUILD_LOGIN_ID,
  ListedProviderKind,
  type McpServerConfig,
  PLAN_LIMIT_PROVIDERS,
  USUAL_LOGIN_ACCOUNT_ID,
} from "@zli-v2/contracts";
import { CodexAppServerClient } from "@zli-v2/provider-codex";
import { grokBuildCatalog } from "@zli-v2/provider-cursor-agent";
import { AccountSignIns } from "./accounts/AccountSignIns.js";
import { AccountStore } from "./accounts/AccountStore.js";
import { readAgentLogin } from "./accounts/agentLogin.js";
import {
  type BrowserToolConfig,
  browserToolConfigFromEnv,
  type McpServerContext,
  type McpServerSpec,
  zliMcpServerSpecs,
} from "./browser-tool/browserTool.js";
import { removeZliFromUserSettings, syncAccountMcpServers } from "./browser-tool/mcpSettingsFiles.js";
import { ToolHostProcess } from "./browser-tool/toolHostProcess.js";
import { BuddyChatReactor } from "./buddies/BuddyChatReactor.js";
import { GoalReactor } from "./buddies/GoalReactor.js";
import { GroupReactor } from "./buddies/GroupReactor.js";
import { BuddyHomes } from "./buddies/homes.js";
import { ManageReactor } from "./buddies/ManageReactor.js";
import { RoutineReactor } from "./buddies/RoutineReactor.js";
import { TaskReactor } from "./buddies/TaskReactor.js";
import { TeamReactor } from "./buddies/TeamReactor.js";
import { TeamGit } from "./buddies/teamGit.js";
import { WatchJudge } from "./buddies/WatchJudge.js";
import { WatchReactor } from "./buddies/WatchReactor.js";
import { TurnCheckpoints } from "./checkpoints/TurnCheckpoints.js";
import { DaemonSupervisor, daemonEndpointPath } from "./daemon/DaemonSupervisor.js";
import { Database } from "./db/Database.js";
import { EventCompaction } from "./db/EventCompaction.js";
import { HistoryRetention } from "./db/HistoryRetention.js";
import { StepParking } from "./db/StepParking.js";
import { DevServerReactor } from "./devservers/DevServerReactor.js";
import { DiagnosticsReactor } from "./diagnostics/DiagnosticsReactor.js";
import { StructuredLogger } from "./diagnostics/StructuredLogger.js";
import { FileService } from "./files/FileService.js";
import { GitProcess } from "./git/GitProcess.js";
import { AgentHistoryScanner } from "./import/AgentHistoryScanner.js";
import { LegacyImportReactor } from "./import/LegacyImportReactor.js";
import { GitHubIssues } from "./issues/GitHubIssues.js";
import { GitLabIssues } from "./issues/GitLabIssues.js";
import { LinearIssues } from "./issues/LinearIssues.js";
import { type LimitTarget, mockLimits as mockPlanLimits, PlanLimits } from "./limits/PlanLimits.js";
import { freeResetUser, planLimitReader } from "./limits/readers.js";
import { followTurns } from "./limits/turnLimits.js";
import { AppsProxy } from "./mcp/AppsProxy.js";
import { ConnectedApps } from "./mcp/ConnectedApps.js";
import { McpServerStore } from "./mcp/McpServerStore.js";
import { GITHUB_OAUTH_CLIENT_ID } from "./mcp/signIn/github.js";
import { McpSignIns } from "./mcp/signIn/McpSignIns.js";
import { SignInBroker } from "./mcp/signIn/SignInBroker.js";
import { sealSignIns } from "./mcp/signIn/tokenFile.js";
import { projectionMetroEnv } from "./mobile/metroEnv.js";
import { keepsSessionFiles } from "./move/agentSessions.js";
import { MoveService } from "./move/MoveService.js";
import { AgentMessageReactor } from "./orchestration/AgentMessageReactor.js";
import { Engine } from "./orchestration/Engine.js";
import { PluginStore } from "./plugins/PluginStore.js";
import { AcpAgentStore } from "./providers/AcpAgentStore.js";
import { AcpRegistryClient } from "./providers/AcpRegistryClient.js";
import { AgentSettingsStore } from "./providers/AgentSettingsStore.js";
import { ChatTitler } from "./providers/ChatTitler.js";
import { ClaudeSubAgentTranscripts } from "./providers/ClaudeSubAgentTranscript.js";
import { codexSubAgentTranscript } from "./providers/codexSubAgent.js";
import { createDefaultCliProbe, discoverCliProviders, findAntigravityCli } from "./providers/discoverCliProviders.js";
import { IdleCompactor } from "./providers/IdleCompactor.js";
import { ProviderReactor } from "./providers/ProviderReactor.js";
import { ProviderService } from "./providers/ProviderService.js";
import { ReasoningMemory } from "./providers/ReasoningMemory.js";
import {
  createDynamicAcpAdapter,
  createProviderRegistry,
  type ProviderRegistryOptions,
} from "./providers/registerProviders.js";
import { agentTitleWriter } from "./providers/titleWriter.js";
import { UsageLimitResumer } from "./providers/UsageLimitResumer.js";
import { IN_HOST_BUNDLE, isMainModule } from "./remote/hostBundle.js";
import { ReviewReactor } from "./review/ReviewReactor.js";
import { ReviewService } from "./review/ReviewService.js";
import { RpcServer } from "./rpc/Server.js";
import { AgentSecretStore } from "./secrets/AgentSecretStore.js";
import { SecretBox } from "./secrets/SecretBox.js";
import { SecretRequests } from "./secrets/SecretRequests.js";
import { SkillStore } from "./skills/SkillStore.js";
import { type SkillCopyTarget, syncSkillCopies, worktreeRootOf, worktreeSkillDirs } from "./skills/skillCopies.js";
import { NodePtyFactory } from "./terminal/NodePtyFactory.js";
import { RemotePtyFactory } from "./terminal/RemotePtyFactory.js";
import { TerminalActivityReactor } from "./terminal/TerminalActivityReactor.js";
import { TerminalReactor } from "./terminal/TerminalReactor.js";
import { TerminalService } from "./terminal/TerminalService.js";
import { LivePrices } from "./usage/LivePrices.js";
import { usageSources } from "./usage/sources.js";
import { UsageLog } from "./usage/UsageLog.js";
import { UsageSettingsStore } from "./usage/UsageSettingsStore.js";
import { WorktreeAgentFiles } from "./worktrees/WorktreeAgentFiles.js";
import { WorktreeReactor } from "./worktrees/WorktreeReactor.js";
import { WorktreeService } from "./worktrees/WorktreeService.js";
import { WorktreeSetupRunner } from "./worktrees/WorktreeSetup.js";

/** Steps parked since the last time before windows are sent a projection without them. */
const PARKED_STEPS_WORTH_SENDING = 2_000;

export type RuntimeProcess = {
  database: Database;
  engine: Engine;
  server: RpcServer;
  worktreeReactor: WorktreeReactor;
  taskReactor: TaskReactor;
  routineReactor: RoutineReactor;
  terminalService: TerminalService;
  terminalReactor: TerminalReactor;
  daemonSupervisor: DaemonSupervisor;
  providerService: ProviderService;
  providerReactor: ProviderReactor;
  agentMessageReactor: AgentMessageReactor;
  reviewReactor: ReviewReactor;
  diagnosticsReactor: DiagnosticsReactor;
  legacyImportReactor: LegacyImportReactor;
  devServerReactor: DevServerReactor;
  terminalActivityReactor: TerminalActivityReactor;
  mcpServers: McpServerStore;
  skills: SkillStore;
  plugins: PluginStore;
  accounts: AccountStore;
  agentFiles: WorktreeAgentFiles;
  /** Settles once ZLI's entries from older versions are out of the person's own agent settings. */
  userSettingsCleanup: Promise<void>;
  token: string;
  close: () => Promise<void>;
};

/** How long startup waits for the terminal daemon to answer a stop for an interrupted setup. */
const DETACHED_STOP_WAIT_MS = 2_500;

export async function startRuntime(options: {
  databasePath: string;
  token?: string;
  environmentId?: string;
  label?: string;
  /** Lets agents drive ZLI's browser. Absent in tests and CLI runs, which then inject nothing. */
  browserTool?: BrowserToolConfig;
  /** The person's home directory, where agents keep their own settings. Defaults to the user's home. */
  userHome?: string;
  /**
   * False leaves the person's own agent settings untouched. Otherwise the MCP servers and skills older
   * versions copied there are removed once.
   */
  cleanUpUserSettings?: boolean;
  /** The key that seals secrets on disk, already taken out of the environment by `takeLaunchOptions`. */
  secrets?: SecretBox;
  keychainSlow?: boolean;
  noKeychain?: boolean;
  /** Told what startup is doing as it gets there, so a start that takes too long can say where it was. */
  onStage?: (stage: string) => void;
}): Promise<RuntimeProcess> {
  const stage = options.onStage ?? (() => undefined);
  // Taken before anything else runs, so no process started below (the terminal daemon, agents) inherits the key.
  const secrets = options.secrets ?? SecretBox.fromEnvironment();
  const keychainSlow = options.keychainSlow ?? SecretBox.keychainSlow();
  const noKeychain = options.noKeychain ?? SecretBox.noKeychain();
  const databasePath = resolve(options.databasePath);
  await mkdir(dirname(databasePath), { recursive: true });
  const token = options.token ?? randomBytes(32).toString("hex");
  const environment = {
    environmentId: EnvironmentId.parse(options.environmentId ?? "00000000-0000-4000-8000-000000000001"),
    label: options.label ?? "ZLI local environment",
    protocolVersion: 1 as const,
    capabilities: {
      eventReplay: true,
      worktrees: true,
      terminals: true,
      browser: true,
      structuredProviders: true,
    },
  };
  stage("opening the database");
  const database = new Database({ path: databasePath });
  const logger = new StructuredLogger();
  const engine = new Engine({ database, environment, logger });
  const daemonSupervisor = new DaemonSupervisor({ endpointPath: daemonEndpointPath(databasePath) });
  const terminalService = new TerminalService(new RemotePtyFactory({ connect: () => daemonSupervisor.connect() }));
  const worktreeSetup = new WorktreeSetupRunner(engine, terminalService);
  const worktreeReactor = new WorktreeReactor(engine, new WorktreeService(new GitProcess()), {
    setup: (context) => worktreeSetup.run(context),
  });
  const reviewReactor = new ReviewReactor(engine, new ReviewService(new GitProcess()));
  const browserTool = options.browserTool;
  // One process serves ZLI's tool servers to every agent; without it each agent starts three of its own.
  const toolHost =
    browserTool?.toolHostScript && process.env.ZLI_TOOL_HOST !== "0"
      ? new ToolHostProcess(
          { ...browserTool, toolHostScript: browserTool.toolHostScript },
          `${databasePath}.tool-host.json`,
          { log: (message, detail) => logger.record("warn", message, {}, detail ?? {}) },
        )
      : undefined;
  if (browserTool && toolHost) browserTool.toolHost = toolHost;
  const userHome = options.userHome ?? homedir();
  const cleanUpUserSettings = options.cleanUpUserSettings !== false;
  const log = (level: "info" | "warn", message: string, context: Record<string, unknown>) =>
    logger.record(level, message, {}, context);
  const agentFiles = new WorktreeAgentFiles({ statePath: join(dirname(databasePath), "worktree-files.json"), log });
  const mcpConfigDir = browserTool?.mcpConfigDir ?? join(dirname(databasePath), "mcp");
  const githubToken = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || undefined;
  // Loaded in wave 1: the MCP and skill stores read plugin parts in wave 2. The callbacks below run later.
  const plugins: PluginStore = new PluginStore({
    pluginsDir: join(dirname(databasePath), "plugins"),
    dataDir: join(dirname(databasePath), "plugin-data"),
    statePath: join(dirname(databasePath), "plugins.json"),
    githubToken,
    userServerNames: (): string[] => mcpServers.list().servers.map((server) => server.name),
    userSkillNames: (): Promise<string[]> => skills.libraryNames(),
    skillConflicts: (name): string[] => skills.conflictPaths(name),
    onChange: async (): Promise<void> => {
      await mcpServers.refresh();
      await skills.syncCopies();
    },
    exportSources: {
      skills: async (): Promise<Array<{ name: string; path: string }>> =>
        (await skills.libraryNames()).map((name) => ({ name, path: join(skills.libraryPath(), name) })),
      servers: (): McpServerConfig[] => mcpServers.list().servers,
    },
  });
  // Logins to MCP servers are sealed with the keychain key. Bridges get an access token from the broker instead.
  sealSignIns(secrets);
  const signInBroker = new SignInBroker();
  const signIns = new McpSignIns({
    dir: join(dirname(databasePath), "mcp-sign-in"),
    githubClientId: process.env.ZLI_GITHUB_CLIENT_ID?.trim() || GITHUB_OAUTH_CLIENT_ID,
  });
  // Agents reach Composio through a local stand-in that adds the key, so no agent ever holds the key.
  const appsProxy: AppsProxy = new AppsProxy({
    upstream: () => connectedApps.upstream(),
    // Anything that changes something in the person's apps waits for their answer on a card in the calling chat.
    decide: (call) => providerReactor.askAppAction(call),
  });
  const connectedApps: ConnectedApps = new ConnectedApps({
    path: join(dirname(databasePath), "connected-apps.json"),
    proxy: appsProxy,
    ...(secrets ? { box: secrets } : {}),
    ...(keychainSlow ? { keychainSlow: true } : {}),
    ...(noKeychain ? { noKeychain: true } : {}),
  });
  const agentSecrets = new AgentSecretStore({
    path: join(dirname(databasePath), "agent-secrets.json"),
    ...(secrets ? { box: secrets } : {}),
    ...(keychainSlow ? { keychainSlow: true } : {}),
  });
  const agentSettings = new AgentSettingsStore(join(dirname(databasePath), "agent-settings.json"));
  // The reasoning levels agents reported in earlier sessions, so a new chat offers them before its first message.
  const reasoningMemory = new ReasoningMemory(join(dirname(databasePath), "reasoning-levels.json"));
  // Wave 1: independent store loads, leftover file cleanup, and local HTTP brokers run concurrently.
  stage("loading settings and plugins");
  await Promise.all([
    agentFiles.load().then(() => agentFiles.removeAll().catch(() => undefined)),
    plugins.load(),
    signInBroker.start().catch(() => undefined),
    signIns.load(),
    connectedApps.load(),
    agentSecrets.load(),
    agentSettings.load(),
    reasoningMemory.load(),
  ]);
  const mcpServers: McpServerStore = new McpServerStore({
    path: join(dirname(databasePath), "mcp-servers.json"),
    ...(secrets ? { box: secrets } : {}),
    ...(keychainSlow ? { keychainSlow: true } : {}),
    apps: connectedApps,
    extraServers: (taken): McpServerConfig[] => plugins.mcpServers(taken),
    signIns,
    signInBroker,
    importFrom: { home: userHome },
    ...(browserTool?.connectScript
      ? { connectTool: { command: browserTool.command, script: browserTool.connectScript } }
      : {}),
  });
  // Every ready worktree gets the skills, so agents in chat and in terminals both find them.
  const skillTargets = async (): Promise<SkillCopyTarget[]> => {
    const projection = await engine.projection();
    const roots = [
      ...new Set(
        projection.worktrees.filter((worktree) => worktree.status === "ready").map((worktree) => worktree.path),
      ),
    ];
    const present = await Promise.all(roots.map(async (root) => ((await isDirectory(root)) ? [root] : [])));
    return present.flat().flatMap((root) =>
      worktreeSkillDirs().map(({ dir, agents }) => ({
        path: join(root, ...dir.split("/")),
        agents,
        root,
        prepare: async (names: readonly string[]) => {
          await agentFiles.hide(
            root,
            names.map((name) => `${dir}/${name}/`),
          );
          await agentFiles.makeDir(root, dir);
        },
      })),
    );
  };
  const skills = new SkillStore({
    libraryDir: join(dirname(databasePath), "skills"),
    statePath: join(dirname(databasePath), "skills.json"),
    home: userHome,
    githubToken,
    extraSkills: () => plugins.skills(),
    sync: async (list, owned, { quick }) =>
      syncSkillCopies(list, owned, await skillTargets(), { log, quick, rootOf: worktreeRootOf }),
  });
  // Wave 2: MCP servers and skills depend on wave 1 (plugins, sign-ins, connected apps, agentFiles).
  stage("loading MCP servers and skills");
  await Promise.all([mcpServers.load(), skills.load()]);
  const accountsDir = join(dirname(databasePath), "accounts");
  const accounts = new AccountStore({
    path: join(dirname(databasePath), "accounts.json"),
    dir: accountsDir,
    home: userHome,
    // A private config dir hides the user's own MCP settings, so agents that read servers only from there get ZLI's.
    syncMcp: (provider, configDir, owned) =>
      syncAccountMcpServers(
        provider,
        configDir,
        [...(browserTool ? zliMcpServerSpecs(browserTool) : []), ...mcpServers.specs()],
        owned,
      ),
  });
  // Wave 3: accounts sync MCP configs from the loaded MCP server store.
  stage("loading accounts");
  await accounts.load();
  const resolveAccount = (provider: Parameters<AccountStore["resolve"]>[0], accountId?: string) =>
    accounts.resolve(provider, accountId);
  // Servers limited to some projects are matched against the root of the worktree's project.
  const projectPathFor = async (worktreeId: string | undefined): Promise<string | undefined> => {
    if (!worktreeId) return undefined;
    const projection = await engine.projection();
    const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
    return worktree ? projection.projects.find((project) => project.projectId === worktree.projectId)?.path : undefined;
  };
  // The gateway starts a worktree's local servers in its folder and applies servers limited to some projects.
  mcpServers.setPlaceResolver(async (worktreeId) => {
    const projection = await engine.projection();
    const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
    const projectPath = worktree
      ? projection.projects.find((project) => project.projectId === worktree.projectId)?.path
      : undefined;
    return { ...(projectPath ? { projectPath } : {}), ...(worktree ? { worktreePath: worktree.path } : {}) };
  });
  const mcpOptions = {
    mcpServers: async ({ worktreeId, appsDirect }: McpServerContext): Promise<McpServerSpec[]> => {
      const projectPath = await projectPathFor(worktreeId).catch(() => undefined);
      return mcpServers.specs({
        ...(projectPath ? { projectPath } : {}),
        ...(worktreeId ? { worktreeId } : {}),
        ...(appsDirect ? { appsDirect } : {}),
      });
    },
    mcpConfigDir,
  };
  const writeWorktreeFile = (worktreePath: string, relPath: string, contents: string | undefined) =>
    agentFiles.writeFile(worktreePath, relPath, contents);
  // Off unless the person picked a shorter history in Settings; then old log entries go once a day.
  const historyRetention = new HistoryRetention(
    engine,
    () => agentSettings.read().historyRetentionDays,
    (message, detail) => logger.record("info", message, {}, detail),
  );
  historyRetention.start();
  const eventCompaction = new EventCompaction(engine, (message, detail) => logger.record("info", message, {}, detail));
  eventCompaction.start();
  const grokBuildDir = join(dirname(databasePath), "grok-build");
  const cliProbe = createDefaultCliProbe();
  if (!IN_HOST_BUNDLE && process.env.ZLI_TEST_PROVIDER !== "mock") {
    cliProbe.legacyGrok = process.env.ZLI_LEGACY_GROK_CLI === "1";
    if (process.env.CURSOR_API_KEY?.trim()) delete cliProbe.grokModelOutput;
    cliProbe.grokBuild = async () => {
      const entry = {
        provider: "cursor-agent",
        displayName: "Grok Build",
        status: "found",
        bundled: true,
        path: "Bundled SDK",
      } as const;
      try {
        const { login, models } = await grokBuildCatalog(grokBuildDir, process.env.CURSOR_API_KEY);
        return { ...entry, login, ...(models?.length ? { models: models.slice(0, 400) } : {}) };
      } catch {
        return entry;
      }
    };
  }
  const acpAgentStore = new AcpAgentStore(join(dirname(databasePath), "acp-agents.json"));
  const savedAcpAgents = await acpAgentStore.load();
  const acpRegistryClient = new AcpRegistryClient({
    cachePath: join(dirname(databasePath), "acp-registry-cache.json"),
    binsDir: join(dirname(databasePath), "acp-bins"),
  });
  cliProbe.savedAcpAgents = () => acpAgentStore.listSync();
  const suggestPrompts = () => agentSettings.read().suggestPrompts !== false;
  const subAgentTranscripts = new ClaudeSubAgentTranscripts();
  const subAgentRow = async (threadId: string, id: string) =>
    // Not the projection: it leaves out the steps of a chat that has been quiet for a while.
    (await engine.threadSteps([threadId])).activities.find(
      (step) => step.activityId === `${threadId}:${id}` && step.subAgent,
    );
  const findCodexAgent: NonNullable<ProviderRegistryOptions["findCodexAgent"]> = async (input) => {
    const row = await subAgentRow(input.threadId, input.agentThreadId);
    if (!row?.turnId || !row.subAgent) return undefined;
    const field = (key: string) => row.input?.find((entry) => entry.key === key)?.value;
    const prompt = field("prompt");
    const model = field("model");
    return { turnId: row.turnId, name: row.subAgent, ...(prompt ? { prompt } : {}), ...(model ? { model } : {}) };
  };
  const findClaudeAgent: NonNullable<ProviderRegistryOptions["findClaudeAgent"]> = async (input) => {
    const home = await agentHome("claude-code", input.accountId);
    const callId = home
      ? await subAgentTranscripts.callOf(input.agentId, { home, sessionId: input.sessionId, cwd: input.cwd })
      : undefined;
    if (!callId) return undefined;
    const activity = await subAgentRow(input.threadId, callId);
    if (!activity?.turnId) return undefined;
    return {
      turnId: activity.turnId,
      callId,
      name: "Agent",
      input: {
        ...Object.fromEntries((activity.input ?? []).map(({ key, value }) => [key, value])),
        description: activity.subAgent,
      },
    };
  };
  const providerRegistryOptions = {
    findClaudeAgent,
    findCodexAgent,
    ...(cliProbe.grokBuild ? { grokBuildDir } : {}),
    ...(browserTool ? { browserTool } : {}),
    ...mcpOptions,
    writeWorktreeFile,
    metroEnv: (worktreeId: string | undefined) => projectionMetroEnv(engine, worktreeId),
    instructionsDir: join(dirname(databasePath), "instructions"),
    privateDir: dirname(databasePath),
    suggestPrompts,
    acpAgents: savedAcpAgents,
  };
  const providerService = new ProviderService(
    createProviderRegistry(process.env, providerRegistryOptions),
    cliProbe,
    reasoningMemory,
  );
  // Started now so it overlaps server start and terminal restore; the first projection shares this run.
  void providerService.discoverProviders().catch(() => undefined);
  const resolveAgentCli = async (provider: string): Promise<string | undefined> => {
    const listed = ListedProviderKind.safeParse(provider);
    if (!listed.success) return undefined;
    // Grok Build comes with ZLI and has no CLI of its own; it replaces the old Grok CLI unless that one is asked for.
    if (cliProbe.grokBuild && (listed.data === "cursor-agent" || (listed.data === "grok" && !cliProbe.legacyGrok)))
      return undefined;
    // Only where this one CLI is: asking every CLI for its version and models would hold the terminal up.
    const [discovery] = await discoverCliProviders(cliProbe, { models: false, version: false, only: listed.data });
    return discovery?.status === "found" && !discovery.bundled && !discovery.chatOnly ? discovery.path : undefined;
  };
  const accountSignIns = new AccountSignIns({
    resolveCli: resolveAgentCli,
    resolveAccount: async (accountId) =>
      accountId === GROK_BUILD_LOGIN_ID
        ? { provider: "cursor-agent", dir: grokBuildDir, env: {} }
        : accounts.signInTarget(accountId),
    onGrokBuildChange: async (id) => {
      await providerService.stopGrokBuildAccount(id === GROK_BUILD_LOGIN_ID ? undefined : id);
      providerService.runProblems.clear("cursor-agent");
      await providerService.discoverProviders(true);
    },
    pty: new NodePtyFactory(),
  });
  const terminalReactor = new TerminalReactor(engine, terminalService, {
    resolveAgentCli,
    resolveAccount,
    writeWorktreeFile,
    ...(browserTool
      ? {
          browserTool: {
            ...browserTool,
            mcpConfigDir: join(browserTool.mcpConfigDir, "terminal"),
            ...(toolHost
              ? { toolHost: { endpoint: () => daemonSupervisor.terminalToolHost().catch(() => undefined) } }
              : {}),
          },
        }
      : {}),
    ...mcpOptions,
  });
  const checkpoints = new TurnCheckpoints(engine, new GitProcess({ maxOutputBytes: 4 * 1024 * 1024 }));
  const providerReactor = new ProviderReactor(engine, providerService, checkpoints, {
    resolveAccount,
    accounts: async () => {
      const { accounts: saved, problem } = await accounts.list();
      return problem ? undefined : saved;
    },
    // What the person sends from an app card, ZLI runs itself with the saved key.
    runApps: (tool, params) => appsProxy.run(tool, params),
    ...idleStopOption(process.env.ZLI_AGENT_IDLE_STOP_MS),
    ...warmLimitOption(process.env.ZLI_AGENT_WARM_LIMIT),
    // ZLI_AGENT_AUTO_RESUME=0 leaves a cut-off turn for the person, for tests of that path.
    ...(process.env.ZLI_AGENT_AUTO_RESUME === "0" ? { autoResume: false } : {}),
    attachmentsDir: join(dirname(databasePath), "attachments"),
    suggestPrompts,
  });
  /** Who an agent runs as here. An API key names no person, whatever sign-in lies beside it. */
  const agentLogin = async (provider: ListedProviderKind, accountId?: string): Promise<AgentLogin | undefined> => {
    const account = await resolveAccount(provider, accountId);
    const saved = (await accounts.list()).accounts.find((entry) => entry.id === account?.accountId);
    if (saved?.kind === "api-key") return { status: "signed-in", method: "api-key" };
    return readAgentLogin(provider, { home: userHome, env: { ...process.env, ...account?.env } });
  };
  /** Where an agent CLI keeps its sessions, for the account a chat runs under. */
  const agentHome = async (provider: ListedProviderKind, accountId?: string): Promise<string | undefined> => {
    if (!keepsSessionFiles(provider)) return undefined;
    const [variable, folder] =
      provider === "codex" ? (["CODEX_HOME", ".codex"] as const) : (["CLAUDE_CONFIG_DIR", ".claude"] as const);
    const account = await resolveAccount(provider, accountId);
    return account?.env[variable] || process.env[variable]?.trim() || join(userHome, folder);
  };
  const moves = new MoveService({
    engine,
    git: new GitProcess({ maxOutputBytes: 64 * 1024 * 1024 }),
    dir: join(dirname(databasePath), "moves"),
    projectsDir: join(userHome, "zli-projects"),
    attachmentsDir: join(dirname(databasePath), "attachments"),
    agentHome,
    login: agentLogin,
    logins: async (provider) => {
      const saved = (await accounts.list()).accounts.filter((account) => account.provider === provider);
      const usual = {
        id: USUAL_LOGIN_ACCOUNT_ID,
        label: "Usual login",
        default: !saved.some((account) => account.default),
      };
      return Promise.all(
        [usual, ...saved].map(async (account) => {
          const email = (await agentLogin(provider, account.id))?.email;
          return {
            accountId: account.id,
            label: account.label,
            default: account.default === true,
            ...(email ? { email } : {}),
          };
        }),
      );
    },
    setup: (context) => worktreeSetup.run(context),
  });
  void moves.sweep().catch((error: unknown) => logger.record("warn", "Old moves were not cleared", {}, { error }));
  const agentMessageReactor = new AgentMessageReactor(engine);
  const diagnosticsReactor = new DiagnosticsReactor(engine, logger);
  const legacyImportReactor = new LegacyImportReactor(engine);
  const devServerReactor = new DevServerReactor(engine, terminalService);
  const terminalActivityReactor = new TerminalActivityReactor(engine, terminalService);
  const linearIssues = new LinearIssues({ keyPath: join(dirname(databasePath), "linear-key.json") });
  const mockLimits = process.env.ZLI_TEST_PROVIDER === "mock";
  const resolveAntigravity = async () => findAntigravityCli(createDefaultCliProbe());
  const connectCodex = (command: string, codexHome: string | undefined) =>
    CodexAppServerClient.connect({ command, ...(codexHome ? { env: { CODEX_HOME: codexHome } } : {}) });
  const readLimits = planLimitReader({
    home: userHome,
    grokBuildDir,
    resolveCli: resolveAgentCli,
    resolveAntigravity,
    connectCodex,
  });
  const mock = mockLimits ? mockPlanLimits() : undefined;
  let usageLimitResumer: UsageLimitResumer | undefined;
  const idleCompactor = new IdleCompactor(engine, {
    // Shorter for tests, which cannot wait out a real break.
    ...(process.env.ZLI_IDLE_COMPACT_AWAY_MS ? { minAwayMs: Number(process.env.ZLI_IDLE_COMPACT_AWAY_MS) } : {}),
  });
  const planLimits = new PlanLimits({
    // The usual login shows only when its provider is available; the harness has no real CLIs, so it shows all.
    targets: async (): Promise<LimitTarget[]> => {
      const discovered = mockLimits ? undefined : await providerService.discoverProviders();
      const usual = PLAN_LIMIT_PROVIDERS.flatMap((provider) =>
        mockLimits || discovered?.some((entry) => entry.provider === provider && entry.status === "found")
          ? [{ provider, accountId: USUAL_LOGIN_ACCOUNT_ID }]
          : [],
      );
      return [...usual, ...accounts.limitTargets()];
    },
    read: mock?.read ?? readLimits,
    useReset: mock?.useReset ?? freeResetUser({ resolveCli: resolveAgentCli, connectCodex }),
    ...(mockLimits ? {} : { cachePath: join(dirname(databasePath), "plan-limits-cache.json"), waitMs: 1_500 }),
  });
  const unfollowTurns = followTurns(engine, planLimits);
  // Token use comes from each agent's session logs, in the usual homes, saved accounts, and other homes found.
  const usageSettings = new UsageSettingsStore(join(dirname(databasePath), "usage-settings.json"));
  const livePrices = new LivePrices({
    path: join(dirname(databasePath), "usage-prices.json"),
    enabled: process.env.ZLI_USAGE_LIVE_PRICES !== "0",
  });
  const usageLog = new UsageLog({
    historyPath: join(dirname(databasePath), "usage-history.json"),
    settings: () => usageSettings.read(),
    prices: () => livePrices.read(),
    home: userHome,
    sources: usageSources({
      home: userHome,
      env: process.env,
      platform: process.platform,
      saved: () => accounts.usageHomes(),
    }),
    onIdle: () => livePrices.release(),
  });
  const buddyHomes = new BuddyHomes(engine, join(dirname(databasePath), BUDDY_HOMES_FOLDER));
  // Auto steers away from logins near their plan limit, from readings ZLI already keeps.
  const providerUsage = async () => {
    const used = new Map<string, number>();
    const { readings } = await planLimits.readKnown();
    for (const reading of readings) {
      if (reading.accountId !== USUAL_LOGIN_ACCOUNT_ID) continue;
      const most = Math.max(0, ...reading.windows.map((window) => window.usedPercent));
      used.set(reading.provider, Math.max(used.get(reading.provider) ?? 0, most));
    }
    return used;
  };
  const watchJudge = new WatchJudge(engine, {
    homes: buddyHomes,
    providers: () => providerService.discoverProviders(),
    usage: providerUsage,
  });
  const taskReactor = new TaskReactor(engine, {
    decide: (state, reader, ask, signal) => watchJudge.decide(state, reader, ask, signal),
    changes: providerReactor,
    git: new TeamGit(new GitProcess()),
    homes: buddyHomes,
    providers: () => providerService.discoverProviders(),
    usage: providerUsage,
    onError: (error) =>
      log("warn", "buddies.task", { message: error instanceof Error ? error.message : String(error) }),
  });
  const buddyChatReactor = new BuddyChatReactor(engine, {
    homes: buddyHomes,
    providers: () => providerService.discoverProviders(),
    usage: providerUsage,
    onError: (error) =>
      log("warn", "buddies.chat", { message: error instanceof Error ? error.message : String(error) }),
  });
  const goalReactor = new GoalReactor(engine, {
    onError: (error) =>
      log("warn", "buddies.goal", { message: error instanceof Error ? error.message : String(error) }),
  });
  const teamReactor = new TeamReactor(engine, {
    git: new TeamGit(new GitProcess()),
    onError: (error) =>
      log("warn", "buddies.team", { message: error instanceof Error ? error.message : String(error) }),
  });
  // The homes project is there from the start, so a buddy can hand a web job out before any buddy chatted.
  void engine
    .projection()
    .then((state) => ((state.buddies ?? []).length > 0 ? buddyHomes.project(state) : undefined))
    .catch((error: unknown) =>
      log("warn", "buddies.home", { message: error instanceof Error ? error.message : String(error) }),
    );
  const routineReactor = new RoutineReactor(engine, {
    onError: (error) =>
      log("warn", "buddies.routine", { message: error instanceof Error ? error.message : String(error) }),
  });
  const watchReactor = new WatchReactor(engine, {
    judge: (state, primary, items, signal) => watchJudge.judge(state, primary, items, signal),
    onError: (error) =>
      log("warn", "buddies.watch", { message: error instanceof Error ? error.message : String(error) }),
  });
  const manageReactor = new ManageReactor(engine, {
    decide: (state, primary, ask, signal) => watchJudge.decide(state, primary, ask, signal),
    saving: (threadId) => providerReactor.savingChanges(threadId),
    onError: (error) =>
      log("warn", "buddies.manage", { message: error instanceof Error ? error.message : String(error) }),
  });
  const groupReactor = new GroupReactor(engine, {
    onError: (error) =>
      log("warn", "buddies.group", { message: error instanceof Error ? error.message : String(error) }),
  });
  const secretRequests = new SecretRequests({ store: agentSecrets, engine, git: new GitProcess() });
  const forgetRemovedProjects = () =>
    secretRequests.forgetRemovedProjects().catch((error: unknown) =>
      // Kept sealed on disk until the next start tries again; nothing can use them meanwhile.
      log("warn", "secrets.forget", { message: error instanceof Error ? error.message : String(error) }),
    );
  const server = new RpcServer({
    engine,
    environment,
    token,
    terminalService,
    discoverProviders: () => providerService.discoverProviders(),
    acpAgents: {
      listRegistry: (refresh) => acpRegistryClient.list(refresh),
      list: () => acpAgentStore.list(),
      addRegistry: async (registryId) => {
        const { agent, launch } = await acpRegistryClient.resolveAndInstall(registryId);
        const saved = await acpAgentStore.saveRegistryAgent({
          registryId: agent.id,
          name: agent.name,
          ...(agent.description ? { description: agent.description } : {}),
          ...(agent.version ? { version: agent.version } : {}),
          ...(agent.icon ? { iconUrl: agent.icon } : {}),
          command: launch.command,
          args: launch.args,
          ...(launch.env ? { env: launch.env } : {}),
        });
        providerService.registerAdapter(createDynamicAcpAdapter(saved, providerRegistryOptions));
        return saved;
      },
      saveCustom: async (input) => {
        const saved = await acpAgentStore.saveCustomAgent(input);
        providerService.registerAdapter(createDynamicAcpAdapter(saved, providerRegistryOptions));
        return saved;
      },
      remove: async (id) => {
        const removed = await acpAgentStore.remove(id);
        await providerService.unregisterAdapter(id);
        return removed;
      },
    },
    attachmentsDir: join(dirname(databasePath), "attachments"),
    fileService: new FileService({ droidHomes: { userHome, accountsDir } }),
    checkpoints,
    moves,
    mcpServers,
    holdAnswers: (requestId, answers) => providerReactor.holdAnswers(requestId, answers),
    secrets: secretRequests,
    issues: { github: new GitHubIssues(), gitlab: new GitLabIssues(), linear: linearIssues },
    skills,
    plugins,
    accounts,
    accountSignIns,
    limits: planLimits,
    onLimitsReset: (login) => void usageLimitResumer?.limitsReset(login).catch(() => undefined),
    usage: {
      read: (range, timeZone) => usageLog.read(range, timeZone),
      readSettings: () => usageSettings.read(),
      saveSettings: (settings) => usageSettings.save(settings),
    },
    agentSettings: {
      read: () => agentSettings.read(),
      save: async (settings) => {
        const saved = await agentSettings.save(settings);
        if (saved.suggestPrompts === false) await providerReactor.clearSuggestions();
        return saved;
      },
      idleCompact: (plan) => idleCompactor.setPlan(plan),
    },
    subAgentTranscript: async (thread, request, cwd) => {
      if (thread.provider === "codex") {
        const agentId = request.activityId.slice(thread.threadId.length + 1);
        if (!(await subAgentRow(thread.threadId, agentId))) return { state: "none" };
        const account = await resolveAccount("codex", thread.accountId);
        const turns = await providerService.readSubAgent("codex", {
          agentThreadId: agentId,
          ...(account ? { account } : {}),
        });
        return codexSubAgentTranscript(turns, { threadId: thread.threadId, agentId, cwd, known: request.known });
      }
      if (thread.provider !== "claude-code" || !thread.providerSessionId) return { state: "none" };
      const home = await agentHome(thread.provider, thread.accountId);
      if (!home) return { state: "none" };
      return subAgentTranscripts.read(request, { home, sessionId: thread.providerSessionId, cwd });
    },
    stopSubAgent: ({ threadId, activityId }) =>
      providerService.stopSubAgent({
        threadId,
        activityId: activityId.startsWith(`${threadId}:`) ? activityId.slice(threadId.length + 1) : activityId,
      }),
    history: new AgentHistoryScanner({ home: userHome, env: process.env }),
    refreshProviders: () => providerService.discoverProviders(true),
    clearProviderProblem: (provider) => providerService.runProblems.clear(provider),
    onProvidersChanged: (listener) => providerService.onProvidersChanged(listener),
  });
  // Quiet chats' tool steps leave memory here, and the windows once enough of them did to be worth a new projection.
  let parkedSinceSent = 0;
  const stepParking = new StepParking(engine, {
    onParked: (steps) => {
      parkedSinceSent += steps;
      if (parkedSinceSent < PARKED_STEPS_WORTH_SENDING) return;
      parkedSinceSent = 0;
      void server.sendParkedSteps().catch(() => undefined);
    },
    log: (message, detail) => logger.record("warn", message, {}, detail),
  });
  stepParking.start();
  // Before the server accepts commands, so a setup started by a new request is never mistaken for a stale one.
  stage("checking worktree setups");
  await worktreeSetup.reconcile(async (terminalId) => {
    const connection = await daemonSupervisor.connect();
    const timer = setTimeout(() => connection.close(), DETACHED_STOP_WAIT_MS);
    try {
      await connection.request({ type: "terminal.stop", terminalId, force: true });
    } finally {
      clearTimeout(timer);
      connection.close();
    }
  });
  // Before the server accepts commands, so a stop that arrives early waits for its terminal instead of missing it.
  stage("reading terminals to restore");
  await terminalReactor.startRestore();
  stage("opening its local port");
  await server.start();
  stage("checking chats from the last session");
  await providerReactor.reconcileOrphanedThreads();
  await forgetRemovedProjects();
  usageLimitResumer = new UsageLimitResumer(engine);
  const chatTitler = new ChatTitler(
    engine,
    process.env.ZLI_TEST_PROVIDER === "mock"
      ? async () => undefined
      : agentTitleWriter({
          setting: () => agentSettings.read().chatTitles,
          discover: () => providerService.knownProviders(),
          resolveAccount,
          ask: (question) => providerService.ask(question),
          cwd: join(dirname(databasePath), "titles"),
        }),
    {
      agentEvents: (listener) => providerService.subscribe(listener),
      useAgentTitles: () => agentSettings.read().chatTitles === undefined,
      onFailure: (detail) => logger.record("warn", "A chat title could not be made.", {}, detail),
    },
  );
  const unsubscribeWorktrees = engine.subscribe((envelope) => {
    const event = envelope.event;
    if (event.type === "project.archived") void forgetRemovedProjects();
    if (
      (event.type === "worktree.status.changed" && event.status === "ready") ||
      event.type === "worktree.imported" ||
      event.type === "worktree.removed" ||
      event.type === "worktree.archived"
    ) {
      void skills.syncCopies({ quick: true }).catch(() => undefined);
    }
  });
  void skills.syncCopies().catch(() => undefined);
  // In the background: none of this is needed to serve the UI.
  const userSettingsCleanup: Promise<void> = cleanUpUserSettings
    ? Promise.all([
        mcpServers.cleanUpUserSettings((owned) => removeZliFromUserSettings(owned, { home: userHome, log })),
        skills.cleanUpUserFolders(async (owned) => (await syncSkillCopies([], owned, [], { log })).owned),
      ]).then(
        () => undefined,
        () => undefined,
      )
    : Promise.resolve();
  return {
    database,
    engine,
    server,
    worktreeReactor,
    taskReactor,
    routineReactor,
    terminalService,
    terminalReactor,
    daemonSupervisor,
    providerService,
    providerReactor,
    agentMessageReactor,
    reviewReactor,
    diagnosticsReactor,
    legacyImportReactor,
    devServerReactor,
    terminalActivityReactor,
    mcpServers,
    skills,
    plugins,
    accounts,
    agentFiles,
    userSettingsCleanup,
    token,
    close: async () => {
      worktreeSetup.stop();
      historyRetention.stop();
      eventCompaction.stop();
      stepParking.stop();
      toolHost?.stop();
      signIns.close();
      agentSecrets.close();
      accountSignIns.dispose();
      unsubscribeWorktrees();
      await server.stop();
      await usageLog.flush();
      await userSettingsCleanup;
      await mcpServers.waitForIdle();
      await mcpServers.closeGateway();
      await linearIssues.waitForIdle();
      await plugins.waitForIdle();
      await skills.waitForIdle();
      await accounts.waitForIdle();
      await worktreeReactor.waitForIdle();
      await terminalReactor.waitForIdle();
      await reviewReactor.waitForIdle();
      await providerReactor.waitForIdle();
      await checkpoints.waitForIdle();
      await agentMessageReactor.waitForIdle();
      await diagnosticsReactor.waitForIdle();
      await legacyImportReactor.waitForIdle();
      routineReactor.stop();
      watchReactor.stop();
      manageReactor.stop();
      groupReactor.stop();
      goalReactor.stop();
      teamReactor.stop();
      taskReactor.stop();
      buddyChatReactor.stop();
      await routineReactor.waitForIdle();
      await watchReactor.waitForIdle();
      await manageReactor.waitForIdle();
      await groupReactor.waitForIdle();
      await goalReactor.waitForIdle();
      await teamReactor.waitForIdle();
      await taskReactor.waitForIdle();
      await buddyChatReactor.waitForIdle();
      // After the terminals and chats settle, so no launch writes a file once these are gone.
      await skills.removeCopies().catch(() => undefined);
      await agentFiles.removeAll().catch(() => undefined);
      worktreeReactor.stop();
      terminalReactor.stop();
      reviewReactor.stop();
      await appsProxy.stop();
      await signInBroker.stop();
      providerReactor.stop();
      usageLimitResumer?.stop();
      idleCompactor.stop();
      unfollowTurns();
      chatTitler.stop();
      checkpoints.stop();
      agentMessageReactor.stop();
      diagnosticsReactor.stop();
      legacyImportReactor.stop();
      devServerReactor.stop();
      await devServerReactor.waitForIdle();
      terminalActivityReactor.stop();
      await terminalActivityReactor.waitForIdle();
      await providerService.stopAll();
      providerService.dispose();
      await engine.flushProjection();
      database.close();
    },
  };
}

/**
 * Reads the server's launch settings from `env` and deletes the runtime token from it. Agents, git
 * hooks, terminals, and MCP servers inherit this environment, and with the token any of them could
 * connect to the runtime and run its commands.
 */
export function takeLaunchOptions(env: NodeJS.ProcessEnv): Parameters<typeof startRuntime>[0] {
  const token = env.ZLI_RUNTIME_TOKEN;
  delete env.ZLI_RUNTIME_TOKEN;
  // The sealing key goes the same way: only this process holds it, for the connected-apps relay.
  const secrets = SecretBox.fromEnvironment(env);
  const keychainSlow = SecretBox.keychainSlow(env);
  const noKeychain = SecretBox.noKeychain(env);
  const browserTool = browserToolConfigFromEnv(env);
  const callerKey = env.ZLI_CALLER_KEY;
  delete env.ZLI_CALLER_KEY;
  if (browserTool && callerKey) {
    browserTool.callerProof = (worktreeId, threadId) =>
      createHmac("sha256", callerKey)
        .update(JSON.stringify([worktreeId, threadId]))
        .digest("base64url");
  }
  // A remote host's launcher keeps one environment id per host, so the desktop app tells that runtime apart
  // from this computer's and notices when the host's runtime was replaced.
  const environmentId = env.ZLI_ENVIRONMENT_ID?.trim();
  const label = env.ZLI_ENVIRONMENT_LABEL?.trim();
  return {
    databasePath: env.ZLI_DATABASE_PATH ?? "./.zli/runtime.sqlite",
    ...(token ? { token } : {}),
    ...(environmentId ? { environmentId } : {}),
    ...(label ? { label } : {}),
    ...(secrets ? { secrets } : {}),
    ...(keychainSlow ? { keychainSlow } : {}),
    ...(noKeychain ? { noKeychain } : {}),
    ...(browserTool ? { browserTool } : {}),
    cleanUpUserSettings: env.ZLI_BROWSER_USER_SETTINGS !== "0",
  };
}

async function main(): Promise<void> {
  const descriptorPath = process.env.ZLI_RUNTIME_DESCRIPTOR_PATH;
  delete process.env.ZLI_RUNTIME_DESCRIPTOR_PATH;
  const runtime = await startRuntime({
    ...takeLaunchOptions(process.env),
    onStage: (startup) => process.stdout.write(`${JSON.stringify({ startup })}\n`),
  });
  const descriptor = JSON.stringify({ url: runtime.server.url(), token: runtime.token });
  // A runtime started detached on a remote host has nobody reading its stdout, so its launcher reads this file.
  if (descriptorPath) await writeFile(descriptorPath, `${descriptor}\n`, { encoding: "utf8", mode: 0o600 });
  else process.stdout.write(`${descriptor}\n`);
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void runtime.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // The desktop app ends this pipe to stop the server, because Windows has no SIGTERM to send. The pipe
  // also ends when the app crashes, so agents are stopped instead of left running.
  if (process.env.ZLI_RUNTIME_STOP_ON_STDIN_END === "1") {
    process.stdin.once("end", shutdown);
    process.stdin.resume();
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  void main();
}

/** ZLI_AGENT_IDLE_STOP_MS overrides how long an idle agent keeps its process, for tests and benchmarks. */
function idleStopOption(value: string | undefined): { idleStopMs?: number } {
  const ms = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isFinite(ms) && ms >= 0 ? { idleStopMs: ms } : {};
}

/** ZLI_AGENT_WARM_LIMIT overrides how many idle agents keep their process, for tests and benchmarks. */
function warmLimitOption(value: string | undefined): { maxWarmAgents?: number } {
  const count = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isInteger(count) && count >= 0
    ? { maxWarmAgents: count }
    : {};
}
