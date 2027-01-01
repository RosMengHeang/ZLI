import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { AgentLogin, ListedProviderKind } from "@zli-v2/contracts";

import { CONFIG_DIR_ENV, grokAuthEntries, hasDroidLogin, vibeLoginMethod } from "./accountEnv.js";

export type LoginContext = { home: string; env: NodeJS.ProcessEnv };

/**
 * Who an agent CLI is signed in as, from the files the CLI itself writes. Only reads; tokens are never
 * returned. Undefined means ZLI cannot tell, so the setup shows nothing rather than a wrong answer.
 */
export async function readAgentLogin(
  provider: ListedProviderKind,
  context: LoginContext,
): Promise<AgentLogin | undefined> {
  try {
    switch (provider) {
      case "claude-code":
        return await claudeLogin(context);
      case "codex":
        return await codexLogin(context);
      case "gemini":
        return await geminiLogin(context);
      case "droid":
        return await droidLogin(context);
      case "opencode":
        return await openCodeLogin(context);
      case "kimi":
        return await kimiLogin(context);
      case "grok":
        return await grokLogin(context);
      case "qwen":
        return await qwenLogin(context);
      case "goose":
        return await gooseLogin(context);
      case "copilot":
        return await copilotLogin(context);
      case "devin":
        return await devinLogin(context);
      case "vibe":
        return await vibeLogin(context);
      default:
        return undefined;
    }
  } catch {
    return undefined;
  }
}

function configDir(provider: ListedProviderKind, context: LoginContext, fallback: string): string {
  const name = CONFIG_DIR_ENV[provider];
  const value = name ? context.env[name]?.trim() : undefined;
  return value || fallback;
}

/**
 * Claude Code writes the signed-in account to .claude.json (beside its config folder by default, inside
 * it when CLAUDE_CONFIG_DIR is set) on every platform, and the plan to .credentials.json outside macOS.
 */
async function claudeLogin(context: LoginContext): Promise<AgentLogin> {
  const custom = context.env.CLAUDE_CONFIG_DIR?.trim();
  const dir = custom || join(context.home, ".claude");
  const config = await readJson(custom ? join(dir, ".claude.json") : join(context.home, ".claude.json"));
  const credentials = await readJson(join(dir, ".credentials.json"));
  const account = record(config?.oauthAccount);
  const oauth = record(credentials?.claudeAiOauth);
  if (account || oauth) {
    return {
      status: "signed-in",
      method: "subscription",
      ...withEmail(text(account?.emailAddress)),
      ...withPlan(text(oauth?.subscriptionType)),
    };
  }
  // What `claude setup-token` prints: a plan's sign-in without the files.
  if (context.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return { status: "signed-in", method: "subscription" };
  if (context.env.ANTHROPIC_API_KEY?.trim() || text(config?.primaryApiKey)) {
    return { status: "signed-in", method: "api-key" };
  }
  return { status: "signed-out" };
}

/** Codex keeps its login in auth.json unless config.toml moves it to the system keychain. */
async function codexLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  const dir = configDir("codex", context, join(context.home, ".codex"));
  const auth = await readJson(join(dir, "auth.json"));
  const tokens = record(auth?.tokens);
  const idToken = text(tokens?.id_token);
  if (idToken) {
    const claims = jwtClaims(idToken);
    const openai = record(claims?.["https://api.openai.com/auth"]);
    return {
      status: "signed-in",
      method: "subscription",
      ...withEmail(text(claims?.email)),
      ...withPlan(text(openai?.chatgpt_plan_type)),
    };
  }
  if (text(auth?.OPENAI_API_KEY)) return { status: "signed-in", method: "api-key" };
  const config = await readFile(join(dir, "config.toml"), "utf8").catch(() => "");
  if (/^\s*cli_auth_credentials_store\s*=\s*"(?:keyring|auto)"/mu.test(config)) return undefined;
  return { status: "signed-out" };
}

/** Gemini CLI records the Google account it signed in with; other ways to sign in leave nothing to read. */
async function geminiLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  const dir = join(configDir("gemini", context, context.home), ".gemini");
  const accounts = await readJson(join(dir, "google_accounts.json"));
  const email = text(accounts?.active);
  if (email || (await isFile(join(dir, "oauth_creds.json")))) return { status: "signed-in", ...withEmail(email) };
  if (context.env.GEMINI_API_KEY?.trim() || context.env.GOOGLE_API_KEY?.trim())
    return { status: "signed-in", method: "api-key" };
  // With encrypted storage on, the token lives in the system keychain and only the chosen sign-in is left here.
  const settings = await readJson(join(dir, "settings.json"));
  if (text(record(record(settings?.security)?.auth)?.selectedType)) return { status: "signed-in" };
  return undefined;
}

/**
 * `devin auth login` writes credentials.toml to its data folder (XDG_DATA_HOME, else ~/.local/share on
 * Linux/macOS; APPDATA on Windows). A missing file still means "cannot tell", not signed out.
 */
async function devinLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  const dataHome = context.env.XDG_DATA_HOME?.trim() || join(context.home, ".local", "share");
  // LoginContext has no platform, so both folders are tried; the Windows one never exists elsewhere.
  const appData = context.env.APPDATA?.trim() || join(context.home, "AppData", "Roaming");
  const files = [join(dataHome, "devin", "credentials.toml"), join(appData, "devin", "credentials.toml")];
  for (const file of files) {
    if (await isFile(file)) return { status: "signed-in", method: "subscription" };
  }
  if (context.env.WINDSURF_API_KEY?.trim()) return { status: "signed-in", method: "api-key" };
  return undefined;
}

/**
 * Droid keeps its login in an encrypted keyring file in ~/.factory (under FACTORY_HOME_OVERRIDE when set), or
 * takes a key from FACTORY_API_KEY.
 */
async function droidLogin(context: LoginContext): Promise<AgentLogin> {
  if (await hasDroidLogin(configDir("droid", context, context.home))) {
    return { status: "signed-in", method: "subscription" };
  }
  if (context.env.FACTORY_API_KEY?.trim()) return { status: "signed-in", method: "api-key" };
  return { status: "signed-out" };
}

/**
 * OpenCode lists every provider it is signed in to in auth.json under its data folder. OAuth entries are
 * subscriptions; the rest are keys. With no file it still runs its free models, so ZLI cannot tell.
 */
async function openCodeLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  const data = context.env.XDG_DATA_HOME?.trim() || join(context.home, ".local", "share");
  const auth = await readJson(join(data, "opencode", "auth.json"));
  if (!auth) return undefined;
  const entries = Object.values(auth).map(record);
  if (entries.length === 0) return { status: "signed-out" };
  const oauth = entries.some((entry) => entry?.type === "oauth");
  return { status: "signed-in", method: oauth ? "subscription" : "api-key" };
}

/**
 * Mistral Vibe's sign-in method from its home, or MISTRAL_API_KEY in the environment, which Vibe reads first.
 * With neither, ZLI cannot tell, since a key in the keyring alone leaves no file.
 */
async function vibeLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  if (context.env.MISTRAL_API_KEY?.trim()) return { status: "signed-in", method: "api-key" };
  const method = await vibeLoginMethod(configDir("vibe", context, join(context.home, ".vibe")));
  if (method === "oidc") return { status: "signed-in", method: "subscription" };
  if (method === "api_key") return { status: "signed-in", method: "api-key" };
  return undefined;
}

/**
 * Kimi Code saves its OAuth token as a JSON file in the credentials folder of its home, and signing in fills
 * config.toml with the account's provider and models. A token with an empty config.toml is a sign-in that never
 * finished setting the account up: it lists no models and cannot run, so it reads as signed out. A Moonshot
 * platform key also lives in config.toml.
 */
async function kimiLogin(context: LoginContext): Promise<AgentLogin> {
  const home = configDir("kimi", context, join(context.home, ".kimi-code"));
  const config = await readFile(join(home, "config.toml"), "utf8").catch(() => "");
  const settings = config.replace(/^\s*#.*$/gmu, "");
  const providers = /^\s*\[(providers|models)\b/mu.test(settings);
  if (/^\s*api_key\s*=\s*"[^"]+"/mu.test(settings)) return { status: "signed-in", method: "api-key" };
  const dir = join(home, "credentials");
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    if (text((await readJson(join(dir, name)))?.access_token))
      return providers ? { status: "signed-in", method: "subscription" } : { status: "signed-out" };
  }
  return { status: "signed-out" };
}

/**
 * Qwen Code keeps a Qwen subscription sign-in in subscription_credentials.json (older builds: oauth_creds.json)
 * in its home, and an API-key setup as the auth type in settings.json.
 */
async function qwenLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  const dir = context.env.QWEN_HOME?.trim() || join(context.home, ".qwen");
  const subscription = await readJson(join(dir, "subscription_credentials.json"));
  if (text(record(subscription?.tokens)?.access_token)) return { status: "signed-in", method: "subscription" };
  if (await isFile(join(dir, "oauth_creds.json"))) return { status: "signed-in", method: "subscription" };
  const settings = await readJson(join(dir, "settings.json"));
  if (text(record(record(settings?.security)?.auth)?.selectedType)) return { status: "signed-in", method: "api-key" };
  return undefined;
}

/**
 * Goose runs on a model provider chosen in its config.yaml (or GOOSE_PROVIDER); the provider's key is in the
 * system keyring, which ZLI does not read, so a chosen provider is as far as ZLI can tell.
 */
async function gooseLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  if (context.env.GOOSE_PROVIDER?.trim()) return { status: "signed-in", method: "api-key" };
  const appData = context.env.APPDATA?.trim();
  const xdg = context.env.XDG_CONFIG_HOME?.trim() || join(context.home, ".config");
  const files = [
    ...(appData ? [join(appData, "Block", "goose", "config", "config.yaml")] : []),
    join(xdg, "goose", "config.yaml"),
  ];
  for (const file of files) {
    const config = await readFile(file, "utf8").catch(() => "");
    if (/^\s*GOOSE_PROVIDER\s*:\s*\S+/mu.test(config)) return { status: "signed-in", method: "api-key" };
  }
  return undefined;
}

/**
 * The Copilot CLI takes a GitHub token from COPILOT_GITHUB_TOKEN, GH_TOKEN, or GITHUB_TOKEN, and otherwise keeps
 * its sign-in in the system keychain, listing who signed in in config.json in its home. Keychain-only is unknown.
 */
async function copilotLogin(context: LoginContext): Promise<AgentLogin | undefined> {
  if (["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"].some((name) => context.env[name]?.trim()))
    return { status: "signed-in", method: "subscription" };
  const dir = context.env.COPILOT_HOME?.trim() || join(context.home, ".copilot");
  const config = await readJson(join(dir, "config.json"));
  const users = config?.logged_in_users ?? config?.loggedInUsers;
  if (Array.isArray(users) && users.length > 0) return { status: "signed-in", method: "subscription" };
  return undefined;
}

/**
 * Grok keeps each browser or SSO sign-in in auth.json in its home, with the account's email. Without one
 * it falls back to XAI_API_KEY.
 */
async function grokLogin(context: LoginContext): Promise<AgentLogin> {
  const [entry] = await grokAuthEntries(configDir("grok", context, join(context.home, ".grok")));
  if (entry) return { status: "signed-in", method: "subscription", ...withEmail(text(entry.email)) };
  if (context.env.XAI_API_KEY?.trim()) return { status: "signed-in", method: "api-key" };
  return { status: "signed-out" };
}

/**
 * What `cursor-agent status` prints: "Logged in as kim@example.com", "Logged in (unable to fetch user
 * details)", or "Not logged in". Anything else is unknown.
 */
export function parseCursorStatus(output: string | undefined): AgentLogin | undefined {
  if (!output) return undefined;
  if (output.trimStart().startsWith("{")) {
    let result: Record<string, unknown> | undefined;
    try {
      result = record(JSON.parse(output));
    } catch {
      return undefined;
    }
    if (result?.isAuthenticated === false) return { status: "signed-out" };
    if (result?.isAuthenticated !== true) return undefined;
    const message = text(result.message);
    if (message && /unable to fetch user details|not logged in/iu.test(message)) return undefined;
    const email = text(result.email) ?? text(result.userEmail) ?? message?.match(/\blogged in as (\S+)/iu)?.[1];
    return { status: "signed-in", method: "subscription", ...withEmail(email) };
  }
  // Colour codes sit around whole lines, so the words still match without stripping them.
  if (/\bnot logged in\b/iu.test(output)) return { status: "signed-out" };
  // Seen with a session the CLI could not use: its models and about commands both said it was not logged in.
  if (/unable to fetch user details/iu.test(output)) return undefined;
  const match = /\blogged in\b(?: as (\S+))?/iu.exec(output);
  if (!match) return undefined;
  return { status: "signed-in", method: "subscription", ...withEmail(match[1]?.replace(/[.,;]$/u, "")) };
}

/** The payload of a JWT, read without checking its signature: it only labels the account. */
export function jwtClaims(token: string): Record<string, unknown> | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    return record(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  } catch {
    return undefined;
  }
}

function withEmail(value: string | undefined): { email?: string } {
  return value?.includes("@") && value.length <= 320 ? { email: value } : {};
}

function withPlan(value: string | undefined): { plan?: string } {
  return value && value.length <= 40 ? { plan: value } : {};
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  const contents = await readFile(path, "utf8").catch(() => undefined);
  if (contents === undefined) return undefined;
  try {
    // PowerShell and some Windows editors save UTF-8 with a byte order mark.
    return record(JSON.parse(contents.replace(/^\uFEFF/u, "")));
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
}
