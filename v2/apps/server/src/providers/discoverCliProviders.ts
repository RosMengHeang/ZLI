import type { ChildProcess } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { posix, win32 } from "node:path";

import {
  type AgentLogin,
  type BuiltInProviderKind,
  installHint,
  isBuiltInProvider,
  type ListedProviderKind,
  type ProviderDiscovery,
  type ProviderModelOption,
  ReasoningEffort,
  type SavedAcpAgent,
} from "@zli-v2/contracts";
import { spawnCli } from "@zli-v2/shared";

import { parseCursorStatus, readAgentLogin } from "../accounts/agentLogin.js";
import { applyLoginShellPath } from "./loginShellPath.js";

const LISTED = [
  { provider: "codex", displayName: "Codex", binary: "codex" },
  { provider: "claude-code", displayName: "Claude Code", binary: "claude" },
  { provider: "cursor-agent", displayName: "Grok Build", binary: "cursor-agent" },
  { provider: "droid", displayName: "Droid", binary: "droid" },
  { provider: "opencode", displayName: "OpenCode", binary: "opencode" },
  { provider: "gemini", displayName: "Gemini", binary: "gemini" },
  { provider: "copilot", displayName: "GitHub Copilot", binary: "copilot" },
  { provider: "kimi", displayName: "Kimi Code", binary: "kimi" },
  { provider: "qwen", displayName: "Qwen Code", binary: "qwen" },
  { provider: "goose", displayName: "Goose", binary: "goose" },
  { provider: "grok", displayName: "Grok", binary: "grok" },
  { provider: "devin", displayName: "Devin", binary: "devin" },
  { provider: "antigravity", displayName: "Antigravity", binary: "agy" },
  { provider: "vibe", displayName: "Mistral Vibe", binary: "vibe" },
] as const satisfies ReadonlyArray<{ provider: BuiltInProviderKind; displayName: string; binary: string }>;

/** CLIs distributed through npm or bun, whose global shims land outside PATH on some machines. */
const PACKAGE_MANAGER_CLIS: ReadonlySet<BuiltInProviderKind> = new Set([
  "codex",
  "claude-code",
  "opencode",
  "gemini",
  "copilot",
  "qwen",
]);

/** Model ids a terminal launch accepts; OpenRouter aliases such as "openrouter/~x/y" are left out. */
const LAUNCHABLE_MODEL_ID = /^[A-Za-z0-9._:/[\]=,-]+$/u;

type ListedSpec = (typeof LISTED)[number];

export type CliProbe = {
  grokBuild?: () => Promise<ProviderDiscovery>;
  grokModelOutput?: (command: string) => Promise<string | undefined>;
  legacyGrok?: boolean;
  /** Settles once `pathEntries` is complete. */
  ready?: () => Promise<void>;
  pathEntries: readonly string[];
  homeDir?: string;
  localAppData?: string;
  /** Roaming AppData on Windows, where npm puts global CLI shims. */
  appData?: string;
  platform: NodeJS.Platform;
  fileExists(filePath: string): boolean;
  readVersion?(command: string): Promise<string | undefined>;
  /** Models the CLI offers. Undefined means unknown, never "no models". */
  readModels?(provider: ListedProviderKind, command: string): Promise<readonly ProviderModelOption[] | undefined>;
  /** Who the CLI is signed in as. Most agents say so in their files; Cursor only through its own command. */
  readLogin?(provider: ListedProviderKind, command: string): Promise<AgentLogin | undefined>;
  /** Dynamic ACP agents saved by the person from the ACP Registry or custom configuration. */
  savedAcpAgents?: () => readonly SavedAcpAgent[];
};

const VERSION_TIMEOUT_MS = 5_000;
const MODEL_TIMEOUT_MS = 10_000;
/** Starting a Claude Code or Codex session to ask for its models takes longer than a plain listing. */
const SESSION_MODEL_TIMEOUT_MS = 25_000;
/** Model lists change rarely and listing them spawns the CLI, so they outlive the 20 s discovery cache. */
const MODEL_CACHE_MS = 10 * 60_000;
const MODEL_FAILURE_CACHE_MS = 60_000;
const MAX_MODEL_OUTPUT_CHARS = 256_000;
/** `opencode models --verbose` prints a JSON block per model, several hundred kilobytes for every provider. */
const MAX_VERBOSE_MODEL_OUTPUT_CHARS = 2_000_000;

/** Claude Code's --effort levels. Haiku takes none. */
const CLAUDE_CODE_REASONING = ["low", "medium", "high", "xhigh", "max"];

/** Claude Code accepts these aliases for its current models. */
export const CLAUDE_CODE_MODELS: readonly ProviderModelOption[] = [
  { id: "sonnet", label: "Sonnet", reasoningEfforts: CLAUDE_CODE_REASONING },
  { id: "opus", label: "Opus", reasoningEfforts: CLAUDE_CODE_REASONING },
  { id: "haiku", label: "Haiku", reasoningEfforts: [] },
];

/** Codex lists levels per model only over its app server, so this is the set its coding models share. */
const CODEX_REASONING = ["low", "medium", "high", "xhigh"];

/** Droid marks its own default model in the model list. */
const DROID_DEFAULT_LABEL = /\s+\(default\)$/u;

export function createDefaultCliProbe(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CliProbe {
  if (env.ZLI_TEST_PROVIDER === "mock") return mockCodexProbe(platform, env.ZLI_TEST_CLI_DIR);
  const api = platform === "win32" ? win32 : posix;
  const homeDir = platform === "win32" ? env.USERPROFILE : env.HOME;
  const localAppData = env.LOCALAPPDATA;
  const appData = platform === "win32" ? env.APPDATA : undefined;
  return {
    ...(env === process.env ? { ready: applyLoginShellPath } : {}),
    // Read each time: the login shell's PATH arrives after the probe is made.
    get pathEntries() {
      return (env.PATH ?? "").split(api.delimiter).filter((entry) => entry.length > 0);
    },
    ...(homeDir ? { homeDir } : {}),
    ...(localAppData ? { localAppData } : {}),
    ...(appData ? { appData } : {}),
    platform,
    fileExists: (filePath) => fileLooksExecutable(filePath, platform),
    readVersion: (command) => readCachedCliVersion(command),
    grokModelOutput: (command) =>
      readCliOutput(command, ["models"], { timeoutMs: MODEL_TIMEOUT_MS, maxChars: MAX_MODEL_OUTPUT_CHARS }),
    readModels: (provider, command) => readCachedCliModels(provider, command),
    ...(homeDir
      ? {
          readLogin: async (provider: ListedProviderKind, command: string) => {
            if (!isBuiltInProvider(provider)) return undefined;
            const options = { timeoutMs: MODEL_TIMEOUT_MS, maxChars: MAX_MODEL_OUTPUT_CHARS };
            if (provider === "cursor-agent") {
              const status = await readCliOutput(command, ["status", "--format", "json"], options);
              if (
                status &&
                /(?:unknown|unrecognized|unexpected|invalid) (?:option|argument).*--format/iu.test(status)
              ) {
                return parseCursorStatus(await readCliOutput(command, ["status"], options));
              }
              return parseCursorStatus(status);
            }
            const login = await readAgentLogin(provider, { home: homeDir, env });
            if (provider !== "grok" || login?.status !== "signed-out") return login;
            return parseGrokLogin(await readCliOutput(command, ["models"], options)) ?? login;
          },
        }
      : {}),
  };
}

/**
 * The mock provider has no Codex binary. E2E still needs Start Codex enabled. A test that runs a terminal
 * agent puts a stand-in `codex` script in `ZLI_TEST_CLI_DIR`, since the default directory never exists.
 */
function mockCodexProbe(platform: NodeJS.Platform, testCliDir: string | undefined): CliProbe {
  const api = platform === "win32" ? win32 : posix;
  const directory = testCliDir ?? (platform === "win32" ? "C:\\zli\\mock-provider" : "/zli/mock-provider");
  const codexPath = api.join(directory, platform === "win32" ? "codex.exe" : "codex");
  return {
    pathEntries: [directory],
    platform,
    fileExists: (filePath) => filePath === codexPath,
    readVersion: async (command) => (command === codexPath ? "codex mock" : undefined),
  };
}

export function fileLooksExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function unavailableProviderDiscovery(reason = "Provider discovery failed."): ProviderDiscovery[] {
  return LISTED.map((spec) => ({
    provider: spec.provider,
    displayName: spec.displayName,
    status: "missing",
    reason,
  }));
}

/** Pass `models: false` when only the executable path matters, such as resolving a command to spawn. */
export async function discoverCliProviders(
  probe: CliProbe,
  options: {
    models?: boolean;
    /** Off skips running each CLI's --version, for callers that only need where it is. */
    version?: boolean;
    /** Looks for this agent only. */
    only?: ListedProviderKind;
  } = {},
): Promise<ProviderDiscovery[]> {
  await probe.ready?.();
  const includeModels = options.models ?? true;
  const includeVersion = options.version ?? true;
  const specs = LISTED.filter((spec) =>
    options.only ? spec.provider === options.only : !probe.grokBuild || probe.legacyGrok || spec.provider !== "grok",
  );
  const found = await Promise.all(
    specs.map((spec) =>
      spec.provider === "cursor-agent" && probe.grokBuild
        ? discoverGrokBuild(probe, probe.grokBuild)
        : discoverOne(spec, probe, includeModels, includeVersion),
    ),
  );
  // Fable runs only on Claude plans that include it. When the person's Claude login says theirs does not, every
  // agent's Fable models go, OpenCode's and Copilot's routes to it too, so none is offered and then refused.
  const claude = found.find((entry) => entry.provider === "claude-code");
  const claudePlan = claude?.status === "found" && claude.login?.status === "signed-in" ? claude.login.plan : undefined;
  const builtIn = found.map((entry) => {
    if (entry.status !== "found" || !entry.models) return entry;
    const models = modelsForPlan(entry.models, claudePlan);
    return models === entry.models ? entry : { ...entry, models: [...models] };
  });
  const savedAcp = (probe.savedAcpAgents?.() ?? [])
    .filter((agent) => !options.only || options.only === agent.id)
    .map(
      (agent): ProviderDiscovery => ({
        provider: agent.id,
        displayName: agent.name,
        status: "found",
        path: [agent.command, ...agent.args].join(" "),
        ...(agent.version ? { version: agent.version } : {}),
        acpSource: agent.source,
        ...(isHttpUrl(agent.iconUrl) ? { iconUrl: agent.iconUrl } : {}),
        ...(agent.description ? { description: agent.description } : {}),
        chatOnly: true,
      }),
    );
  return [...builtIn, ...savedAcp];
}

/** Resolves a bare executable name against PATH (including Windows .cmd/.exe/.bat/.ps1 shims). */
export function resolveBareCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (/[\\/]/u.test(command)) return command;
  const api = platform === "win32" ? win32 : posix;
  const rawPath = env.PATH ?? env.Path ?? "";
  const entries = rawPath.split(api.delimiter).filter((entry) => entry.length > 0);
  const hasExt = platform === "win32" && /\.[a-z0-9]+$/iu.test(command);
  const suffixes = platform === "win32" ? (hasExt ? [""] : [".exe", ".cmd", ".bat", ".ps1", ""]) : [""];
  for (const dir of entries) {
    for (const suffix of suffixes) {
      const candidate = api.join(dir, `${command}${suffix}`);
      if (fileLooksExecutable(candidate, platform)) return candidate;
    }
  }
  return command;
}

function isHttpUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  try {
    const protocol = new URL(raw).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Bounded `--version` read. This does not start an agent session. */
export async function readCliVersion(
  command: string,
  args: readonly string[] = ["--version"],
  timeoutMs = VERSION_TIMEOUT_MS,
): Promise<string | undefined> {
  return sanitizeVersion(await readCliOutput(command, args, { timeoutMs, maxChars: 240, keepPartial: true }));
}

/**
 * Runs a short, non-agent CLI command and collects stdout and stderr. A command
 * still running at the timeout is killed; its partial output is kept only when asked.
 */
export function readCliOutput(
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; maxChars: number; keepPartial?: boolean },
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnCli(command, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve(undefined);
      return;
    }
    child.unref();
    let settled = false;
    let output = "";
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(options.keepPartial ? output : undefined);
    }, options.timeoutMs);
    const collect = (chunk: Buffer | string) => {
      if (output.length < options.maxChars) output += chunk.toString();
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", () => finish(undefined));
    child.once("close", () => finish(output));
  });
}

/** CLI arguments that start each ACP agent's stdio session, used to query its live model list. */
export const ACP_MODEL_ARGS = {
  opencode: ["acp"],
  gemini: ["--acp"],
  copilot: ["--acp"],
  kimi: ["acp"],
  qwen: ["--acp"],
  goose: ["acp"],
  grok: ["agent", "stdio"],
  devin: ["acp"],
  antigravity: ["acp"],
  vibe: [],
} as const satisfies Partial<Record<BuiltInProviderKind, readonly string[]>>;

type CliModels = Promise<readonly ProviderModelOption[] | undefined>;
type CachedModels = {
  build: string | undefined;
  expiresAt: number;
  value: CliModels;
  /** `value` holds models, so it can stand in while a newer listing loads. */
  listed: boolean;
};
const modelCache = new Map<string, CachedModels>();
const versionCache = new Map<string, { build: string; expiresAt: number; value: Promise<string | undefined> }>();

/**
 * Which build a command runs, read from the file behind its links. An installer replaces that file, so this
 * changes with an update. Shims from Volta, mise, asdf, and Scoop stay the same, which is why caches expire too.
 */
function cliBuild(command: string): string | undefined {
  try {
    const path = realpathSync(command);
    const { ino, size, mtimeMs, ctimeMs } = statSync(path);
    return [path, ino, size, mtimeMs, ctimeMs].join("\u0000");
  } catch {
    return undefined;
  }
}

/** The CLI's version, asked once per installed build: every discovery needs it, and asking starts the CLI. */
export function readCachedCliVersion(
  command: string,
  now: () => number = Date.now,
  read: (command: string) => Promise<string | undefined> = readCliVersion,
): Promise<string | undefined> {
  const build = cliBuild(command);
  if (build === undefined) return read(command);
  const cached = versionCache.get(command);
  if (cached && cached.build === build && cached.expiresAt > now()) return cached.value;
  const entry = { build, expiresAt: now() + MODEL_CACHE_MS, value: read(command).catch(() => undefined) };
  versionCache.set(command, entry);
  void entry.value.then((version) => {
    // Asked again soon, but not by every discovery: a CLI that hangs takes the whole timeout each time.
    if (version === undefined) entry.expiresAt = now() + MODEL_FAILURE_CACHE_MS;
  });
  return entry.value;
}

/** Drops cached versions and model listings so the next discovery asks the CLIs again. */
export function forgetCachedCliModels(provider?: ListedProviderKind): void {
  versionCache.clear();
  if (!provider) {
    modelCache.clear();
    return;
  }
  const prefix = `${provider}\u0000`;
  for (const key of modelCache.keys()) {
    if (key.startsWith(prefix)) modelCache.delete(key);
  }
}

/**
 * Shared across probes so session starts and discovery refreshes reuse one listing. A listing that expired is
 * still answered with while the next one loads: listing starts the CLI and can take many seconds, and opening an
 * agent terminal waits for discovery.
 */
export function readCachedCliModels(
  provider: ListedProviderKind,
  command: string,
  now: () => number = Date.now,
  read: (provider: ListedProviderKind, command: string) => CliModels = readCliModels,
): CliModels {
  if (!isBuiltInProvider(provider)) return Promise.resolve(undefined);
  const key = `${provider}\u0000${command}`;
  const build = cliBuild(command);
  const cached = modelCache.get(key);
  const known = cached?.build === build ? cached : undefined;
  if (known && known.expiresAt > now()) return known.value;
  const listing = read(provider, command).catch(() => undefined);
  const entry = {
    build,
    expiresAt: now() + MODEL_CACHE_MS,
    value: known?.listed ? known.value : listing,
    listed: known?.listed ?? false,
  };
  modelCache.set(key, entry);
  void listing.then((models) => {
    entry.value = listing;
    entry.listed = models !== undefined;
    if (!models) entry.expiresAt = now() + MODEL_FAILURE_CACHE_MS;
  });
  return entry.value;
}

export async function readCliModels(
  provider: ListedProviderKind,
  command: string,
): Promise<readonly ProviderModelOption[] | undefined> {
  switch (provider) {
    case "claude-code":
      // The CLI lists the models this account can use, Fable and dated versions included. The built-in
      // aliases stand in when it cannot be asked.
      return (await readClaudeCodeModels(command)) ?? CLAUDE_CODE_MODELS;
    case "codex":
      return readCodexModels(command);
    case "cursor-agent":
      return parseCursorModels(
        await readCliOutput(command, ["models"], { timeoutMs: MODEL_TIMEOUT_MS, maxChars: MAX_MODEL_OUTPUT_CHARS }),
      );
    case "droid":
      // Live session init includes feature-flagged and custom models enabled for this account;
      // `droid exec --help` only prints the static default list, so it serves as a fallback.
      return (
        (await readDroidModels(command)) ??
        parseDroidModels(
          await readCliOutput(command, ["exec", "--help"], {
            timeoutMs: MODEL_TIMEOUT_MS,
            maxChars: MAX_MODEL_OUTPUT_CHARS,
          }),
        )
      );
    case "opencode":
      // The verbose list names each model's reasoning variants; newer OpenCode builds removed --verbose and expose
      // models and thought levels through `opencode acp`, with plain `opencode models` as a last fallback.
      return (
        parseOpenCodeVerboseModels(
          await readCliOutput(command, ["models", "--verbose"], {
            timeoutMs: MODEL_TIMEOUT_MS,
            maxChars: MAX_VERBOSE_MODEL_OUTPUT_CHARS,
          }).catch(() => undefined),
        ) ??
        (await readAcpSessionModels(command, ACP_MODEL_ARGS.opencode)) ??
        parseOpenCodeModels(
          await readCliOutput(command, ["models"], { timeoutMs: MODEL_TIMEOUT_MS, maxChars: MAX_MODEL_OUTPUT_CHARS }),
        )
      );
    case "grok":
      return (
        (await readAcpSessionModels(command, ACP_MODEL_ARGS.grok)) ??
        parseGrokModels(
          await readCliOutput(command, ["models"], { timeoutMs: MODEL_TIMEOUT_MS, maxChars: MAX_MODEL_OUTPUT_CHARS }),
        )
      );
    case "gemini":
    case "copilot":
    case "kimi":
    case "qwen":
    case "goose":
    case "devin":
      return readAcpSessionModels(command, ACP_MODEL_ARGS[provider]);
    case "antigravity":
      return (
        (await readAcpSessionModels(command, ACP_MODEL_ARGS.antigravity)) ??
        parseAntigravityModels(
          await readCliOutput(command, ["models"], { timeoutMs: MODEL_TIMEOUT_MS, maxChars: MAX_MODEL_OUTPUT_CHARS }),
        )
      );
    case "vibe":
      return readAcpSessionModels(vibeAcpCommand(command), ACP_MODEL_ARGS.vibe);
    default:
      return undefined;
  }
}

/**
 * Starts the CLI, writes `input` one JSON line at a time, and resolves with the first stdout line `pick`
 * accepts. The CLI is stopped as soon as it answers, or after the timeout.
 */
export function askCliJson<T>(
  command: string,
  args: readonly string[],
  input: readonly unknown[],
  pick: (message: unknown, write: (message: unknown) => void) => T | undefined,
  options: { timeoutMs: number; cwd?: string },
): Promise<T | undefined> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnCli(command, args, {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        ...(options.cwd ? { cwd: options.cwd } : {}),
      });
    } catch {
      resolve(undefined);
      return;
    }
    let settled = false;
    let buffer = "";
    let read = 0;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      read += chunk.length;
      if (read > MAX_MODEL_OUTPUT_CHARS * 4) {
        finish(undefined);
        return;
      }
      const text = chunk.toString();
      buffer += text;
      if (!text.includes("\n")) return;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.startsWith("{")) continue;
        try {
          const found = pick(JSON.parse(line), write);
          if (found !== undefined) {
            finish(found);
            return;
          }
        } catch {
          // Not JSON; keep reading.
        }
      }
    });
    child.once("error", () => finish(undefined));
    child.once("close", () => finish(undefined));
    child.stdin?.on("error", () => undefined);
    const write = (message: unknown) => child.stdin?.write(`${JSON.stringify(message)}\n`);
    for (const message of input) write(message);
  });
}

/** Asks a Claude Code session for its models, the way its own model menu gets them. No turn runs. */
async function readClaudeCodeModels(command: string): Promise<ProviderModelOption[] | undefined> {
  return askCliJson(
    command,
    ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    [{ type: "control_request", request_id: "zli_models", request: { subtype: "initialize" } }],
    (message) => {
      const reply = message as { type?: string; response?: { request_id?: string; response?: unknown } };
      if (reply.type !== "control_response" || reply.response?.request_id !== "zli_models") return undefined;
      return parseClaudeCodeModels(reply.response.response) ?? null;
    },
    { timeoutMs: SESSION_MODEL_TIMEOUT_MS, cwd: homedir() },
  ).then((models) => models ?? undefined);
}

type ClaudeModelInfo = {
  value?: unknown;
  resolvedModel?: unknown;
  displayName?: unknown;
  supportsEffort?: unknown;
  supportedEffortLevels?: unknown;
  supportsFastMode?: unknown;
};

/**
 * Claude Code's initialize answer lists a "default" entry, its aliases (opus, sonnet, fable, haiku), then
 * dated versions. The default entry is dropped: the menu's own "Default" row stands for it, and the model it
 * resolves to is marked instead.
 */
export function parseClaudeCodeModels(response: unknown): ProviderModelOption[] | undefined {
  const list = (response as { models?: unknown } | undefined)?.models;
  if (!Array.isArray(list)) return undefined;
  const entries = list as ClaudeModelInfo[];
  const resolvedDefault = entries.find((entry) => entry.value === "default")?.resolvedModel;
  const models: ProviderModelOption[] = [];
  let markedDefault = false;
  for (const entry of entries) {
    if (typeof entry.value !== "string" || entry.value === "default") continue;
    const label = typeof entry.displayName === "string" ? entry.displayName : entry.value;
    const before = models.length;
    pushModel(models, entry.value, label);
    const model = models[before];
    if (!model) continue;
    const levels = Array.isArray(entry.supportedEffortLevels)
      ? entry.supportedEffortLevels.filter((level): level is string => typeof level === "string")
      : [];
    model.reasoningEfforts = entry.supportsEffort === true ? levels.slice(0, 20) : [];
    if (entry.supportsFastMode === true) model.fast = "on";
    if (!markedDefault && resolvedDefault && entry.resolvedModel === resolvedDefault) {
      model.isDefault = true;
      markedDefault = true;
    }
  }
  return models.length > 0 ? models : undefined;
}

/** Asks Codex's app server for the models this account can use. */
async function readCodexModels(command: string): Promise<ProviderModelOption[] | undefined> {
  return askCliJson(
    command,
    ["app-server"],
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "zli", version: "2" } } },
      { jsonrpc: "2.0", method: "initialized" },
      { jsonrpc: "2.0", id: 2, method: "model/list", params: {} },
    ],
    (message) => {
      const reply = message as { id?: unknown; result?: unknown; error?: unknown };
      if (reply.id !== 2) return undefined;
      return parseCodexModels(reply.result) ?? null;
    },
    { timeoutMs: SESSION_MODEL_TIMEOUT_MS, cwd: homedir() },
  ).then((models) => models ?? undefined);
}

/** Asks a Droid JSON-RPC session for the models this account can use, including feature-flagged ones. No turn runs. */
async function readDroidModels(command: string): Promise<ProviderModelOption[] | undefined> {
  const cwd = homedir();
  return askCliJson(
    command,
    ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc", "--cwd", cwd],
    [
      {
        jsonrpc: "2.0",
        type: "request",
        factoryApiVersion: "1.0.0",
        id: "zli_models",
        method: "droid.initialize_session",
        params: { machineId: hostname() || "zli", cwd },
      },
    ],
    (message) => {
      const reply = message as { type?: unknown; id?: unknown; result?: unknown; error?: unknown };
      if (reply.type !== "response" || reply.id !== "zli_models") return undefined;
      if (reply.error) return null;
      return parseDroidSessionModels(reply.result) ?? null;
    },
    { timeoutMs: SESSION_MODEL_TIMEOUT_MS, cwd },
  ).then((models) => models ?? undefined);
}

type DroidSessionModelInfo = {
  id?: unknown;
  modelId?: unknown;
  displayName?: unknown;
  shortDisplayName?: unknown;
  supportedReasoningEfforts?: unknown;
  defaultReasoningEffort?: unknown;
};

/** Parses `droid.initialize_session`'s `availableModels` and marks `settings.modelId` as the default. */
export function parseDroidSessionModels(result: unknown): ProviderModelOption[] | undefined {
  const record = result as { availableModels?: unknown; settings?: { modelId?: unknown } } | undefined;
  const list = record?.availableModels;
  if (!Array.isArray(list)) return undefined;
  const defaultModelId = typeof record?.settings?.modelId === "string" ? record.settings.modelId : undefined;
  const models: ProviderModelOption[] = [];
  for (const entry of list as DroidSessionModelInfo[]) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id : typeof entry.modelId === "string" ? entry.modelId : undefined;
    if (!id || !LAUNCHABLE_MODEL_ID.test(id)) continue;
    const label =
      typeof entry.displayName === "string" && entry.displayName.trim()
        ? entry.displayName
        : typeof entry.shortDisplayName === "string" && entry.shortDisplayName.trim()
          ? entry.shortDisplayName
          : id;
    const before = models.length;
    pushModel(models, id, label);
    const model = models.length > before ? models[before] : undefined;
    if (!model) continue;
    if (defaultModelId && id === defaultModelId) model.isDefault = true;
    if (Array.isArray(entry.supportedReasoningEfforts)) {
      const filtered = [
        ...new Set(
          entry.supportedReasoningEfforts.filter(
            (level): level is string => typeof level === "string" && ReasoningEffort.safeParse(level).success,
          ),
        ),
      ].slice(0, 20);
      const efforts = filtered.every((level) => level === "off" || level === "none") ? [] : filtered;
      model.reasoningEfforts = efforts;
      if (typeof entry.defaultReasoningEffort === "string" && efforts.includes(entry.defaultReasoningEffort)) {
        model.defaultReasoningEffort = entry.defaultReasoningEffort;
      }
    }
  }
  return models.length > 0 ? models : undefined;
}

/**
 * Mistral Vibe serves ACP from its own `vibe-acp` executable, which every install method puts beside `vibe`.
 * The extension is kept, so `vibe.exe` gives `vibe-acp.exe`.
 */
export function vibeAcpCommand(vibePath: string): string {
  const cut = Math.max(vibePath.lastIndexOf("/"), vibePath.lastIndexOf("\\")) + 1;
  const name = vibePath.slice(cut).replace(/^vibe(?=\.[A-Za-z0-9]+$|$)/iu, "vibe-acp");
  return `${vibePath.slice(0, cut)}${name}`;
}

/** Opens an ACP session just long enough to read its model and thought_level config options. No turn runs. */
async function readAcpSessionModels(
  command: string,
  args: readonly string[] = ["acp"],
): Promise<ProviderModelOption[] | undefined> {
  return askCliJson(
    command,
    args,
    [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }],
    (message, write) => {
      const reply = message as { id?: unknown; result?: unknown };
      // ACP agents refuse session/new until initialize has answered.
      if (reply.id === 1) {
        if (!reply.result) return null;
        write({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: homedir(), mcpServers: [] } });
        return undefined;
      }
      if (reply.id !== 2) return undefined;
      return parseAcpModelOption(reply.result) ?? null;
    },
    { timeoutMs: SESSION_MODEL_TIMEOUT_MS, cwd: homedir() },
  ).then((models) => models ?? undefined);
}

/** Collects select option entries from either flat `{ value, name }` items or `{ options: [...] }` groups. */
function acpOptionEntries(entries: readonly unknown[]): Array<{ value: string; name?: string }> {
  const items: Array<{ value: string; name?: string }> = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { value?: unknown; name?: unknown; options?: unknown };
    if (typeof record.value === "string") {
      items.push({ value: record.value, ...(typeof record.name === "string" ? { name: record.name } : {}) });
    }
    if (Array.isArray(record.options)) items.push(...acpOptionEntries(record.options));
  }
  return items;
}

/**
 * The values of a session/new reply's "model" config option (or legacy `models.availableModels`), with its
 * current value as the default and any advertised "thought_level" reasoning efforts attached.
 */
export function parseAcpModelOption(result: unknown): ProviderModelOption[] | undefined {
  const record = result as {
    configOptions?: unknown;
    models?: { currentModelId?: unknown; availableModels?: unknown };
  } | null;
  if (!record || typeof record !== "object") return undefined;
  const options = Array.isArray(record.configOptions) ? record.configOptions : [];

  // Matched by category alone, as the running session matches it, so a listed level can always be applied.
  const thought = options.find((entry) => (entry as { category?: unknown })?.category === "thought_level") as
    | { currentValue?: unknown; options?: unknown }
    | undefined;
  const rawLevels = Array.isArray(thought?.options) ? acpOptionEntries(thought.options).map((item) => item.value) : [];
  const filteredLevels = [
    ...new Set(
      rawLevels.filter((level) => level.toLowerCase() !== "default" && ReasoningEffort.safeParse(level).success),
    ),
  ].slice(0, 20);
  const reasoningEfforts = filteredLevels.every((level) => level === "off" || level === "none") ? [] : filteredLevels;
  const currentThought = typeof thought?.currentValue === "string" ? thought.currentValue : undefined;
  const defaultReasoningEffort =
    currentThought && reasoningEfforts.includes(currentThought) ? currentThought : undefined;

  const models: ProviderModelOption[] = [];
  const option = options.find(
    (entry) => (entry as { category?: unknown })?.category === "model" || (entry as { id?: unknown })?.id === "model",
  ) as { currentValue?: unknown; options?: unknown } | undefined;
  if (Array.isArray(option?.options)) {
    for (const entry of acpOptionEntries(option.options)) {
      if (!LAUNCHABLE_MODEL_ID.test(entry.value)) continue;
      const before = models.length;
      pushModel(models, entry.value, entry.name ?? entry.value);
      const added = models.length > before ? models[before] : undefined;
      if (added && entry.value === option.currentValue) added.isDefault = true;
    }
  }
  if (models.length === 0 && Array.isArray(record.models?.availableModels)) {
    const currentModelId = typeof record.models.currentModelId === "string" ? record.models.currentModelId : undefined;
    for (const entry of record.models.availableModels as { modelId?: unknown; name?: unknown }[]) {
      if (typeof entry?.modelId !== "string" || !LAUNCHABLE_MODEL_ID.test(entry.modelId)) continue;
      const before = models.length;
      const label = typeof entry.name === "string" && entry.name.trim() ? entry.name : entry.modelId;
      pushModel(models, entry.modelId, label);
      const added = models.length > before ? models[before] : undefined;
      if (added && currentModelId && entry.modelId === currentModelId) added.isDefault = true;
    }
  }
  if (models.length === 0) return undefined;

  // The levels describe the session's current model only. Other models take the agent-wide list, so a live
  // session's own levels still win for them. Without a current model there is nothing better to go on.
  if (reasoningEfforts.length > 0) {
    const current = models.find((model) => model.isDefault);
    for (const model of current ? [current] : models) {
      model.reasoningEfforts = reasoningEfforts;
      if (defaultReasoningEffort) model.defaultReasoningEffort = defaultReasoningEffort;
    }
  }
  return models;
}

type CodexModelInfo = {
  id?: unknown;
  model?: unknown;
  displayName?: unknown;
  hidden?: unknown;
  isDefault?: unknown;
  defaultReasoningEffort?: unknown;
  supportedReasoningEfforts?: unknown;
  serviceTiers?: unknown;
  additionalSpeedTiers?: unknown;
};

const FAST_TIER = /fast|priority/iu;

/** `model/list` answers { data: Model[] }. Hidden models stay out of the menu. */
export function parseCodexModels(result: unknown): ProviderModelOption[] | undefined {
  const list = (result as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(list)) return undefined;
  const models: ProviderModelOption[] = [];
  for (const entry of list as CodexModelInfo[]) {
    if (entry.hidden === true) continue;
    const id = typeof entry.model === "string" ? entry.model : typeof entry.id === "string" ? entry.id : undefined;
    if (!id) continue;
    const before = models.length;
    pushModel(models, id, typeof entry.displayName === "string" ? entry.displayName : id);
    const model = models[before];
    if (!model) continue;
    if (Array.isArray(entry.supportedReasoningEfforts)) {
      model.reasoningEfforts = entry.supportedReasoningEfforts
        .map((level) => (level as { reasoningEffort?: unknown }).reasoningEffort)
        .filter((level): level is string => typeof level === "string")
        .slice(0, 20);
    }
    if (typeof entry.defaultReasoningEffort === "string") model.defaultReasoningEffort = entry.defaultReasoningEffort;
    if (entry.isDefault === true) model.isDefault = true;
    const tiers = Array.isArray(entry.serviceTiers) ? (entry.serviceTiers as { id?: unknown; name?: unknown }[]) : [];
    const tier = tiers.find(
      (candidate) => typeof candidate.id === "string" && FAST_TIER.test(`${candidate.id} ${String(candidate.name)}`),
    )?.id;
    const speed = Array.isArray(entry.additionalSpeedTiers)
      ? entry.additionalSpeedTiers.find(
          (candidate): candidate is string => typeof candidate === "string" && FAST_TIER.test(candidate),
        )
      : undefined;
    const fast = typeof tier === "string" ? tier : speed;
    if (fast) model.fast = fast.slice(0, 60);
  }
  return models.length > 0 ? models : undefined;
}

/** `cursor-agent models` prints "Available models", then one "id - Label" row per model. */
export function parseCursorModels(output: string | undefined): ProviderModelOption[] | undefined {
  if (!output) return undefined;
  const models: ProviderModelOption[] = [];
  for (const raw of cleanLines(output)) {
    if (/^available models\b/iu.test(raw) || /^tip:/iu.test(raw)) continue;
    const match = /^(\S+)\s+-\s+(.+)$/u.exec(raw);
    if (match?.[1] && match[2]) pushModel(models, match[1], match[2]);
  }
  return models.length > 0 ? models : undefined;
}

/**
 * `droid exec --help` lists "Available Models:" as indented "id   Label" rows, then "Model details:"
 * with each label's reasoning levels.
 */
export function parseDroidModels(output: string | undefined): ProviderModelOption[] | undefined {
  if (!output) return undefined;
  const lines = output.replace(/\r/gu, "").split("\n");
  const start = lines.findIndex((line) => /^\s*available models:\s*$/iu.test(line));
  if (start < 0) return undefined;
  const models: ProviderModelOption[] = [];
  for (const raw of lines.slice(start + 1)) {
    const line = stripInvisible(raw);
    if (!line.trim()) {
      if (models.length > 0) break;
      continue;
    }
    if (!/^\s/u.test(line)) break;
    const match = /^\s+(\S+)\s{2,}(.+)$/u.exec(line);
    if (match?.[1] && match[2]) pushModel(models, match[1], match[2]);
  }
  if (models.length === 0) return undefined;
  const reasoning = parseDroidReasoning(lines);
  return models.map((model) => {
    const levels = reasoning.get(model.label.replace(DROID_DEFAULT_LABEL, ""));
    return levels ? { ...model, ...levels } : model;
  });
}

/** Rows such as "- Opus 5.5: supports reasoning: Yes; supported: [low, high]; default: high", keyed by label. */
function parseDroidReasoning(
  lines: readonly string[],
): Map<string, Pick<ProviderModelOption, "reasoningEfforts" | "defaultReasoningEffort">> {
  const levels = new Map<string, Pick<ProviderModelOption, "reasoningEfforts" | "defaultReasoningEffort">>();
  for (const raw of lines) {
    const match =
      /^\s*-\s+(.+?):\s+supports reasoning:\s*(yes|no)\s*;\s*supported:\s*\[([^\]]*)\]\s*;\s*default:\s*(\S+)/iu.exec(
        stripInvisible(raw),
      );
    if (!match?.[1] || !match[2] || match[3] === undefined || !match[4]) continue;
    if (match[2].toLowerCase() === "no") {
      levels.set(match[1].trim(), { reasoningEfforts: [] });
      continue;
    }
    const supported = match[3]
      .split(",")
      .map((level) => level.trim())
      .filter((level) => ReasoningEffort.safeParse(level).success)
      .slice(0, 20);
    const fallback = match[4].replace(/[;,.]$/u, "");
    levels.set(match[1].trim(), {
      reasoningEfforts: supported,
      ...(supported.includes(fallback) ? { defaultReasoningEffort: fallback } : {}),
    });
  }
  return levels;
}

function providerReasoningEfforts(
  provider: ListedProviderKind,
  models: readonly ProviderModelOption[] | undefined,
): readonly string[] | undefined {
  switch (provider) {
    case "claude-code":
      return CLAUDE_CODE_REASONING;
    case "codex":
      return CODEX_REASONING;
    case "droid":
      return (
        models?.find((model) => model.isDefault || DROID_DEFAULT_LABEL.test(model.label))?.reasoningEfforts ??
        models?.find((model) => model.reasoningEfforts && model.reasoningEfforts.length > 0)?.reasoningEfforts
      );
    case "opencode":
    case "gemini":
    case "copilot":
    case "kimi":
    case "qwen":
    case "goose":
    case "grok":
    case "devin":
    case "antigravity":
    case "vibe":
      return (
        models?.find((model) => model.isDefault)?.reasoningEfforts ??
        models?.find((model) => model.reasoningEfforts && model.reasoningEfforts.length > 0)?.reasoningEfforts
      );
    default:
      return undefined;
  }
}

/**
 * `opencode models --verbose` prints each "provider/model" id on a line of its own, then the model as a JSON block.
 * Its `variants` are the reasoning levels the model takes ("default" is the model's own, offered as sending none);
 * a model without variants takes none. A block cut off at the end is skipped.
 */
export function parseOpenCodeVerboseModels(output: string | undefined): ProviderModelOption[] | undefined {
  if (!output) return undefined;
  const models: ProviderModelOption[] = [];
  const lines = output.replace(/\r/gu, "").split("\n");
  let id: string | undefined;
  let block: string[] = [];
  const finish = () => {
    if (!id || block.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(block.join("\n"));
    } catch {
      return;
    }
    const variants = (parsed as { variants?: unknown } | null)?.variants;
    const levels =
      variants && typeof variants === "object"
        ? Object.keys(variants)
            .filter((level) => level !== "default" && ReasoningEffort.safeParse(level).success)
            .slice(0, 20)
        : [];
    const before = models.length;
    pushModel(models, id, id);
    const added = models.length > before ? models[before] : undefined;
    if (added) added.reasoningEfforts = levels;
  };
  for (const raw of lines) {
    const line = stripInvisible(raw);
    if (!line.startsWith(" ") && !line.startsWith("{") && !line.startsWith("}") && line.includes("/")) {
      finish();
      id = LAUNCHABLE_MODEL_ID.test(line.trim()) ? line.trim() : undefined;
      block = [];
      continue;
    }
    if (id) block.push(line);
  }
  finish();
  return models.length > 0 ? models : undefined;
}

/** `opencode models` prints one "provider/model" id per line. */
export function parseOpenCodeModels(output: string | undefined): ProviderModelOption[] | undefined {
  if (!output) return undefined;
  const models: ProviderModelOption[] = [];
  for (const line of cleanLines(output)) {
    // A broken install prints an error with a link in it.
    if (line.includes("/") && !line.includes("://") && LAUNCHABLE_MODEL_ID.test(line)) pushModel(models, line, line);
  }
  return models.length > 0 ? models : undefined;
}

/**
 * `grok models` prints "Available models:", then one row per model this account can use: "* id (default)"
 * for the default and "- id" for the rest. Signed out, it still prints a short built-in list, which is not
 * what the account will get, so that is skipped.
 */
export function parseGrokModels(output: string | undefined): ProviderModelOption[] | undefined {
  if (!output || /\bnot authenticated\b/iu.test(output)) return undefined;
  const models: ProviderModelOption[] = [];
  let listing = false;
  for (const line of cleanLines(output)) {
    if (/^available models:?$/iu.test(line)) {
      listing = true;
      continue;
    }
    const match = listing ? /^([*-])\s+(\S+)(\s+\(default\))?$/u.exec(line) : null;
    const id = match?.[2];
    if (!id || !LAUNCHABLE_MODEL_ID.test(id)) continue;
    const before = models.length;
    pushModel(models, id, id);
    const added = models.length > before ? models[before] : undefined;
    if (added && (match[1] === "*" || match[3])) added.isDefault = true;
  }
  return models.length > 0 ? models : undefined;
}

/**
 * `agy models` prints "Fetching available models...", then one "id<TAB>label" row per model, such as
 * "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)". Each effort level is its own model id.
 */
export function parseAntigravityModels(output: string | undefined): ProviderModelOption[] | undefined {
  if (!output) return undefined;
  const models: ProviderModelOption[] = [];
  for (const line of cleanLines(output)) {
    const [id, label] = line.split("\t");
    if (!id || label === undefined || !LAUNCHABLE_MODEL_ID.test(id)) continue;
    pushModel(models, id, label || id);
  }
  return models.length > 0 ? models : undefined;
}

export function parseGrokLogin(output: string | undefined): AgentLogin | undefined {
  if (!output || /\bnot authenticated\b/iu.test(output)) return undefined;
  if (cleanLines(output).some((line) => /^you are logged in with (?:grok|cursor)\.com\.?$/iu.test(line))) {
    return { status: "signed-in", method: "subscription" };
  }
  return undefined;
}

const UNIFIED_GROK = /^(?:grok\s+)?v?2\.|\[unified\]/iu;

async function discoverGrokBuild(probe: CliProbe, sdk: () => Promise<ProviderDiscovery>): Promise<ProviderDiscovery> {
  const entry = await sdk();
  if (entry.status !== "found" || entry.login?.status !== "signed-out" || probe.legacyGrok || !probe.grokModelOutput) {
    return entry;
  }
  const grok = LISTED.find((spec) => spec.provider === "grok");
  const path = grok && firstExisting(grok, probe);
  if (!path) return entry;
  const version = await readFoundVersion(probe, path);
  if (!version || !UNIFIED_GROK.test(version)) return entry;
  // A signed-out CLI still returns a default model. Require the same invocation to confirm both.
  const output = await probe.grokModelOutput(path).catch(() => undefined);
  const login = parseGrokLogin(output);
  const models = parseGrokModels(output);
  if (!login || !models) return entry;
  return { ...entry, grokCli: true, path, version, login, models };
}

function pushModel(models: ProviderModelOption[], id: string, label: string): void {
  const cleanLabel = label.replace(/\s+/gu, " ").trim();
  if (id.length > 200 || !cleanLabel) return;
  if (models.some((model) => model.id === id)) return;
  models.push({ id, label: cleanLabel.slice(0, 200) });
}

function cleanLines(output: string): string[] {
  return output
    .split(/\r?\n/u)
    .map((line) => stripInvisible(line).trim())
    .filter((line) => line.length > 0);
}

/** CLI tables can carry ANSI colors and zero-width characters between cells. */
function stripInvisible(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences start with ESC.
  return value.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "").replace(/[\u200b-\u200d\u2060\ufeff]/gu, "");
}

export function sanitizeVersion(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const line = value
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return undefined;
  const compact = line.replace(/\s+/gu, " ").slice(0, 80);
  return compact.length > 0 ? compact : undefined;
}

export function missingReason(provider: ListedProviderKind, displayName: string, platform: NodeJS.Platform): string {
  const notFound = `${displayName} CLI was not found on PATH or in known install locations.`;
  const hint = installHint(provider, platform === "win32" ? "windows" : "posix");
  return hint ? `${notFound} ${hint}` : notFound;
}

async function discoverOne(
  spec: ListedSpec,
  probe: CliProbe,
  includeModels: boolean,
  includeVersion = true,
): Promise<ProviderDiscovery> {
  const path = firstExisting(spec, probe);
  if (!path) {
    return {
      provider: spec.provider,
      displayName: spec.displayName,
      status: "missing",
      reason: missingReason(spec.provider, spec.displayName, probe.platform),
    };
  }
  const [version, models, login] = await Promise.all([
    includeVersion ? readFoundVersion(probe, path) : Promise.resolve(undefined),
    includeModels ? readFoundModels(probe, spec.provider, path) : Promise.resolve(undefined),
    includeModels && probe.readLogin
      ? probe.readLogin(spec.provider, path).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  const reasoningEfforts =
    includeModels && probe.readModels ? providerReasoningEfforts(spec.provider, models) : undefined;
  const unified = spec.provider === "grok" && UNIFIED_GROK.test(version ?? "");
  return {
    provider: spec.provider,
    displayName:
      spec.provider === "grok" && probe.grokBuild ? "Grok CLI (legacy)" : unified ? "Grok Build" : spec.displayName,
    status: "found",
    path,
    ...(version ? { version } : {}),
    ...(models ? { models } : {}),
    ...(reasoningEfforts?.length ? { reasoningEfforts: [...reasoningEfforts] } : {}),
    ...(login ? { login } : {}),
  };
}

/** Claude plans that cannot run Fable, which the CLI lists for every account anyway. */
const NO_FABLE_PLANS = /^(free|pro)$/iu;

/**
 * The models the person can actually run, given their Claude plan. Agents list Fable for every account (Claude
 * Code's alias, OpenCode's and Copilot's routes), but Free and Pro Claude plans cannot use it, so it is left out
 * for them rather than offered and then refused. Without a known plan the list stays as it is.
 */
export function modelsForPlan(
  models: readonly ProviderModelOption[],
  claudePlan: string | undefined,
): readonly ProviderModelOption[] {
  if (!claudePlan || !NO_FABLE_PLANS.test(claudePlan.trim())) return models;
  return models.filter((model) => !/fable/iu.test(`${model.id} ${model.label}`));
}

async function readFoundModels(
  probe: CliProbe,
  provider: ListedProviderKind,
  command: string,
): Promise<ProviderModelOption[] | undefined> {
  if (!probe.readModels) return undefined;
  try {
    const models = await probe.readModels(provider, command);
    return models && models.length > 0 ? models.map((model) => ({ ...model })) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Antigravity CLI, which replaced Gemini CLI for Google sign-ins. Its installer puts agy in
 * ~/.gemini/bin, often without adding it to PATH.
 */
export function findAntigravityCli(probe: CliProbe): string | undefined {
  const api = probe.platform === "win32" ? win32 : posix;
  const names = commandFileNames("agy", probe.platform);
  const dirs = [
    ...probe.pathEntries,
    ...(probe.homeDir ? [api.join(probe.homeDir, ".gemini", "bin"), api.join(probe.homeDir, ".local", "bin")] : []),
    ...(probe.platform === "win32" ? [] : ["/usr/local/bin", "/opt/homebrew/bin"]),
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = api.join(dir, name);
      if (exists(probe, candidate)) return candidate;
    }
  }
  return undefined;
}

function firstExisting(spec: ListedSpec, probe: CliProbe): string | undefined {
  for (const candidate of candidatePaths(spec, probe)) {
    if (isStandIn(spec, candidate)) continue;
    if (exists(probe, candidate)) return candidate;
  }
  return undefined;
}

/**
 * A command on PATH that is not the agent's CLI. VS Code puts a `copilot` shim in bin\copilot-shim that only
 * says the Copilot CLI is missing ("GitHub Copilot CLI was not found", exit code 127), so it must not count as
 * the CLI being installed.
 */
function isStandIn(spec: ListedSpec, candidate: string): boolean {
  return spec.provider === "copilot" && /[\\/]copilot-shim[\\/]/iu.test(candidate);
}

function candidatePaths(spec: ListedSpec, probe: CliProbe): readonly string[] {
  const api = probe.platform === "win32" ? win32 : posix;
  const names = commandFileNames(spec.binary, probe.platform);
  const fromPath = probe.pathEntries.flatMap((dir) => names.map((name) => api.join(dir, name)));
  return [...fromPath, ...knownPaths(spec, probe, api)];
}

function knownPaths(spec: ListedSpec, probe: CliProbe, api: typeof posix | typeof win32): readonly string[] {
  const dirs = installDirs(spec, probe, api);
  const paths: string[] = [];
  for (const dir of dirs) {
    for (const name of commandFileNames(spec.binary, probe.platform)) paths.push(api.join(dir, name));
    if (spec.provider === "cursor-agent" && cursorAliasDir(dir)) {
      for (const name of commandFileNames("agent", probe.platform)) paths.push(api.join(dir, name));
    }
  }
  return paths;
}

function installDirs(spec: ListedSpec, probe: CliProbe, api: typeof posix | typeof win32): string[] {
  const dirs: string[] = [];
  if (probe.homeDir) {
    dirs.push(api.join(probe.homeDir, ".local", "bin"));
    if (spec.provider === "claude-code") dirs.push(api.join(probe.homeDir, ".claude", "local"));
    if (spec.provider === "cursor-agent") {
      dirs.push(api.join(probe.homeDir, ".cursor", "bin"));
      dirs.push(api.join(probe.homeDir, ".local", "share", "cursor-agent"));
    }
    if (spec.provider === "droid") dirs.push(api.join(probe.homeDir, "bin"));
    if (spec.provider === "opencode") dirs.push(api.join(probe.homeDir, ".opencode", "bin"));
    if (spec.provider === "kimi") dirs.push(api.join(probe.homeDir, ".kimi-code", "bin"));
    if (spec.provider === "grok") dirs.push(api.join(probe.homeDir, ".grok", "bin"));
    if (spec.provider === "antigravity") dirs.push(api.join(probe.homeDir, ".gemini", "bin"));
    if (PACKAGE_MANAGER_CLIS.has(spec.provider)) dirs.push(api.join(probe.homeDir, ".bun", "bin"));
    if (probe.platform === "win32") dirs.push(api.join(probe.homeDir, "scoop", "shims"));
  }
  if (probe.platform === "win32" && probe.localAppData && spec.provider === "cursor-agent") {
    dirs.push(api.join(probe.localAppData, "cursor-agent"));
  }
  if (probe.platform === "win32" && probe.localAppData && spec.provider === "devin") {
    dirs.push(api.join(probe.localAppData, "devin", "cli", "bin"));
  }
  if (probe.platform === "win32" && probe.localAppData && spec.provider === "antigravity") {
    dirs.push(api.join(probe.localAppData, "agy", "bin"));
  }
  if (probe.platform === "win32" && probe.appData && PACKAGE_MANAGER_CLIS.has(spec.provider)) {
    dirs.push(api.join(probe.appData, "npm"));
  }
  if (probe.platform === "win32" && probe.localAppData) {
    // On PATH once installed, but an app that was already open keeps the PATH it started with.
    dirs.push(api.join(probe.localAppData, "Microsoft", "WinGet", "Links"));
    if (PACKAGE_MANAGER_CLIS.has(spec.provider)) {
      dirs.push(api.join(probe.localAppData, "pnpm"), api.join(probe.localAppData, "Volta", "bin"));
    }
  }
  if (probe.platform !== "win32") dirs.push("/usr/local/bin", "/opt/homebrew/bin");
  return dirs;
}

function commandFileNames(binary: string, platform: NodeJS.Platform): readonly string[] {
  if (platform === "win32") return [`${binary}.exe`, `${binary}.cmd`, `${binary}.ps1`, binary];
  return [binary];
}

function cursorAliasDir(dir: string): boolean {
  const normalized = dir.replaceAll("\\", "/").toLowerCase();
  return normalized.endsWith("/.cursor/bin") || normalized.endsWith("/cursor-agent");
}

function exists(probe: CliProbe, filePath: string): boolean {
  try {
    return probe.fileExists(filePath);
  } catch {
    return false;
  }
}

async function readFoundVersion(probe: CliProbe, command: string): Promise<string | undefined> {
  if (!probe.readVersion) return undefined;
  try {
    return sanitizeVersion(await probe.readVersion(command));
  } catch {
    return undefined;
  }
}
