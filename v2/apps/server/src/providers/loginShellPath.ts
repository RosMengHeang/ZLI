import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { posix } from "node:path";

import { withoutPrivateEnv } from "@zli-v2/contracts";

/** Shells that take `-ilc <command>` and print with `printf`. Others fall back to the usual tool folders. */
const SHELLS: ReadonlySet<string> = new Set(["bash", "dash", "fish", "ksh", "sh", "zsh"]);
/** Startup files can print anything, so the answer is read from between two of these. */
const MARK = "__zli_path__";
/** Long enough for a slow nvm or oh-my-zsh start; a shell that waits for input must not hold agents back. */
const SHELL_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_CHARS = 1_000_000;

export type LoginPathOptions = {
  platform?: NodeJS.Platform;
  home?: string;
  /** The account's shell, for when SHELL is not set. */
  accountShell?: () => string | null;
  readShellPath?: (shell: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  folderExists?: (path: string) => boolean;
  listFolder?: (path: string) => string[];
};

let applied: Promise<void> | undefined;

/**
 * Gives this process the PATH of the person's terminal, once. An app opened from the Dock or a Linux launcher gets
 * only the system's folders, so agents installed through Homebrew, nvm, fnm, mise, asdf, or Volta were not found,
 * and the ones found elsewhere could not start because their `#!/usr/bin/env node` had no node.
 */
export function applyLoginShellPath(): Promise<void> {
  applied ??= loginShellPath(process.env).then((path) => {
    if (path !== undefined) process.env.PATH = path;
  });
  return applied;
}

/** The PATH to use in place of `env`'s, or undefined when it is already the terminal's own. */
export async function loginShellPath(
  env: NodeJS.ProcessEnv,
  options: LoginPathOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  // Windows gives every app the full PATH. TERM is only set in a process that came from a terminal.
  if (platform === "win32" || env.TERM || env.ZLI_TEST_PROVIDER === "mock") return undefined;
  const current = pathEntries(env.PATH);
  const shell = env.SHELL || (options.accountShell ?? accountShell)();
  if (shell && SHELLS.has(posix.basename(shell))) {
    const read = await (options.readShellPath ?? readShellPath)(shell, env).catch(() => undefined);
    const login = pathEntries(read).filter((entry) => posix.isAbsolute(entry));
    if (login.length > 0) {
      // A folder the shell does not know was put there by whoever started ZLI, so it stays first.
      const known = new Set(login);
      return [...new Set([...current.filter((entry) => !known.has(entry)), ...login])].join(":");
    }
  }
  const exists = options.folderExists ?? folderExists;
  const tools = toolFolders(platform, options.home ?? env.HOME ?? homedir(), options.listFolder ?? listFolder);
  return [...new Set([...current, ...tools.filter(exists)])].join(":");
}

function pathEntries(path: string | undefined): string[] {
  return (path ?? "").split(":").filter((entry) => entry.length > 0);
}

/** Where package and version managers put commands, for when the shell cannot be asked. */
function toolFolders(platform: NodeJS.Platform, home: string, list: (path: string) => string[]): string[] {
  const nvm = posix.join(home, ".nvm", "versions", "node");
  const newestNode = list(nvm).sort((left, right) => right.localeCompare(left, "en", { numeric: true }))[0];
  const inHome = (...parts: string[]) => posix.join(home, ...parts);
  return [
    ...(platform === "darwin"
      ? ["/opt/homebrew/bin", "/usr/local/bin", inHome("Library", "pnpm")]
      : ["/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/snap/bin", inHome(".local", "share", "pnpm")]),
    inHome(".local", "bin"),
    inHome(".local", "share", "mise", "shims"),
    inHome(".asdf", "shims"),
    inHome(".volta", "bin"),
    platform === "darwin"
      ? inHome("Library", "Application Support", "fnm", "aliases", "default", "bin")
      : inHome(".local", "share", "fnm", "aliases", "default", "bin"),
    ...(newestNode ? [posix.join(nvm, newestNode, "bin")] : []),
    inHome(".bun", "bin"),
    inHome(".npm-global", "bin"),
    inHome(".cargo", "bin"),
  ];
}

/** Asks the shell for PATH after its login and interactive startup files, as a new terminal window would have it. */
export function readShellPath(
  shell: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = SHELL_TIMEOUT_MS,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(shell, ["-ilc", `printf %s ${MARK}; printenv PATH; printf %s ${MARK}`], {
      cwd: homedir(),
      // oh-my-zsh asks about updates and can start tmux, and either would wait for a person who is not there.
      env: {
        ...withoutPrivateEnv(env),
        ELECTRON_RUN_AS_NODE: undefined,
        TERM: "dumb",
        DISABLE_AUTO_UPDATE: "true",
        ZSH_TMUX_AUTOSTART: "false",
      },
      // A session of its own, so an interactive shell cannot stop ZLI over a terminal they would share.
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    const finish = (path?: string) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.unref();
      resolve(path);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // It ended just now.
      }
      finish();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      // Read as soon as it is printed: an ssh-agent started by the startup files keeps the pipe open.
      const [, path, rest] = output.split(MARK);
      if (rest !== undefined) finish(path?.trim());
      else if (output.length > MAX_OUTPUT_CHARS) finish();
    });
    child.once("error", () => finish());
    child.once("close", () => finish());
  });
}

/** The shell of the account ZLI runs as, from the system. */
export function accountShell(): string | null {
  try {
    return userInfo().shell;
  } catch {
    return null;
  }
}

function folderExists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function listFolder(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
