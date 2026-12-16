import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { ListedProviderKind } from "@zli-v2/contracts";
import { grokBuildAccount } from "@zli-v2/provider-cursor-agent";

/**
 * The variable that moves each CLI's config and login to another directory. Sources:
 * Codex CODEX_HOME (developers.openai.com/codex/environment-variables), Claude Code CLAUDE_CONFIG_DIR
 * (code.claude.com/docs/en/env-vars), Cursor CURSOR_CONFIG_DIR (cursor.com/docs/cli/reference/configuration),
 * Gemini GEMINI_CLI_HOME (geminicli.com/docs/reference/configuration), Copilot COPILOT_HOME
 * (docs.github.com copilot-cli config dir reference), Kimi KIMI_CODE_HOME (kimi.com/code/docs env-vars),
 * Qwen QWEN_HOME (packages/core/src/config/storage.ts in QwenLM/qwen-code), Grok GROK_HOME (user guide
 * 05-configuration.md, shipped in ~/.grok/docs), Mistral Vibe VIBE_HOME (vibe/utils/vibe_home.py in mistral-vibe). Droid has no documented one: FACTORY_HOME_OVERRIDE is
 * read by Droid 1.27 in place of the home folder, so its login lands in FACTORY_HOME_OVERRIDE/.factory
 * while git and ssh keep the real home.
 */
export const CONFIG_DIR_ENV: Partial<Record<ListedProviderKind, string>> = {
  codex: "CODEX_HOME",
  "claude-code": "CLAUDE_CONFIG_DIR",
  "cursor-agent": "CURSOR_CONFIG_DIR",
  droid: "FACTORY_HOME_OVERRIDE",
  gemini: "GEMINI_CLI_HOME",
  copilot: "COPILOT_HOME",
  kimi: "KIMI_CODE_HOME",
  qwen: "QWEN_HOME",
  grok: "GROK_HOME",
  vibe: "VIBE_HOME",
};

/**
 * Variables a sign-in account adds beside its config directory. Grok's updater installs into
 * GROK_HOME/bin, so without this an account folder could fill with its own copy of Grok.
 */
export const SIGN_IN_EXTRA_ENV: Partial<Record<ListedProviderKind, Readonly<Record<string, string>>>> = {
  grok: { GROK_DISABLE_AUTOUPDATER: "1" },
};

/**
 * The variable each CLI reads an API key from. Codex has none for its app server and TUI (CODEX_API_KEY
 * is for `codex exec` only), so a Codex key goes into auth.json in a private CODEX_HOME instead. Devin
 * WINDSURF_API_KEY: docs.devin.ai/cli/reference/commands (devin acp). Mistral Vibe reads MISTRAL_API_KEY from the
 * environment before its own .env file.
 */
export const API_KEY_ENV: Partial<Record<ListedProviderKind, string>> = {
  "claude-code": "ANTHROPIC_API_KEY",
  "cursor-agent": "CURSOR_API_KEY",
  droid: "FACTORY_API_KEY",
  gemini: "GEMINI_API_KEY",
  copilot: "COPILOT_GITHUB_TOKEN",
  grok: "XAI_API_KEY",
  devin: "WINDSURF_API_KEY",
  vibe: "MISTRAL_API_KEY",
};

/**
 * Arguments that start each CLI's own sign-in. Claude Code, Droid, Gemini, and Qwen Code have no separate
 * login command; started with an empty config directory, they ask the person to sign in first.
 */
const LOGIN_ARGS: Partial<Record<ListedProviderKind, readonly string[]>> = {
  codex: ["login"],
  "claude-code": [],
  "cursor-agent": ["login"],
  droid: [],
  gemini: [],
  copilot: ["login"],
  kimi: ["login"],
  qwen: [],
  grok: ["login"],
  vibe: ["--setup"],
};

export function accountLoginArgs(provider: ListedProviderKind): string[] | undefined {
  const args = LOGIN_ARGS[provider];
  return args ? [...args] : undefined;
}

/** Files that exist only after a sign-in. Other CLIs keep their login where ZLI cannot look. */
export async function signInStatus(provider: ListedProviderKind, dir: string): Promise<"signed-in" | "not-checked"> {
  try {
    switch (provider) {
      case "cursor-agent":
        return (await grokBuildAccount(dir)) ? "signed-in" : "not-checked";
      case "codex":
        return (await isFile(join(dir, "auth.json"))) ? "signed-in" : "not-checked";
      case "claude-code": {
        // macOS keeps the token in the Keychain, but the account record lands in .claude.json everywhere.
        if (await isFile(join(dir, ".credentials.json"))) return "signed-in";
        const config = await readFile(join(dir, ".claude.json"), "utf8").catch(() => "");
        return config.includes('"oauthAccount"') ? "signed-in" : "not-checked";
      }
      case "droid":
        return (await hasDroidLogin(dir)) ? "signed-in" : "not-checked";
      case "gemini":
        return (await isFile(join(dir, ".gemini", "oauth_creds.json"))) ? "signed-in" : "not-checked";
      case "grok":
        return (await grokAuthEntries(dir)).length > 0 ? "signed-in" : "not-checked";
      case "vibe":
        return (await hasVibeLogin(dir)) ? "signed-in" : "not-checked";
      default:
        return "not-checked";
    }
  } catch {
    return "not-checked";
  }
}

/**
 * The sign-ins in Grok's auth.json, one object per "issuer::id" key, each holding a refresh token or key.
 * Never returns tokens to callers outside the accounts code.
 */
export async function grokAuthEntries(dir: string): Promise<Array<Record<string, unknown>>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readFile(join(dir, "auth.json"), "utf8")).replace(/^﻿/u, ""));
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  return Object.values(parsed).filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      ((typeof entry.refresh_token === "string" && entry.refresh_token.length > 0) ||
        (typeof entry.key === "string" && entry.key.length > 0)),
  );
}

/**
 * How Mistral Vibe in `dir` signs in. `vibe --setup` records "oidc" or "api_key" in auth_mechanism.json and keeps
 * the key itself in the system keyring; older setups left oidc_tokens.json or MISTRAL_API_KEY in the .env file.
 */
export async function vibeLoginMethod(dir: string): Promise<"oidc" | "api_key" | undefined> {
  const saved = await readFile(join(dir, "auth_mechanism.json"), "utf8").catch(() => "");
  const mechanism = /"mechanism"\s*:\s*"(oidc|api_key)"/u.exec(saved)?.[1];
  if (mechanism === "oidc" || mechanism === "api_key") return mechanism;
  if (await isFile(join(dir, "oidc_tokens.json"))) return "oidc";
  const env = await readFile(join(dir, ".env"), "utf8").catch(() => "");
  return /^\s*(?:export\s+)?MISTRAL_API_KEY\s*=\s*["']?[^\s"'#]/mu.test(env) ? "api_key" : undefined;
}

export async function hasVibeLogin(dir: string): Promise<boolean> {
  return (await vibeLoginMethod(dir)) !== undefined;
}

/**
 * Droid's encrypted login (auth.v2.keyring and its siblings) in the .factory folder under `home`. While it
 * writes one, Droid leaves auth.v2.write.*.pending folders behind, which are not a login.
 */
export async function hasDroidLogin(home: string): Promise<boolean> {
  return (await droidLoginFiles(home)).length > 0;
}

async function droidLoginFiles(home: string): Promise<string[]> {
  const dir = join(home, ".factory");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && /^auth(\.|$)/u.test(entry.name) && !/\.(pending|tmp|lock)$/u.test(entry.name))
    .map((entry) => join(dir, entry.name));
}

/**
 * When the login on disk last changed, for agents whose sign-in rewrites a file that is already there, so
 * signing in again shows as a change. Undefined for agents ZLI does not track this way.
 */
export async function loginStamp(provider: ListedProviderKind, dir: string): Promise<number | undefined> {
  if (provider !== "droid") return undefined;
  const times = await Promise.all(
    (await droidLoginFiles(dir)).map((file) =>
      stat(file).then(
        (info) => info.mtimeMs,
        () => 0,
      ),
    ),
  );
  return times.length > 0 ? Math.max(...times) : 0;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
