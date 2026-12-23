import type { PlanLimitProvider } from "@zli-v2/contracts";

import { readAntigravityLimits, readGoogleLogin } from "./antigravityLimits.js";
import { readClaudeLimits } from "./claudeLimits.js";
import { type CodexLimitClient, readCodexLimits, spendCodexReset } from "./codexLimits.js";
import { readCursorLimits } from "./cursorLimits.js";
import { readDevinLimits } from "./devinLimits.js";
import { readDroidLimits } from "./droidLimits.js";
import { findGeminiOAuthClient, readGeminiLimits } from "./geminiLimits.js";
import { readKimiLimits } from "./kimiLimits.js";
import { openCodeCredentials, readOpenCodeLimits } from "./openCodeLimits.js";
import type { LimitRead, LimitReader, LimitTarget, ResetUser } from "./PlanLimits.js";
import { agyRunner, defaultLimitReaderDeps, keyringSecret, runCli } from "./readerDeps.js";

/** Reads each provider's limits the way its own CLI stores the login. */
export function planLimitReader(options: {
  home: string;
  /** Folder holding ZLI's bundled Grok Build SDK login, when used. */
  grokBuildDir?: string;
  /** The installed CLI's path, or undefined when it is not installed. */
  resolveCli(provider: PlanLimitProvider): Promise<string | undefined>;
  connectCodex(command: string, codexHome: string | undefined): Promise<CodexLimitClient>;
  /** Antigravity CLI's path, or undefined when it is not installed. */
  resolveAntigravity(): Promise<string | undefined>;
}): LimitReader {
  const deps = defaultLimitReaderDeps(options.home);
  return async (target: LimitTarget): Promise<LimitRead> => {
    switch (target.provider) {
      case "claude-code":
        return readClaudeLimits(target.configDir ?? process.env.CLAUDE_CONFIG_DIR, deps);
      case "codex": {
        const command = await options.resolveCli("codex");
        if (!command) return { state: "unavailable", message: "Codex is not installed.", windows: [] };
        return readCodexLimits(() => options.connectCodex(command, target.configDir));
      }
      case "gemini": {
        // Google moved Gemini CLI's personal sign-ins to Antigravity CLI, which keeps the login in
        // the OS keyring. A saved account's folder still holds a Gemini CLI login.
        const readGeminiCli = () =>
          readGeminiLimits(target.configDir ?? process.env.GEMINI_CLI_HOME, {
            ...deps,
            oauthClient: async () => {
              const command = await options.resolveCli("gemini");
              return command ? findGeminiOAuthClient(command) : undefined;
            },
          });
        const agy = target.configDir ? undefined : await options.resolveAntigravity();
        if (!agy) return readGeminiCli();
        return readGoogleLogin(() => readAntigravityLimits(agyRunner(agy)), readGeminiCli);
      }
      case "cursor-agent":
        return readCursorLimits(target.configDir, deps, options.grokBuildDir);
      case "droid": {
        // A saved account's folder stands in for the home folder Droid keeps .factory in.
        const home = target.configDir ?? deps.home;
        const env = target.configDir ? { ...process.env, FACTORY_HOME_OVERRIDE: target.configDir } : undefined;
        return readDroidLimits({
          ...deps,
          home,
          secretStore: (service, account, options) => keyringSecret(deps, service, account, undefined, options),
          // Droid's own auth check renews an expired sign-in through Droid, which saves the new tokens.
          refreshLogin: async () => {
            const command = await options.resolveCli("droid");
            if (command) await runCli(command, ["doctor", "--auth", "--json"], env);
          },
        });
      }
      case "kimi":
        return readKimiLimits(target.configDir, deps);
      case "opencode":
        return readOpenCodeLimits({ ...deps, credentials: openCodeCredentials });
      case "devin":
        return readDevinLimits(deps);
      case "antigravity": {
        const agy = await options.resolveAntigravity();
        if (!agy) return { state: "unavailable", message: "Antigravity is not installed.", windows: [] };
        return readAntigravityLimits(agyRunner(agy));
      }
    }
  };
}

/**
 * Spends a free reset where the provider lets another app do it. Only Codex does. Anthropic answers other apps that
 * they are not eligible ("surface"), so Claude's are used in Claude Code itself: see `freeReset` on a terminal launch.
 */
export function freeResetUser(options: {
  resolveCli(provider: PlanLimitProvider): Promise<string | undefined>;
  connectCodex(command: string, codexHome: string | undefined): Promise<CodexLimitClient>;
}): ResetUser {
  return async (target, idempotencyKey) => {
    if (target.provider !== "codex") return undefined;
    const command = await options.resolveCli("codex");
    if (!command) return undefined;
    return spendCodexReset(() => options.connectCodex(command, target.configDir), idempotencyKey);
  };
}
