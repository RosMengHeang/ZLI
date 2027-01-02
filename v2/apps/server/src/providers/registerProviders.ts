import { homedir } from "node:os";
import { join } from "node:path";

import {
  BUDDY_TOOL_NAMES,
  isPanelTool,
  runsWithoutAsking,
  type SavedAcpAgent,
  savedPermission,
} from "@zli-v2/contracts";
import { AcpProviderError } from "@zli-v2/provider-acp";
import { type ClaudeAgentCall, ClaudeCodeClient, ClaudeProviderError } from "@zli-v2/provider-claude-code";
import { CodexAppServerClient, CodexProviderError } from "@zli-v2/provider-codex";
import {
  CursorAgentClient,
  CursorProviderError,
  GrokBuildClient,
  SDK_SESSION_PREFIX,
} from "@zli-v2/provider-cursor-agent";
import { DroidClient, DroidProviderError } from "@zli-v2/provider-droid";
import {
  AGENT_MCP_SERVER,
  agentEnv,
  agentZliMcpServerSpecs,
  type BrowserToolConfig,
  bindAgentCaller,
  codexServerConfig,
  type McpServerContext,
  type McpServerSource,
  type McpServerSpec,
  writeAgentMcpConfig,
} from "../browser-tool/browserTool.js";
import { FileService } from "../files/FileService.js";
import { liftAppsHeader } from "../mcp/ConnectedApps.js";
import { liftHeaderEnv, liftSecretEnv } from "../mcp/McpServerStore.js";
import { type WorktreeFileWriter, writeProjectMcpFile } from "../terminal/agentLaunch.js";
import { agentFolderTrust } from "../terminal/agentTrust.js";
import {
  AcpProviderAdapter,
  type AcpProviderConfig,
  type AcpProviderKind,
  type MetroEnvSource,
} from "./AcpProviderAdapter.js";
import { ClaudeCodeProviderAdapter } from "./ClaudeCodeProviderAdapter.js";
import { CodexProviderAdapter, type CodexSubAgentRow } from "./CodexProviderAdapter.js";
import { CursorAgentProviderAdapter } from "./CursorAgentProviderAdapter.js";
import { bareCodexConfig } from "./codexBare.js";
import { DroidProviderAdapter } from "./DroidProviderAdapter.js";
import {
  type CliProbe,
  createDefaultCliProbe,
  discoverCliProviders,
  missingReason,
  resolveBareCommand,
  vibeAcpCommand,
} from "./discoverCliProviders.js";
import { applyLoginShellPath } from "./loginShellPath.js";
import { MockProviderAdapter } from "./MockProviderAdapter.js";
import { type ProviderAccount, ProviderRegistry } from "./ProviderService.js";
import { writeZliInstructions } from "./zliInstructions.js";

export async function resolveClaudeCommand(probe: CliProbe = createDefaultCliProbe()): Promise<string> {
  // Only this agent's path: starting a chat must not run every installed CLI's --version.
  const discovered = await discoverCliProviders(probe, { models: false, version: false, only: "claude-code" });
  const claude = discovered.find((entry) => entry.provider === "claude-code");
  if (claude?.status === "found") return claude.path;
  throw new ClaudeProviderError(
    "cli_missing",
    claude?.status === "missing" ? claude.reason : missingReason("claude-code", "Claude Code", probe.platform),
  );
}

export async function resolveCodexCommand(probe: CliProbe = createDefaultCliProbe()): Promise<string> {
  // Only this agent's path: starting a chat must not run every installed CLI's --version.
  const discovered = await discoverCliProviders(probe, { models: false, version: false, only: "codex" });
  const codex = discovered.find((entry) => entry.provider === "codex");
  if (codex?.status === "found") return codex.path;
  throw new CodexProviderError(
    "cli_missing",
    codex?.status === "missing" ? codex.reason : missingReason("codex", "Codex", probe.platform),
  );
}

export async function resolveCursorCommand(probe: CliProbe = createDefaultCliProbe()): Promise<string> {
  // Only this agent's path: starting a chat must not run every installed CLI's --version.
  const discovered = await discoverCliProviders(probe, { models: false, version: false, only: "cursor-agent" });
  const cursor = discovered.find((entry) => entry.provider === "cursor-agent");
  if (cursor?.status === "found") return cursor.path;
  throw new CursorProviderError(
    "cli_missing",
    cursor?.status === "missing" ? cursor.reason : missingReason("cursor-agent", "Grok Build", probe.platform),
  );
}

export async function resolveDroidCommand(probe: CliProbe = createDefaultCliProbe()): Promise<string> {
  // Only this agent's path: starting a chat must not run every installed CLI's --version.
  const discovered = await discoverCliProviders(probe, { models: false, version: false, only: "droid" });
  const droid = discovered.find((entry) => entry.provider === "droid");
  if (droid?.status === "found") return droid.path;
  throw new DroidProviderError(
    "cli_missing",
    droid?.status === "missing" ? droid.reason : missingReason("droid", "Droid", probe.platform),
  );
}

/**
 * Chat-mode launch for every ACP agent. Gemini CLI before 0.33.0 only knew
 * --experimental-acp; current releases deprecate it in favor of --acp.
 *
 * Compaction, as Orca drives the same agents: the agent's own command goes as an ordinary prompt.
 *
 *   agent                    command     focus text   way
 *   claude-code              /compact    yes          native (its own adapter)
 *   codex                    /compact    no           native, as thread/compact/start (its own adapter)
 *   copilot, kimi, vibe      /compact    yes          native
 *   qwen                     /compress   yes          native
 *   grok, goose, opencode,   /compact    no           native
 *   devin
 *   antigravity              /compact    yes          native
 *   droid                    /compact    yes          native, as droid.compact_session (its own adapter)
 *   gemini, cursor-agent     none        yes (ZLI's)  summary: ZLI asks for a summary, then starts a
 *                                                     fresh session seeded with it
 *
 * Gemini's /compress exists only in its own terminal UI; its ACP command list has none, so it stays on the summary.
 */
export const ACP_PROVIDERS: ReadonlyArray<Omit<AcpProviderConfig, "resolveCommand">> = [
  {
    provider: "opencode",
    displayName: "OpenCode",
    acpArgs: ["acp"],
    authHint: "Sign in to OpenCode in a terminal first (run `opencode auth login`).",
    compaction: { command: "/compact", instructions: false },
  },
  {
    provider: "gemini",
    displayName: "Gemini",
    acpArgs: ["--acp"],
    authHint: "Sign in to Gemini in a terminal first (run `gemini` and choose a login method).",
  },
  {
    provider: "copilot",
    displayName: "GitHub Copilot",
    // stdio is the default transport; --stdio is a hidden flag now, as the ACP registry launches it.
    acpArgs: ["--acp"],
    authHint: "Sign in to GitHub Copilot in a terminal first (run `copilot`, then `/login`).",
    compaction: { command: "/compact", instructions: true },
  },
  {
    provider: "kimi",
    displayName: "Kimi Code",
    acpArgs: ["acp"],
    authHint: "Sign in to Kimi Code in a terminal first (run `kimi login`).",
    compaction: { command: "/compact", instructions: true },
  },
  {
    provider: "qwen",
    displayName: "Qwen Code",
    acpArgs: ["--acp"],
    authHint: "Sign in to Qwen Code in a terminal first (run `qwen` and complete the login).",
    compaction: { command: "/compress", instructions: true },
  },
  {
    provider: "goose",
    displayName: "Goose",
    acpArgs: ["acp"],
    authHint: "Configure a Goose provider in a terminal first (run `goose configure`).",
    compaction: { command: "/compact", instructions: false },
  },
  {
    provider: "grok",
    displayName: "Grok",
    acpArgs: ["agent", "stdio"],
    authHint: "Sign in to Grok in a terminal first (run `grok login`).",
    compaction: { command: "/compact", instructions: false },
  },
  {
    provider: "devin",
    displayName: "Devin",
    acpArgs: ["acp"],
    authHint: "Sign in to Devin in a terminal first (run `devin auth login`).",
    compaction: { command: "/compact", instructions: false },
    // devin acp starts in accept-edits, where edits never ask, and ignores DEVIN_PERMISSION_MODE. Plan mode
    // makes no changes; full access stays in accept-edits so ZLI still answers commands rather than Devin's bypass.
    sessionModes: { "read-only": "plan", supervised: "accept-edits", "full-access": "accept-edits" },
  },
  {
    provider: "antigravity",
    displayName: "Antigravity",
    acpArgs: ["acp"],
    authHint: "Sign in to Antigravity in a terminal first (run `agy` and choose a login method).",
    compaction: { command: "/compact", instructions: true },
    // agy acp starts in default mode, which asks before edits. Plan mode makes no changes; full access stays in
    // accept-edits so ZLI still answers commands rather than Antigravity's own auto mode.
    sessionModes: { "read-only": "plan", supervised: "accept-edits", "full-access": "accept-edits" },
  },
  {
    provider: "vibe",
    displayName: "Mistral Vibe",
    acpArgs: [],
    acpCommand: vibeAcpCommand,
    authHint: "Sign in to Mistral Vibe in a terminal first (run `vibe --setup`).",
    compaction: { command: "/compact", instructions: true },
    // Vibe's modes are its approval policies, and its config can make auto-approve the default. Ask sends every
    // tool call to ZLI, which answers it for the permission mode.
    sessionModes: { "read-only": "ask", supervised: "ask", "full-access": "ask" },
  },
];

export async function resolveAcpCommand(
  provider: AcpProviderKind,
  probe: CliProbe = createDefaultCliProbe(),
): Promise<string> {
  // Only this agent's path: starting a chat must not run every installed CLI's --version.
  const discovered = await discoverCliProviders(probe, { models: false, version: false, only: provider });
  const entry = discovered.find((candidate) => candidate.provider === provider);
  if (entry?.status === "found") return entry.path;
  throw new AcpProviderError(
    "cli_missing",
    entry?.status === "missing" ? entry.reason : missingReason(provider, provider, probe.platform),
  );
}

export type ProviderRegistryOptions = {
  grokBuildDir?: string;
  /** When set, every chat agent gets the zli-browser MCP server and shell command. */
  browserTool?: BrowserToolConfig;
  /** MCP servers added in Settings, read when each chat starts. */
  mcpServers?: McpServerSource;
  /** Where per-chat MCP config files go when there is no browser tool. */
  mcpConfigDir?: string;
  /**
   * ZLI's data folder. Claude Code buddies get deny rules for ZLI's own files there; ACP agents and Droid have
   * permission requests for those files refused. Codex and Cursor get no guard: Codex's sandbox limits writes to
   * the worktree outside full access but has no rule to refuse reads of one folder, and Cursor's deny rules live
   * in a config file ZLI would have to write into the person's project or home.
   */
  privateDir?: string;
  writeMcpConfig?: typeof writeAgentMcpConfig;
  /** Writes ZLI's project MCP file in a worktree for Cursor and Droid, which have no per-session option for servers. */
  writeWorktreeFile?: WorktreeFileWriter;
  /** The worktree's Metro port variables, added to every chat agent started in that worktree. */
  metroEnv?: MetroEnvSource;
  /** Where Claude chat agents read their ZLI instructions from. Without it they start with Claude Code's prompt alone. */
  instructionsDir?: string;
  /** Saved dynamic ACP agents (from the ACP Registry or custom configs) to register on startup. */
  acpAgents?: readonly SavedAcpAgent[];
  /** Whether Claude guesses the person's next message after each turn. Read each time a Claude chat starts. */
  suggestPrompts?: () => boolean;
  /** The chat's row for a Codex sub-agent from before Codex was started again. */
  findCodexAgent?: (input: { threadId: string; agentThreadId: string }) => Promise<CodexSubAgentRow | undefined>;
  /** The call that started a sub-agent before its session was picked up again, which can still wake up. */
  findClaudeAgent?: (input: {
    threadId: string;
    agentId: string;
    sessionId: string;
    accountId?: string;
    cwd: string;
  }) => Promise<ClaudeAgentCall | undefined>;
};

export type { MetroEnvSource };

/** Builds an AcpProviderAdapter for a saved ACP Registry or custom ACP agent. */
export function createDynamicAcpAdapter(
  agent: SavedAcpAgent,
  options: ProviderRegistryOptions = {},
): AcpProviderAdapter {
  const addedServers = async (context: McpServerContext): Promise<readonly McpServerSpec[]> => {
    try {
      return (await options.mcpServers?.(context)) ?? [];
    } catch {
      return [];
    }
  };
  const metroEnv = async (worktreeId: string | undefined) => {
    try {
      return (await options.metroEnv?.(worktreeId)) ?? {};
    } catch {
      return {};
    }
  };
  return new AcpProviderAdapter({
    provider: agent.id,
    displayName: agent.name,
    acpArgs: agent.args,
    resolveCommand: async () => {
      await applyLoginShellPath();
      return resolveBareCommand(agent.command, { ...process.env, ...agent.env });
    },
    authHint: `Check that ${agent.name} is installed and signed in, then try again.`,
    approveTool: runsWithoutAsking,
    ...(agent.env ? { extraEnv: agent.env } : {}),
    ...(options.privateDir ? { privateDir: options.privateDir } : {}),
    ...(options.browserTool ? { browserTool: options.browserTool } : {}),
    ...(options.mcpServers ? { mcpServers: addedServers } : {}),
    ...(options.metroEnv ? { metroEnv } : {}),
  });
}

export function createProviderRegistry(
  env: NodeJS.ProcessEnv = process.env,
  options: ProviderRegistryOptions = {},
): ProviderRegistry {
  if (env.ZLI_TEST_PROVIDER === "mock") return new ProviderRegistry([new MockProviderAdapter()]);
  const browserTool = options.browserTool;
  const writeMcpConfig = options.writeMcpConfig ?? writeAgentMcpConfig;
  const mcpConfigDir = browserTool?.mcpConfigDir ?? options.mcpConfigDir;
  const addedServers = async (context: McpServerContext): Promise<readonly McpServerSpec[]> => {
    try {
      return (await options.mcpServers?.(context)) ?? [];
    } catch {
      return [];
    }
  };
  const proofFor = (worktreeId?: string, threadId?: string) =>
    worktreeId && threadId ? browserTool?.callerProof?.(worktreeId, threadId) : undefined;
  const allServers = async (worktreeId: string | undefined, cwd: string, proof?: string) => [
    ...(browserTool ? bindAgentCaller(await agentZliMcpServerSpecs(browserTool, worktreeId, cwd), proof) : []),
    // Every caller below passes headers over a pipe or in memory, or swaps them for environment references.
    ...(await addedServers({ ...(worktreeId ? { worktreeId } : {}), appsDirect: true })),
  ];
  // Claude Code, Codex, and Droid take folder trust only from their settings files, so nothing is added to the launch.
  const trustFolder = async (
    provider: "claude-code" | "codex" | "droid",
    {
      cwd,
      account,
      trustedProjectPath,
    }: { cwd: string; account?: ProviderAccount | undefined; trustedProjectPath?: string | undefined },
  ) => {
    if (!trustedProjectPath) return;
    await agentFolderTrust(provider, { projectPath: trustedProjectPath, cwd, env: { ...env, ...account?.env } });
  };
  const metroEnv = async (worktreeId: string | undefined) => {
    try {
      return (await options.metroEnv?.(worktreeId)) ?? {};
    } catch {
      return {};
    }
  };
  // Servers for an agent that reads them from a file: the relay token moves to the agent's own environment.
  const fileServers = async (worktreeId: string | undefined, cwd: string, threadId?: string) => {
    const proof = proofFor(worktreeId, threadId);
    // Agents sharing a config file resolve their own credential in the launching process.
    const servers = liftSecretEnv(await allServers(worktreeId, cwd, proof ? `\${ZLI_AGENT_PROOF}` : undefined));
    const apps = liftAppsHeader(servers.specs);
    return {
      specs: apps.specs,
      env: { ...servers.env, ...apps.env, ...(proof ? { ZLI_AGENT_PROOF: proof } : {}) },
    };
  };
  const projectServers = async (
    provider: "cursor-agent" | "droid",
    worktreeId: string | undefined,
    cwd: string,
    threadId?: string,
  ) => {
    const secrets = liftSecretEnv(await allServers(worktreeId, cwd, proofFor(worktreeId, threadId)));
    const headers = liftHeaderEnv(secrets.specs, provider);
    return { specs: headers.specs, env: { ...secrets.env, ...headers.env } };
  };
  const chatEnv = async (
    worktreeId: string | undefined,
    account?: ProviderAccount,
    secrets?: Record<string, string>,
  ) => {
    const merged = {
      ...(browserTool ? agentEnv(browserTool, worktreeId, env) : {}),
      ...(await metroEnv(worktreeId)),
      ...secrets,
      ...account?.env,
    };
    return Object.keys(merged).length > 0 ? { env: merged } : {};
  };
  // One app server serves every Codex thread, so it has no worktree and gets no Metro port.
  const browserEnv = (worktreeId: string | undefined, account?: ProviderAccount) => {
    const merged = { ...(browserTool ? agentEnv(browserTool, worktreeId, env) : {}), ...account?.env };
    return Object.keys(merged).length > 0 ? { env: merged } : {};
  };
  const claudeMcpConfig = async (worktreeId: string | undefined, specs: readonly McpServerSpec[]) => {
    if (!mcpConfigDir || specs.length === 0) return {};
    try {
      return { mcpConfig: await writeMcpConfig(mcpConfigDir, "claude", worktreeId, specs) };
    } catch {
      return {};
    }
  };
  // Rewritten at each start so an update to the text reaches new chats. A failed write starts the chat without it.
  const claudeInstructions = async (): Promise<{ appendSystemPromptFile?: string }> => {
    if (!options.instructionsDir) return {};
    try {
      return {
        appendSystemPromptFile: await writeZliInstructions(options.instructionsDir, {
          browserTool: Boolean(browserTool),
        }),
      };
    } catch {
      return {};
    }
  };
  // Resolves true when the worktree's project MCP file is ZLI's and holds this chat's servers.
  const worktreeMcpFile = async (provider: "cursor-agent" | "droid", cwd: string, specs: readonly McpServerSpec[]) =>
    options.writeWorktreeFile ? writeProjectMcpFile(provider, specs, cwd, options.writeWorktreeFile) : false;
  // One app server serves every Codex thread, so servers from Settings join per thread and edits
  // reach the next thread without restarting it.
  const codexThreadOverrides = async (worktreeId: string | undefined, cwd: string, threadId: string) => {
    const config = Object.assign(
      {},
      ...(await allServers(worktreeId, cwd, proofFor(worktreeId, threadId))).map(codexServerConfig),
    );
    return Object.keys(config).length > 0 ? config : undefined;
  };
  return new ProviderRegistry([
    new CodexProviderAdapter({
      ...(options.findCodexAgent ? { findSubAgent: options.findCodexAgent } : {}),
      // One app server serves every Codex thread, so it starts without a worktree id and each thread adds its own.
      createClient: async ({ account }) =>
        CodexAppServerClient.connect({
          command: await resolveCodexCommand(),
          approveTool: (server, tool, readOnly) =>
            (server === AGENT_MCP_SERVER && BUDDY_TOOL_NAMES.has(tool)) || (!readOnly && isPanelTool(server, tool)),
          ...browserEnv(undefined, account),
        }),
      threadConfig: async (input) => {
        if (input.judging)
          return bareCodexConfig(
            input.account?.env.CODEX_HOME ?? env.CODEX_HOME?.trim() ?? join(homedir(), ".codex"),
            input.cwd,
          );
        await trustFolder("codex", input);
        const servers = await codexThreadOverrides(input.worktreeId, input.cwd, input.threadId);
        if (!input.unattended) return servers;
        // A buddy works on its own brief: the person's plugins, and the skills that come with them, stay out.
        return { ...(servers ?? {}), "features.plugins": false };
      },
    }),
    new ClaudeCodeProviderAdapter({
      createClient: async ({ worktreeId, callerThreadId, account, trustedProjectPath, title, ...input }) => {
        if (input.judging)
          return ClaudeCodeClient.start({
            ...input,
            command: await resolveClaudeCommand(),
            ...(account ? { env: { ...account.env } } : {}),
            ...(title ? { name: title } : {}),
            ...(options.privateDir ? { privateDir: options.privateDir } : {}),
          });
        await trustFolder("claude-code", { cwd: input.cwd, account, trustedProjectPath });
        // Claude's config file sits in ZLI's own folder, so the tool host's token stays out of the project.
        const servers = await fileServers(worktreeId, input.cwd, callerThreadId);
        const { findClaudeAgent } = options;
        const sessionId = input.resumeSessionId;
        return ClaudeCodeClient.start({
          ...input,
          approveTool: runsWithoutAsking,
          command: await resolveClaudeCommand(),
          ...(await chatEnv(worktreeId, account, servers.env)),
          ...(await claudeMcpConfig(worktreeId, servers.specs)),
          ...(await claudeInstructions()),
          ...(title ? { name: title } : {}),
          ...(options.privateDir ? { privateDir: options.privateDir } : {}),
          // Nobody types in an unattended chat, so a guess there would only cost tokens.
          ...(!input.unattended && options.suggestPrompts?.() ? { promptSuggestions: true } : {}),
          ...(findClaudeAgent && callerThreadId && sessionId
            ? {
                findAgent: (agentId: string) =>
                  findClaudeAgent({
                    threadId: callerThreadId,
                    agentId,
                    sessionId,
                    ...(account ? { accountId: account.accountId } : {}),
                    cwd: input.cwd,
                  }),
              }
            : {}),
        });
      },
    }),
    new CursorAgentProviderAdapter({
      createClient: async ({ worktreeId, callerThreadId, account, judging, ...input }) => {
        // Existing CLI chats must resume with the executable which owns their session IDs.
        if (options.grokBuildDir && (!input.resumeSessionId || input.resumeSessionId.startsWith(SDK_SESSION_PREFIX))) {
          const servers = judging ? [] : await allServers(worktreeId, input.cwd, proofFor(worktreeId, callerThreadId));
          return new GrokBuildClient({
            ...input,
            dir: account?.env.CURSOR_CONFIG_DIR ?? options.grokBuildDir,
            files: new FileService(options.privateDir ? { privateDir: options.privateDir } : {}),
            apiKey: account ? account.env.CURSOR_API_KEY : env.CURSOR_API_KEY,
            mcpServers: Object.fromEntries(servers.map(({ name, transport: _transport, ...config }) => [name, config])),
          });
        }
        if (judging)
          return CursorAgentClient.start({
            ...input,
            command: await resolveCursorCommand(),
            ...(account ? { env: { ...account.env } } : {}),
          });
        // Approval only for ZLI's own file, so servers a repository brings in .cursor/mcp.json are never approved for the person.
        const servers = await projectServers("cursor-agent", worktreeId, input.cwd, callerThreadId);
        const approveMcps = await worktreeMcpFile("cursor-agent", input.cwd, servers.specs);
        return CursorAgentClient.start({
          ...input,
          // The same level the chat shows, for one saved without a level.
          permissionMode: savedPermission("cursor-agent", input.permissionMode),
          command: await resolveCursorCommand(),
          ...(await chatEnv(worktreeId, account, servers.env)),
          ...(approveMcps ? { approveMcps } : {}),
        });
      },
    }),
    new DroidProviderAdapter({
      createClient: async ({ worktreeId, callerThreadId, account, trustedProjectPath, judging, ...input }) => {
        if (judging)
          return DroidClient.start({
            ...input,
            ...(options.privateDir ? { privateDir: options.privateDir } : {}),
            command: await resolveDroidCommand(),
            ...(account ? { env: { ...account.env } } : {}),
          });
        await trustFolder("droid", { cwd: input.cwd, account, trustedProjectPath });
        const servers = await projectServers("droid", worktreeId, input.cwd, callerThreadId);
        // A repository's own .factory/mcp.json can name its servers like ZLI's, so nothing there runs unasked.
        const trusted = await worktreeMcpFile("droid", input.cwd, servers.specs);
        return DroidClient.start({
          ...input,
          ...(trusted ? { approveTool: runsWithoutAsking } : {}),
          ...(options.privateDir ? { privateDir: options.privateDir } : {}),
          command: await resolveDroidCommand(),
          ...(await chatEnv(worktreeId, account, servers.env)),
        });
      },
    }),
    ...ACP_PROVIDERS.map(
      (config) =>
        new AcpProviderAdapter({
          ...config,
          resolveCommand: () => resolveAcpCommand(config.provider),
          approveTool: runsWithoutAsking,
          ...(options.privateDir ? { privateDir: options.privateDir } : {}),
          ...(browserTool ? { browserTool } : {}),
          ...(options.mcpServers ? { mcpServers: addedServers } : {}),
          ...(options.metroEnv ? { metroEnv } : {}),
        }),
    ),
    ...(options.acpAgents ?? []).map((agent) => createDynamicAcpAdapter(agent, options)),
  ]);
}
