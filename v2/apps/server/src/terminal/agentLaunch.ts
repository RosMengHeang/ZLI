import {
  type BuiltInProviderKind,
  isBuiltInProvider,
  type ListedProviderKind,
  savedPermission,
  type TerminalAgentLaunch,
} from "@zli-v2/contracts";

import {
  codexMcpArgs,
  gooseMcpArgs,
  isHttpSpec,
  type McpConfigFileKind,
  type McpServerSpec,
  opencodeConfigContent,
  tomlInlineTable,
  tomlString,
  writeAgentMcpConfig,
} from "../browser-tool/browserTool.js";
import { type ProjectFileProvider, projectMcpFile, projectMcpFileContents } from "../browser-tool/mcpSettingsFiles.js";
import { liftAppsHeader } from "../mcp/ConnectedApps.js";
import { type ConnectTool, liftSecretEnv } from "../mcp/McpServerStore.js";
import { type EnvRefs, withoutCommandLineSecrets } from "./commandLineSecrets.js";

/**
 * Model ids reach cmd.exe when the CLI is an npm .cmd shim, so only characters that real
 * provider model ids use are allowed. Cursor's parameterized ids need [ ] = and commas.
 */
const MODEL_ID = /^[A-Za-z0-9._:/[\]=,-]+$/u;

const DISPLAY_NAMES: Record<BuiltInProviderKind, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  "cursor-agent": "Grok Build",
  droid: "Droid",
  opencode: "OpenCode",
  gemini: "Gemini",
  copilot: "GitHub Copilot",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
  goose: "Goose",
  grok: "Grok",
  devin: "Devin",
  antigravity: "Antigravity",
  vibe: "Mistral Vibe",
};

/** Agent TUIs probe these to pick their color depth; ConPTY does not set them. */
export const AGENT_PTY_ENV: Readonly<Record<string, string>> = {
  TERM: "xterm-256color",
  COLORTERM: "truecolor",
};

export class AgentLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentLaunchError";
  }
}

export function agentDisplayName(provider: ListedProviderKind): string {
  if (isBuiltInProvider(provider)) return DISPLAY_NAMES[provider];
  return provider.startsWith("acp:") ? provider.slice("acp:".length) : provider;
}

export function agentCliMissingMessage(provider: ListedProviderKind): string {
  return `${agentDisplayName(provider)} CLI was not found. Install it or check PATH.`;
}

/**
 * Interactive CLI arguments for an agent terminal. Without a permission mode, savedPermission decides.
 * Read only uses the CLI's plan or read-only mode where it has one; Copilot has none, so it keeps
 * its default of asking before each change.
 */
export function buildAgentArgs(agent: TerminalAgentLaunch): string[] {
  const mode = savedPermission(agent.provider, agent.permissionMode);
  const fullAccess = mode === "full-access";
  const readOnly = mode === "read-only";
  const model = agent.model === undefined ? undefined : validModel(agent.model);
  switch (agent.provider) {
    case "codex":
      return [
        ...(fullAccess ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
        ...(readOnly ? ["--sandbox", "read-only", "--ask-for-approval", "on-request"] : []),
        ...(model ? ["-m", model] : []),
      ];
    case "claude-code":
      return [
        ...(fullAccess ? ["--dangerously-skip-permissions"] : []),
        // Without a mode, current releases start in Auto mode, where a model decides which actions need asking.
        ...(readOnly ? ["--permission-mode", "plan"] : fullAccess ? [] : ["--permission-mode", "acceptEdits"]),
        ...(model ? ["--model", model] : []),
      ];
    case "cursor-agent":
      return [
        ...(fullAccess ? ["--force"] : []),
        ...(readOnly ? ["--mode", "plan"] : []),
        "--trust",
        ...(model ? ["--model", model] : []),
      ];
    case "droid":
      // Interactive droid has no model flag; the model is chosen inside the TUI.
      return fullAccess ? ["--auto", "high"] : readOnly ? ["--use-spec"] : [];
    case "opencode":
      return [
        ...(fullAccess ? ["--auto"] : []),
        ...(readOnly ? ["--agent", "plan"] : []),
        ...(model ? ["--model", model] : []),
      ];
    case "gemini":
      return [
        ...(fullAccess ? ["--approval-mode", "yolo"] : []),
        ...(readOnly ? ["--approval-mode", "plan"] : []),
        ...(model ? ["--model", model] : []),
      ];
    case "qwen":
      // Without a flag Qwen starts in its Auto mode, where a model decides which actions need asking.
      return [
        "--approval-mode",
        fullAccess ? "yolo" : readOnly ? "plan" : "default",
        ...(model ? ["--model", model] : []),
      ];
    case "copilot":
      return [...(fullAccess ? ["--allow-all"] : []), ...(model ? ["--model", model] : [])];
    case "kimi":
      // Kimi's --yolo still asks when it thinks it should; --auto never asks.
      return [...(fullAccess ? ["--auto"] : []), ...(readOnly ? ["--plan"] : []), ...(model ? ["--model", model] : [])];
    case "goose":
      // goose session has no permission or model flags; see agentModeEnv for its mode.
      return ["session"];
    case "grok":
      // Grok asks before each tool call by default.
      return [
        ...(fullAccess ? ["--always-approve"] : []),
        ...(readOnly ? ["--permission-mode", "plan"] : []),
        ...(model ? ["--model", model] : []),
      ];
    case "devin":
      // Devin has no read-only permission mode (plan is a slash command), so read only keeps its normal mode,
      // which asks before every write.
      return [
        ...(fullAccess ? ["--permission-mode", "dangerous"] : []),
        ...(mode === "supervised" ? ["--permission-mode", "accept-edits"] : []),
        ...(model ? ["--model", model] : []),
      ];
    case "antigravity":
      return [
        ...(fullAccess ? ["--dangerously-skip-permissions"] : []),
        ...(readOnly ? ["--mode", "plan"] : []),
        ...(mode === "supervised" ? ["--mode", "accept-edits"] : []),
        ...(model ? ["--model", model] : []),
      ];
    case "vibe":
      // Vibe has no plan mode, so read only uses its ask policy, which asks before every tool call.
      return [
        ...(fullAccess
          ? ["--auto-approve"]
          : readOnly
            ? ["--approval-policy", "ask"]
            : ["--approval-policy", "accept-edits"]),
        ...(model ? ["--model", model] : []),
      ];
    default:
      return [];
  }
}

/**
 * Environment that sets the permission mode for CLIs without a flag for it. Goose otherwise runs in
 * the mode from its own config, which defaults to auto and never asks.
 */
export function agentModeEnv(agent: TerminalAgentLaunch): Record<string, string> {
  if (agent.provider !== "goose") return {};
  const mode = agent.permissionMode ?? "full-access";
  return { GOOSE_MODE: mode === "full-access" ? "auto" : mode === "supervised" ? "smart_approve" : "chat" };
}

/** CLIs that read MCP servers from a config file passed on their command line. */
export function mcpConfigFileKind(provider: ListedProviderKind): McpConfigFileKind | undefined {
  if (provider === "claude-code") return "claude";
  if (provider === "copilot") return "copilot";
  return undefined;
}

/**
 * Per-launch flags that add MCP servers without editing the CLI's own config.
 * Cursor, Droid, Gemini, Kimi, Qwen, Grok, Devin, and Antigravity have no such flag and read them from a project MCP file that
 * ZLI writes in the worktree (`worktreeFile`); OpenCode reads them from OPENCODE_CONFIG_CONTENT. Mistral Vibe
 * keeps its servers in config.toml, which ZLI does not edit, so its terminal starts without ZLI's servers.
 */
export function mcpLaunchArgs(
  provider: ListedProviderKind,
  tool: {
    specs: readonly McpServerSpec[];
    /** For Codex, whose servers go on the command line: what each one reads from the environment. */
    refs?: ReadonlyMap<string, EnvRefs>;
    configFile?: string;
    worktreeFile?: boolean;
  },
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (tool.specs.length === 0) return [];
  switch (provider) {
    case "codex":
      return tool.specs.flatMap((spec) => codexLaunchArgs(spec, tool.refs?.get(spec.name)));
    case "claude-code":
      // --mcp-config is variadic, so it must stay last or be followed by another flag.
      return tool.configFile ? ["--mcp-config", tool.configFile] : [];
    case "copilot":
      return tool.configFile ? ["--additional-mcp-config", `@${tool.configFile}`] : [];
    case "cursor-agent":
      // Without this Cursor asks before starting the servers. Only given when the project file is ZLI's,
      // so servers a repository brings in its own .cursor/mcp.json are never approved for the person.
      return tool.worktreeFile ? ["--approve-mcps"] : [];
    case "goose":
      // Extensions inherit Goose's environment, so what a server reads from there needs no flag.
      return tool.specs.flatMap((spec) => gooseMcpArgs(spec, platform));
    default:
      return [];
  }
}

/**
 * Codex flags for one server. Codex starts servers with a clean environment, so `env_vars` names the variables to
 * pass on, and `env_http_headers` names the ones that hold header values (codex-rs/config/src/mcp_types.rs).
 */
function codexLaunchArgs(spec: McpServerSpec, refs: EnvRefs | undefined): string[] {
  if (!refs) return codexMcpArgs(spec);
  const key = `mcp_servers.${spec.name}`;
  if (isHttpSpec(spec)) {
    return [...codexMcpArgs(spec), "-c", `${key}.env_http_headers=${tomlInlineTable(refs.headers)}`];
  }
  // One flag for the whole server: the daemon takes a limited number of arguments.
  const list = (values: readonly string[]) => `[${values.map(tomlString).join(", ")}]`;
  const table = [
    `command = ${tomlString(spec.command)}`,
    `args = ${list(spec.args)}`,
    `env = ${tomlInlineTable(spec.env)}`,
    `env_vars = ${list(refs.vars)}`,
  ].join(", ");
  return ["-c", `${key}={ ${table} }`];
}

/**
 * Writes a file inside a worktree, or removes ZLI's file there when `contents` is undefined. Resolves
 * true when the file holds `contents`, false when the file is not ZLI's and was left alone.
 */
export type WorktreeFileWriter = (
  worktreePath: string,
  relPath: string,
  contents: string | undefined,
) => Promise<boolean>;

/**
 * Gives a CLI that reads a project MCP file its servers through ZLI's file in the worktree. Resolves true
 * when that file is ZLI's and holds `specs`; false for CLIs without such a file, for a file that is not
 * ZLI's, and on any failure. With no servers, ZLI's file from an earlier launch is removed rather than
 * left stale.
 */
export async function writeProjectMcpFile(
  provider: ListedProviderKind,
  specs: readonly McpServerSpec[],
  worktreePath: string,
  write: WorktreeFileWriter,
): Promise<boolean> {
  const projectFile = projectMcpFile(provider);
  if (!projectFile) return false;
  const contents = specs.length > 0 ? projectMcpFileContents(provider as ProjectFileProvider, specs) : undefined;
  try {
    return await write(worktreePath, projectFile, contents);
  } catch {
    return false;
  }
}

export type AgentMcpLaunchOptions = {
  /** Where the config file goes for CLIs that take one on the command line. */
  configDir?: string;
  worktreeId: string;
  /** Where the agent starts, which gets the project MCP file for CLIs that read one. */
  worktreePath?: string;
  writeWorktreeFile?: WorktreeFileWriter;
  /** The environment OPENCODE_CONFIG_CONTENT is merged with. */
  env?: NodeJS.ProcessEnv;
  writeMcpConfig?: typeof writeAgentMcpConfig;
  /** ZLI's connect bridge, which gives a server its variables without putting them on the command line. */
  connectTool?: ConnectTool;
};

/** Agents whose terminal gets the connected apps' relay token through its environment, never a file or a flag. */
export function takesAppsDirectly(provider: ListedProviderKind): boolean {
  return provider === "claude-code" || provider === "codex" || provider === "opencode";
}

/** Flags and environment that give one agent launch its MCP servers. A config file that cannot be written leaves its flag out. */
export async function agentMcpLaunch(
  provider: ListedProviderKind,
  all: readonly McpServerSpec[],
  options: AgentMcpLaunchOptions,
): Promise<{ args: string[]; env: Record<string, string> }> {
  // Codex and Goose take servers on the command line, so every value goes to the agent's environment. OpenCode
  // already gets its settings through the environment. Every other agent reads them from a file, so only the
  // relay token goes to its environment.
  const lifted: { specs: McpServerSpec[]; env: Record<string, string>; refs?: ReadonlyMap<string, EnvRefs> } =
    provider === "codex" || provider === "goose"
      ? withoutCommandLineSecrets(all, { bridge: options.connectTool, goose: provider === "goose" })
      : provider === "opencode"
        ? { specs: [...all], env: {} }
        : liftSecretEnv(all);
  if (provider === "claude-code") {
    const apps = liftAppsHeader(lifted.specs);
    lifted.specs = apps.specs;
    Object.assign(lifted.env, apps.env);
  }
  const specs = lifted.specs;
  const kind = mcpConfigFileKind(provider);
  let configFile: string | undefined;
  if (kind && options.configDir && specs.length > 0) {
    try {
      configFile = await (options.writeMcpConfig ?? writeAgentMcpConfig)(
        options.configDir,
        kind,
        options.worktreeId,
        specs,
      );
    } catch {
      configFile = undefined;
    }
  }
  const worktreeFile =
    options.worktreePath && options.writeWorktreeFile
      ? await writeProjectMcpFile(provider, specs, options.worktreePath, options.writeWorktreeFile)
      : false;
  const env: Record<string, string> = { ...lifted.env };
  if (provider === "opencode" && specs.length > 0) {
    const content = opencodeConfigContent(specs, (options.env ?? process.env).OPENCODE_CONFIG_CONTENT);
    if (content) env.OPENCODE_CONFIG_CONTENT = content;
  }
  return {
    args: mcpLaunchArgs(provider, {
      specs,
      ...(lifted.refs ? { refs: lifted.refs } : {}),
      ...(configFile ? { configFile } : {}),
      ...(worktreeFile ? { worktreeFile } : {}),
    }),
    env,
  };
}

function validModel(model: string): string {
  if (model.length === 0 || model.length > 200 || model.startsWith("-") || !MODEL_ID.test(model)) {
    throw new AgentLaunchError("The model id contains unsupported characters.");
  }
  return model;
}
