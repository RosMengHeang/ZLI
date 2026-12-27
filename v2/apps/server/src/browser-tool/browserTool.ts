import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

/** MCP server name every agent sees. Codex, Kimi, and Droid accept `-` in server names. */
export const BROWSER_MCP_SERVER = "zli-browser";
/** MCP server that lets agents see, read, start, and message the other agents in their project. */
export const AGENT_MCP_SERVER = "zli";
/** MCP server that drives the emulators, simulators, and phones in ZLI's Mobile panel. */
export const MOBILE_MCP_SERVER = "zli-mobile";

export type BrowserToolConfig = {
  /** Electron executable that runs the tool script with ELECTRON_RUN_AS_NODE. */
  command: string;
  script: string;
  /** The bundled `zli` agent tool script, run the same way. */
  agentScript?: string;
  /** The bundled `zli-mobile` device tool script, run the same way. */
  mobileScript?: string;
  /** The bundled `zli-connect` MCP sign-in bridge script, run the same way. */
  connectScript?: string;
  /** Endpoint file the tool reads to reach the browser control service. */
  controlFile: string;
  /** Directory holding the `zli-browser` shell shims. */
  shimDir: string;
  /** Where per-launch MCP config files for agent CLIs are written. */
  mcpConfigDir: string;
  /** The bundled zli-tool-host.js, run the same way, which serves all three tool servers over HTTP. */
  toolHostScript?: string;
  /** Resolves the shared host on demand. If unavailable, use the agent's own stdio processes. */
  toolHost?: { endpoint(): Promise<ToolHostEndpoint | undefined> };
  callerProof?: (worktreeId: string, threadId: string) => string;
};

/** Where the shared tool host listens, and the token agents send it. */
export type ToolHostEndpoint = { url: string; token: string };

/** A server the agent starts as a process. ZLI's own specs and older callers leave out the transport. */
export type McpStdioServerSpec = {
  transport?: "stdio";
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
};

/** A remote server the agent reaches over streamable HTTP. */
export type McpHttpServerSpec = {
  transport: "http";
  name: string;
  url: string;
  headers: Record<string, string>;
};

export type McpServerSpec = McpStdioServerSpec | McpHttpServerSpec;

/** Where an agent is about to start, so servers limited to some projects reach only agents there. */
export type McpServerContext = {
  worktreeId?: string;
  /**
   * The caller can hand over an HTTP server's header without writing it to a file or a command line, so the connected
   * apps come as the relay's address instead of a helper process for each agent.
   */
  appsDirect?: boolean;
};

/** MCP servers added in Settings, read at each launch so a change applies to the next agent. */
export type McpServerSource = (
  context: McpServerContext,
) => readonly McpServerSpec[] | Promise<readonly McpServerSpec[]>;

export function isHttpSpec(spec: McpServerSpec): spec is McpHttpServerSpec {
  return spec.transport === "http";
}

function headersField(headers: Record<string, string>): { headers?: Record<string, string> } {
  return Object.keys(headers).length > 0 ? { headers: { ...headers } } : {};
}

/** Undefined unless the desktop shell passed every browser tool path, so tests and CLI runs inject nothing. */
export function browserToolConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BrowserToolConfig | undefined {
  const command = env.ZLI_BROWSER_TOOL_COMMAND?.trim();
  const script = env.ZLI_BROWSER_TOOL_SCRIPT?.trim();
  const controlFile = env.ZLI_BROWSER_CONTROL_FILE?.trim();
  const shimDir = env.ZLI_BROWSER_SHIM_DIR?.trim();
  if (!command || !script || !controlFile || !shimDir) return undefined;
  if (![command, script, controlFile, shimDir].every((value) => isAbsolute(value))) return undefined;
  const agentScript = env.ZLI_AGENT_TOOL_SCRIPT?.trim();
  const connectScript = env.ZLI_CONNECT_TOOL_SCRIPT?.trim();
  const mobileScript = env.ZLI_MOBILE_TOOL_SCRIPT?.trim();
  const toolHostScript = env.ZLI_TOOL_HOST_SCRIPT?.trim();
  return {
    command,
    script,
    ...(agentScript && isAbsolute(agentScript) ? { agentScript } : {}),
    ...(mobileScript && isAbsolute(mobileScript) ? { mobileScript } : {}),
    ...(connectScript && isAbsolute(connectScript) ? { connectScript } : {}),
    ...(toolHostScript && isAbsolute(toolHostScript) ? { toolHostScript } : {}),
    controlFile,
    shimDir,
    mcpConfigDir: join(dirname(controlFile), "mcp"),
  };
}

/** Without a worktree id, as in a sign-in account's settings, the tool resolves the worktree from its cwd. */
export function mcpServerSpec(config: BrowserToolConfig, worktreeId?: string): McpStdioServerSpec {
  return {
    name: BROWSER_MCP_SERVER,
    command: config.command,
    args: [config.script, "mcp"],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      ZLI_BROWSER_CONTROL_FILE: config.controlFile,
      ...(worktreeId ? { ZLI_WORKTREE_ID: worktreeId } : {}),
    },
  };
}

export function bindAgentCaller(specs: readonly McpServerSpec[], proof: string | undefined): McpServerSpec[] {
  return specs.map((spec) => {
    if (!proof || spec.name !== AGENT_MCP_SERVER) return spec;
    return spec.transport === "http"
      ? { ...spec, headers: { ...spec.headers, "X-Zli-Caller": proof } }
      : { ...spec, env: { ...spec.env, ZLI_AGENT_PROOF: proof } };
  });
}

export function agentMcpServerSpec(config: BrowserToolConfig, worktreeId?: string): McpStdioServerSpec | undefined {
  if (!config.agentScript) return undefined;
  return { ...mcpServerSpec(config, worktreeId), name: AGENT_MCP_SERVER, args: [config.agentScript, "mcp"] };
}

export function mobileMcpServerSpec(config: BrowserToolConfig, worktreeId?: string): McpStdioServerSpec | undefined {
  if (!config.mobileScript) return undefined;
  return { ...mcpServerSpec(config, worktreeId), name: MOBILE_MCP_SERVER, args: [config.mobileScript, "mcp"] };
}

/** Every MCP server ZLI itself provides: the browser, plus the agent and mobile tools when they were bundled. */
export function zliMcpServerSpecs(config: BrowserToolConfig, worktreeId?: string): McpStdioServerSpec[] {
  const agent = agentMcpServerSpec(config, worktreeId);
  const mobile = mobileMcpServerSpec(config, worktreeId);
  return [mcpServerSpec(config, worktreeId), ...(agent ? [agent] : []), ...(mobile ? [mobile] : [])];
}

/**
 * ZLI's servers for one agent. With the shared tool host running and a worktree to name, they are URLs on
 * that host, so the agent starts no process for them. Otherwise, as with no worktree (the servers then
 * find it from their working folder), they are the stdio processes from zliMcpServerSpecs.
 */
export async function agentZliMcpServerSpecs(
  config: BrowserToolConfig,
  worktreeId: string | undefined,
  cwd?: string,
): Promise<McpServerSpec[]> {
  const stdio = zliMcpServerSpecs(config, worktreeId);
  const endpoint = worktreeId ? await config.toolHost?.endpoint() : undefined;
  if (!worktreeId || !endpoint) return stdio;
  const caller = toolCallerKey({ worktreeId, ...(cwd ? { cwd } : {}) });
  return stdio.map(
    (spec): McpHttpServerSpec => ({
      transport: "http",
      name: spec.name,
      url: `${endpoint.url}/mcp/${spec.name}/${caller}`,
      headers: { Authorization: `Bearer ${endpoint.token}` },
    }),
  );
}

/** Matches encodeCaller in the desktop's tool host: base64url JSON of the worktree id and folder. */
export function toolCallerKey(caller: { worktreeId?: string; cwd?: string }): string {
  const compact: { w?: string; c?: string } = {};
  if (caller.worktreeId) compact.w = caller.worktreeId;
  if (caller.cwd) compact.c = caller.cwd;
  return Buffer.from(JSON.stringify(compact), "utf8").toString("base64url");
}

/**
 * The PATH key as it already exists in `env`. Windows environments usually spell it `Path`, and a child
 * given both `Path` and `PATH` sees only one of them, so the existing spelling must be reused.
 */
export function pathKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
}

/** Returns `env` with `dir` first on PATH, removing other spellings of the PATH key on Windows. */
export function prependPath(
  env: NodeJS.ProcessEnv,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const key = pathKey(env, platform);
  const delimiter = platform === "win32" ? ";" : ":";
  const current = env[key] ?? "";
  const entries = current.split(delimiter).filter((entry) => entry.length > 0);
  const same = (entry: string) => (platform === "win32" ? entry.toLowerCase() === dir.toLowerCase() : entry === dir);
  const next: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (platform === "win32" && name !== key && name.toUpperCase() === "PATH") continue;
    next[name] = value;
  }
  next[key] = [dir, ...entries.filter((entry) => !same(entry))].join(delimiter);
  return next;
}

/** Variables that let `zli-browser` find the control service and the agent's worktree. */
export function browserToolEnv(config: BrowserToolConfig, worktreeId?: string): Record<string, string> {
  return {
    ZLI_BROWSER_CONTROL_FILE: config.controlFile,
    ...(worktreeId ? { ZLI_WORKTREE_ID: worktreeId } : {}),
  };
}

/** Environment additions for an agent process spawned by this server, including the shim dir on PATH. */
export function agentEnv(
  config: BrowserToolConfig,
  worktreeId: string | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const key = pathKey(baseEnv, platform);
  const path = prependPath({ [key]: baseEnv[key] }, config.shimDir, platform)[key] ?? config.shimDir;
  return { ...browserToolEnv(config, worktreeId), [key]: path };
}

export type AcpMcpServerEntry =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> };

/** ACP McpServer, where env and headers are lists of name/value pairs. */
export function acpMcpServer(spec: McpServerSpec): AcpMcpServerEntry {
  if (isHttpSpec(spec)) {
    return {
      type: "http",
      name: spec.name,
      url: spec.url,
      headers: Object.entries(spec.headers).map(([name, value]) => ({ name, value })),
    };
  }
  return {
    name: spec.name,
    command: spec.command,
    args: [...spec.args],
    env: Object.entries(spec.env).map(([name, value]) => ({ name, value })),
  };
}

function specList(specs: McpServerSpec | readonly McpServerSpec[]): readonly McpServerSpec[] {
  return Array.isArray(specs) ? specs : [specs as McpServerSpec];
}

/** Claude Code `--mcp-config` file contents. */
export function claudeMcpConfig(specs: McpServerSpec | readonly McpServerSpec[]): string {
  const mcpServers = Object.fromEntries(
    specList(specs).map((spec) => [
      spec.name,
      isHttpSpec(spec)
        ? { type: "http", url: spec.url, ...headersField(spec.headers) }
        : { type: "stdio", command: spec.command, args: spec.args, env: spec.env },
    ]),
  );
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/** GitHub Copilot CLI `--additional-mcp-config` file contents. */
export function copilotMcpConfig(specs: McpServerSpec | readonly McpServerSpec[]): string {
  const mcpServers = Object.fromEntries(
    specList(specs).map((spec) => [
      spec.name,
      isHttpSpec(spec)
        ? { type: "http", url: spec.url, ...headersField(spec.headers), tools: ["*"] }
        : { type: "local", command: spec.command, args: spec.args, env: spec.env, tools: ["*"] },
    ]),
  );
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/**
 * A TOML string. Literal strings keep Windows backslashes and avoid double quotes, which would
 * otherwise need escaping again when the argument passes through cmd.exe for npm shims.
 */
export function tomlString(value: string): string {
  const literal = [...value].every((char) => char !== "'" && char >= " " && char !== "\u007f");
  return literal ? `'${value}'` : JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(key) ? key : JSON.stringify(key);
}

export function tomlInlineTable(values: Record<string, string>): string {
  const entries = Object.entries(values).map(([key, value]) => `${tomlKey(key)} = ${tomlString(value)}`);
  return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
}

/** Codex `-c` overrides that add the server for one process without touching ~/.codex/config.toml. */
export function codexMcpArgs(spec: McpServerSpec): string[] {
  const prefix = `mcp_servers.${tomlKey(spec.name)}`;
  if (isHttpSpec(spec)) {
    const headers = Object.keys(spec.headers).length > 0;
    return [
      "-c",
      `${prefix}.url=${tomlString(spec.url)}`,
      ...(headers ? ["-c", `${prefix}.http_headers=${tomlInlineTable(spec.headers)}`] : []),
    ];
  }
  return [
    "-c",
    `${prefix}.command=${tomlString(spec.command)}`,
    "-c",
    `${prefix}.args=[${spec.args.map(tomlString).join(", ")}]`,
    "-c",
    `${prefix}.env=${tomlInlineTable(spec.env)}`,
  ];
}

/** Per-thread Codex config override that adds a whole server, so edits apply to the next thread. */
export function codexServerConfig(spec: McpServerSpec): Record<string, unknown> {
  if (isHttpSpec(spec)) {
    const headers = Object.keys(spec.headers).length > 0 ? { http_headers: { ...spec.headers } } : {};
    return { [`mcp_servers.${spec.name}`]: { url: spec.url, ...headers, ...codexToolTimeout(spec) } };
  }
  return {
    [`mcp_servers.${spec.name}`]: {
      command: spec.command,
      args: [...spec.args],
      env: { ...spec.env },
      ...codexToolTimeout(spec),
    },
  };
}

/** The connected apps' relay can hold a call while the person answers its card: Codex waits for that answer. */
function codexToolTimeout(spec: McpServerSpec): { tool_timeout_sec?: number } {
  return spec.name === "composio" ? { tool_timeout_sec: 900 } : {};
}

/** OpenCode inline config, merged into any OPENCODE_CONFIG_CONTENT the user already set. */
export function opencodeConfigContent(
  specs: McpServerSpec | readonly McpServerSpec[],
  existing?: string,
): string | undefined {
  let base: Record<string, unknown> = {};
  if (existing?.trim()) {
    try {
      const parsed: unknown = JSON.parse(existing);
      if (!isPlainObject(parsed)) return undefined;
      base = parsed;
    } catch {
      return undefined;
    }
  }
  const mcp = isPlainObject(base.mcp) ? base.mcp : {};
  const added = Object.fromEntries(
    specList(specs).map((spec) => [
      spec.name,
      isHttpSpec(spec)
        ? { type: "remote", url: spec.url, ...headersField(spec.headers), enabled: true }
        : { type: "local", command: [spec.command, ...spec.args], environment: spec.env, enabled: true },
    ]),
  );
  return JSON.stringify({ ...base, mcp: { ...mcp, ...added } });
}

/**
 * Goose `--with-extension` value: leading KEY=VALUE environment assignments, then the command line.
 * Windows paths use forward slashes because a POSIX-style word splitter would eat backslashes.
 */
export function gooseExtension(spec: McpStdioServerSpec, platform: NodeJS.Platform = process.platform): string {
  const word = (value: string) => {
    const normalized = platform === "win32" ? value.replace(/\\/gu, "/") : value;
    return /^[A-Za-z0-9_\-./:@+=,]+$/u.test(normalized) ? normalized : `'${normalized.replace(/'/gu, `'\\''`)}'`;
  };
  const assignments = Object.entries(spec.env).map(([key, value]) => `${key}=${word(value)}`);
  return [...assignments, word(spec.command), ...spec.args.map(word)].join(" ");
}

/**
 * Goose flags for one server. Its streamable HTTP flag takes only a URL, so remote servers that need
 * headers are left out. In the desktop app they arrive as a stdio connect bridge instead.
 */
export function gooseMcpArgs(spec: McpServerSpec, platform: NodeJS.Platform = process.platform): string[] {
  if (!isHttpSpec(spec)) return ["--with-extension", gooseExtension(spec, platform)];
  return Object.keys(spec.headers).length === 0 ? ["--with-streamable-http-extension", spec.url] : [];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const LOCKED_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Renames, waiting out a short lock on Windows: antivirus and the search indexer hold new files for a moment, and
 * an agent reading the old file blocks replacing it. Elsewhere these errors are final and thrown at once.
 */
export async function renameWithRetry(
  from: string,
  to: string,
  options: { platform?: NodeJS.Platform; rename?: typeof rename } = {},
): Promise<void> {
  const move = options.rename ?? rename;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await move(from, to);
      return;
    } catch (error) {
      const code = isPlainObject(error) && typeof error.code === "string" ? error.code : "";
      if ((options.platform ?? process.platform) !== "win32" || attempt >= 10 || !LOCKED_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

/** Writes through a temp file and rename so a reader never sees a half-written file. */
export async function writeFileAtomic(path: string, contents: string, options: { mode?: number } = {}): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, contents, {
      encoding: "utf8",
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    });
    await renameWithRetry(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Writes only when the contents differ, so launches that share a file do not rewrite it. */
export async function writeFileIfChanged(
  path: string,
  contents: string,
  options: { mode?: number } = {},
): Promise<void> {
  try {
    if ((await readFile(path, "utf8")) === contents) return;
  } catch {
    // Missing or unreadable: write it.
  }
  await writeFileAtomic(path, contents, options);
}

export type McpConfigFileKind = "claude" | "copilot";

/** Per-worktree MCP config file holding every server, for CLIs that take one on the command line. */
export async function writeAgentMcpConfig(
  dir: string,
  kind: McpConfigFileKind,
  worktreeId: string | undefined,
  specs: readonly McpServerSpec[],
): Promise<string> {
  const key = (worktreeId ?? "shared").replace(/[^A-Za-z0-9_-]/gu, "_");
  const path = join(dir, `${kind}-${key}.json`);
  // Holds server env values and headers, which are often tokens.
  await writeFileIfChanged(path, kind === "claude" ? claudeMcpConfig(specs) : copilotMcpConfig(specs), {
    mode: 0o600,
  });
  return path;
}

/** Per-worktree MCP config file for CLIs that take one on the command line. */
export async function writeMcpConfigFile(
  config: BrowserToolConfig,
  kind: McpConfigFileKind,
  worktreeId: string | undefined,
): Promise<string> {
  return writeAgentMcpConfig(config.mcpConfigDir, kind, worktreeId, zliMcpServerSpecs(config, worktreeId));
}
