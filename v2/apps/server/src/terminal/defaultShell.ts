import { accessSync, constants, lstatSync } from "node:fs";
import { posix, win32 } from "node:path";

import { pathKey } from "../browser-tool/browserTool.js";
import { accountShell } from "../providers/loginShellPath.js";

type ShellHost = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  accountShell?: () => string | null;
  isProgram?: (path: string) => boolean;
};

/** What clients send for a new terminal. They may be on another computer, so they only name a shell that is always there. */
const PLACEHOLDERS: ReadonlySet<string> = new Set(["/bin/bash", "powershell.exe"]);
/** What accounts without a login have as their shell. */
const NOT_SHELLS: ReadonlySet<string> = new Set(["false", "nologin", "true", "sync"]);

/** The shell for a terminal a client asked for: this computer's own choice, unless the client named another one. */
export function interactiveShell(requested: string, host: ShellHost = {}): string {
  if (!PLACEHOLDERS.has(requested)) return requested;
  const env = host.env ?? process.env;
  const platform = host.platform ?? process.platform;
  const isProgram = host.isProgram ?? ((path: string) => looksRunnable(path, platform));
  if (platform === "win32") return newestPowerShell(env, isProgram);
  const own = [env.SHELL, (host.accountShell ?? accountShell)()].find(
    (shell) => shell && posix.isAbsolute(shell) && !NOT_SHELLS.has(posix.basename(shell)) && isProgram(shell),
  );
  // NixOS and some containers have no /bin/bash.
  return own ?? ["/bin/bash", "/bin/sh"].find(isProgram) ?? requested;
}

/** PowerShell 7 when it is installed. Windows PowerShell comes with every Windows. */
function newestPowerShell(env: NodeJS.ProcessEnv, isProgram: (path: string) => boolean): string {
  const dirs = (env[pathKey(env, "win32")] ?? "").split(";").filter((dir) => win32.isAbsolute(dir));
  const programs = env.ProgramFiles ?? env.PROGRAMFILES;
  if (programs) dirs.push(win32.join(programs, "PowerShell", "7"));
  return dirs.map((dir) => win32.join(dir, "pwsh.exe")).find(isProgram) ?? "powershell.exe";
}

function looksRunnable(path: string, platform: NodeJS.Platform): boolean {
  try {
    // PowerShell from the Microsoft Store is an alias that can be started but not opened, so stat fails on it.
    if (platform === "win32") lstatSync(path);
    else accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
