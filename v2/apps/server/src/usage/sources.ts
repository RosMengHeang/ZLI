import { type Dirent, promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { UsageFolderOrigin } from "@zli-v2/contracts";

import { devinDataDir } from "../limits/devinLimits.js";
import { parse, record, type UsageProvider } from "./transcripts.js";

/**
 * A folder of one agent's session logs. `home` is the folder the person knows it by, such as ~/.codex for both of
 * Codex's log folders, and is what they turn off. `origin` says why it is read: the agent's usual home, a saved
 * account, one ZLI found, or one the person added.
 */
export type UsageSource = {
  provider: UsageProvider;
  dir: string;
  home?: string;
  origin?: UsageFolderOrigin;
  accountId?: string;
};

type SavedHome = { provider: string; accountId: string; configDir: string };

type Options = {
  home: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  saved(): readonly SavedHome[];
  now?: () => number;
};

/** Other homes appear rarely, so the home folder is looked at again only this often while usage is shown. */
const DETECT_EVERY_MS = 60_000;

/** Where every agent's logs are: the usual homes, saved accounts, and other homes found by their structure. */
export function usageSources(options: Options): () => Promise<UsageSource[]> {
  let found: { at: number; homes: Promise<UsageSource[]> } | undefined;
  return async () => {
    const now = options.now?.() ?? Date.now();
    if (!found || now - found.at > DETECT_EVERY_MS) found = { at: now, homes: detectHomes(options.home) };
    return [...usualSources(options), ...options.saved().flatMap(savedSources), ...(await found.homes)];
  };
}

function claudeHome(home: string, origin: UsageFolderOrigin, accountId?: string): UsageSource[] {
  return [{ provider: "claude-code", dir: join(home, "projects"), home, origin, ...(accountId ? { accountId } : {}) }];
}

function codexHome(home: string, origin: UsageFolderOrigin, accountId?: string): UsageSource[] {
  return ["sessions", "archived_sessions"].map((name) => ({
    provider: "codex",
    dir: join(home, name),
    home,
    origin,
    ...(accountId ? { accountId } : {}),
  }));
}

function one(provider: UsageProvider, home: string, ...path: string[]): UsageSource {
  return { provider, dir: join(home, ...path), home, origin: "default" };
}

function usualSources({ home, env, platform }: Options): UsageSource[] {
  const set = (name: string) => env[name]?.trim() || undefined;
  const data = set("XDG_DATA_HOME") ?? join(home, ".local", "share");
  const config = set("XDG_CONFIG_HOME") ?? join(home, ".config");
  // Droid reads FACTORY_HOME_OVERRIDE in place of the home folder, so its sessions sit under <home>/.factory.
  const droid = join(set("FACTORY_HOME_OVERRIDE") ?? home, ".factory");
  const gemini = join(set("GEMINI_CLI_HOME") ?? home, ".gemini");
  const goose = set("GOOSE_PATH_ROOT");
  const gooseDirs = goose
    ? [join(goose, "data")]
    : platform === "win32"
      ? [join(set("APPDATA") ?? join(home, "AppData", "Roaming"), "Block", "goose", "data")]
      : [
          join(data, "goose"),
          ...(platform === "darwin" ? [join(home, "Library/Application Support/Block/goose")] : []),
        ];
  return [
    ...claudeHome(set("CLAUDE_CONFIG_DIR") ?? join(home, ".claude"), "default"),
    // An app started from the Dock or a menu never sees a CLAUDE_CONFIG_DIR set in the shell, so both homes count.
    ...claudeHome(join(home, ".claude"), "default"),
    ...claudeHome(join(config, "claude"), "default"),
    ...codexHome(set("CODEX_HOME") ?? join(home, ".codex"), "default"),
    ...codexHome(join(home, ".codex"), "default"),
    one("devin", devinDataDir(platform, env, home), "cli", "transcripts"),
    one("droid", droid, "sessions"),
    one("vibe", set("VIBE_HOME") ?? join(home, ".vibe"), "logs", "session", "unified"),
    one("opencode", join(data, "opencode")),
    one("gemini", gemini, "tmp"),
    ...["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp"].map((name) =>
      one("antigravity", join(gemini, name), "conversations"),
    ),
    one("antigravity", join(config, "antigravity"), "conversations"),
    one("copilot", set("COPILOT_HOME") ?? join(home, ".copilot"), "session-state"),
    one("kimi", join(home, ".kimi"), "sessions"),
    one("kimi", join(home, ".kimi-code"), "sessions"),
    one("qwen", join(home, ".qwen"), "projects"),
    one("grok", set("GROK_HOME") ?? join(home, ".grok"), "sessions"),
    ...gooseDirs.map((dir) => one("goose", dir, "sessions")),
  ];
}

function savedSources({ provider, accountId, configDir }: SavedHome): UsageSource[] {
  const saved = (source: UsageSource): UsageSource => ({ ...source, home: configDir, origin: "account", accountId });
  switch (provider) {
    case "claude-code":
      return claudeHome(configDir, "account", accountId);
    case "codex":
      return codexHome(configDir, "account", accountId);
    case "vibe":
      return [saved(one("vibe", configDir, "logs", "session", "unified"))];
    case "droid":
      return [saved(one("droid", configDir, ".factory", "sessions"))];
    default:
      return [];
  }
}

const list = (dir: string) => fs.readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);

/** Folders looked into before a home is judged to hold no logs of a kind. */
const PROBE_DIRS = 40;

/**
 * Other homes of Claude Code and Codex, as made by CLAUDE_CONFIG_DIR and CODEX_HOME: folders in the home folder whose
 * name starts with a dot and that hold those agents' own session files. Only these folders' `projects`, `sessions`,
 * and `archived_sessions` are looked into, so the rest of the home folder is never walked.
 */
export async function detectHomes(home: string): Promise<UsageSource[]> {
  const folders = (await list(home)).filter(
    (entry) => entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
  );
  const found: UsageSource[][] = new Array(folders.length);
  let next = 0;
  const worker = async () => {
    while (next < folders.length) {
      const index = next++;
      const folder = folders[index];
      if (!folder) continue;
      const dir = join(home, folder.name);
      const [claude, codex] = await Promise.all([isClaudeHome(dir), isCodexHome(dir)]);
      found[index] = [...(claude ? claudeHome(dir, "detected") : []), ...(codex ? codexHome(dir, "detected") : [])];
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return found.flat();
}

async function isClaudeHome(dir: string): Promise<boolean> {
  const projects = (await list(join(dir, "projects"))).filter((entry) => entry.isDirectory()).slice(0, PROBE_DIRS);
  for (const project of projects) {
    const path = join(dir, "projects", project.name);
    const logs = (await list(path)).filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).slice(0, 3);
    for (const log of logs) if (await looksLikeClaude(join(path, log.name))) return true;
  }
  return false;
}

const HEAD_BYTES = 128 * 1024;

/** Whether a log's first lines are Claude Code's: turns with its session id, version, and parent links. */
async function looksLikeClaude(path: string): Promise<boolean> {
  const handle = await fs.open(path, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer
      .toString("utf8", 0, bytesRead)
      .split("\n")
      .some((line) => {
        if (!line.includes('"parentUuid"')) return false;
        const row = parse(line);
        return (
          (row?.type === "user" || row?.type === "assistant") &&
          typeof row.sessionId === "string" &&
          typeof row.version === "string" &&
          record(row.message) !== undefined
        );
      });
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const ROLLOUT = /^rollout-.*\.jsonl(?:\.zst)?$/u;

/** Codex files sessions by date, `sessions/2026/12/22/rollout-….jsonl`, and archives them in one flat folder. */
async function isCodexHome(dir: string): Promise<boolean> {
  if ((await list(join(dir, "archived_sessions"))).some((entry) => ROLLOUT.test(entry.name))) return true;
  let level = [join(dir, "sessions")];
  for (const digits of [/^\d{4}$/u, /^\d{2}$/u, /^\d{2}$/u]) {
    const deeper: string[] = [];
    for (const parent of level.slice(0, PROBE_DIRS)) {
      for (const entry of await list(parent)) {
        if (entry.isDirectory() && digits.test(entry.name)) deeper.push(join(parent, entry.name));
      }
    }
    level = deeper;
  }
  for (const day of level.slice(-PROBE_DIRS)) {
    if ((await list(day)).some((entry) => ROLLOUT.test(entry.name))) return true;
  }
  return false;
}

/** Whether a file under a source's folder is one of the agent's logs. */
export function isUsageLog(provider: UsageProvider, path: string): boolean {
  const name = basename(path);
  const parent = basename(dirname(path));
  switch (provider) {
    case "claude-code":
      return name.endsWith(".jsonl");
    case "codex":
      return name.endsWith(".jsonl") || name.endsWith(".jsonl.zst");
    case "devin":
      return name.endsWith(".json");
    case "droid":
      return name.endsWith(".settings.json");
    case "vibe":
      return false;
    case "gemini":
      return /[\\/]chats[\\/]/u.test(path) && /\.jsonl?$/u.test(name);
    case "qwen":
      return (parent === "chats" || parent === "archive") && name.endsWith(".jsonl");
    case "kimi":
      return name === "wire.jsonl";
    case "grok":
      return name === "updates.jsonl";
    case "copilot":
      return name === "events.jsonl";
    case "opencode":
      return /^opencode.*\.db$/u.test(name) || (/^msg_.*\.json$/u.test(name) && /[\\/]message[\\/]/u.test(path));
    case "goose":
      return name === "sessions.db";
    case "antigravity":
      return name.endsWith(".db");
  }
}
