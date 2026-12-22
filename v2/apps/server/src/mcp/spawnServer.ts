import type { ChildProcess, StdioOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

import { withoutPrivateEnv } from "@zli-v2/contracts";
import { killProcessTree, spawnCli } from "@zli-v2/shared";

import { pathKey } from "../browser-tool/browserTool.js";

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * The file a bare command such as `npx` names on Windows. Without a shell, spawn finds only .exe files,
 * and npm puts .cmd shims on PATH.
 */
export function resolveServerCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string {
  if (platform !== "win32") return command;
  const pathExt = Object.keys(env).find((name) => name.toUpperCase() === "PATHEXT");
  const extensions = ((pathExt && env[pathExt]) || DEFAULT_PATHEXT)
    .split(";")
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension.startsWith("."));
  if (extensions.includes(win32.extname(command).toLowerCase())) return command;
  if (/[\\/]/u.test(command)) {
    // A full path typed without its extension, such as C:\nodejs\npx. A relative one depends on the server's folder.
    if (!win32.isAbsolute(command)) return command;
    return extensions.map((extension) => `${command}${extension}`).find((path) => exists(path)) ?? command;
  }
  const dirs = (env[pathKey(env, platform)] ?? "").split(";").filter((dir) => dir.length > 0);
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = win32.join(dir, `${command}${extension}`);
      if (exists(candidate)) return candidate;
    }
  }
  return command;
}

/**
 * The environment a local server runs with: ZLI's own, with the server's values over it.
 *
 * Windows ignores the case of names, and Node keeps only one of `Path` and `PATH`, so ZLI's spelling of a name the
 * server sets is dropped. An app started from the Dock or a Linux launcher gets a bare PATH without Homebrew or the
 * person's own tool folders, so those go at the end of it; otherwise npx and uvx would not be found there.
 */
export function serverEnv(
  own: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): NodeJS.ProcessEnv {
  const inherited = withoutPrivateEnv(base);
  if (platform === "win32") {
    const names = new Set(Object.keys(own).map((name) => name.toUpperCase()));
    for (const name of Object.keys(inherited)) if (names.has(name.toUpperCase())) delete inherited[name];
  } else {
    const dirs = (inherited.PATH || "/usr/bin:/bin").split(":").filter((dir) => dir.length > 0);
    const tools = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      ...[".local", ".bun", ".cargo", ".volta"].map((folder) => posix.join(home, folder, "bin")),
    ];
    inherited.PATH = [...new Set([...dirs, ...tools])].join(":");
  }
  return { ...inherited, ...own };
}

/**
 * Starts a local MCP server without a shell. Its env adds to ZLI's own, as agents do. `detached: false` keeps it in
 * this process's group, so what ends an agent and its relay ends the server too.
 */
export function spawnMcpServer(
  spec: { command: string; args: readonly string[]; env: Readonly<Record<string, string>>; cwd?: string },
  stdio: StdioOptions,
  options: { detached?: false } = {},
): ChildProcess {
  const env = serverEnv(spec.env);
  return spawnCli(resolveServerCommand(spec.command, env), spec.args, {
    env,
    stdio,
    windowsHide: true,
    ...options,
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
  });
}

/**
 * Ends the server and anything it started, such as the node process behind npx. One kept in this process's group
 * (`detached: false`) ends alone off Windows; what it started ends with the agent.
 */
export function stopMcpServer(child: ChildProcess): void {
  child.stdin?.end();
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    killProcessTree(child);
  } catch {
    // Already gone.
  }
}

const INSTALL_HINTS: Record<string, string> = {
  npx: "Install Node.js",
  npm: "Install Node.js",
  node: "Install Node.js",
  pnpm: "Install pnpm",
  uvx: "Install uv",
  uv: "Install uv",
  python: "Install Python",
  python3: "Install Python",
  docker: "Install Docker",
  bun: "Install Bun",
  bunx: "Install Bun",
  deno: "Install Deno",
};

/** What to tell the person when the server's command did not start. */
export function startProblem(command: string, error: unknown): string {
  const name = command.split(/[\\/]/u).at(-1) || command;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === "ENOENT") {
    const key = name.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/u, "");
    const hint = INSTALL_HINTS[key] ?? `Check that ${name} is installed and on your PATH`;
    return `ZLI could not start ${name}. ${hint}, then try again.`;
  }
  if (code === "EACCES") {
    return `ZLI could not start ${name} because it is not allowed to run. Check its permissions, then try again.`;
  }
  const message = error instanceof Error ? error.message.replace(/\.+$/u, "") : String(error);
  return `ZLI could not start ${name}: ${message}.`;
}
