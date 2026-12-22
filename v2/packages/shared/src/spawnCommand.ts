import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";

import { stopTree } from "./processTree.js";

export type SpawnPlan = {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
  wrapped: boolean;
};

const CMD_META = /([()\][%!^"`<>&|;, *?])/gu;

/**
 * Node refuses to spawn .cmd/.bat files without a shell (CVE-2024-27980), and
 * cannot run .ps1 at all. npm, Cursor, and Claude installers ship those shims
 * on Windows, so they are routed through cmd.exe or PowerShell explicitly with
 * cross-spawn style escaping instead of `shell: true`.
 */
export function planSpawn(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SpawnPlan {
  if (platform !== "win32") return { command, args: [...args], windowsVerbatimArguments: false, wrapped: false };
  const lower = command.toLowerCase();
  if (isCmdExe(lower, env) && args[0] === "/d" && args[1] === "/s" && args[2] === "/c") {
    // "/s /c" makes cmd.exe strip one pair of outer quotes and run the rest as typed, so the caller
    // has already quoted the line and re-quoting it would break operators such as > and &&.
    return { command, args: [...args], windowsVerbatimArguments: true, wrapped: false };
  }
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    // cmd.exe reads the arguments twice: here, and again where the shim passes `%*` on. On that second read a quote
    // inside an argument ends the quoting, so an operator after it, such as the & in a JSON argument with a URL,
    // would start another command. One such quote turns the quoting around for every argument after it too, so then
    // all of them are escaped for both reads.
    const twice = args.some((arg) => arg.includes('"'));
    const quoted = args.map((arg) => (twice ? quoteCmdArgument(arg).replace(CMD_META, "^$1") : quoteCmdArgument(arg)));
    const line = [quoteCmdArgument(command), ...quoted].join(" ");
    return {
      command: env.ComSpec ?? env.COMSPEC ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
      wrapped: true,
    };
  }
  if (lower.endsWith(".ps1")) {
    return {
      command: "powershell.exe",
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", command, ...args],
      windowsVerbatimArguments: false,
      wrapped: true,
    };
  }
  return { command, args: [...args], windowsVerbatimArguments: false, wrapped: false };
}

function isCmdExe(lower: string, env: NodeJS.ProcessEnv): boolean {
  const name = lower.split(/[\\/]/u).at(-1);
  return name === "cmd" || name === "cmd.exe" || lower === (env.ComSpec ?? env.COMSPEC)?.toLowerCase();
}

export function quoteCmdArgument(value: string): string {
  const quoted = `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\*)$/u, "$1$1")}"`;
  return quoted.replace(CMD_META, "^$1");
}

const trees = new WeakSet<object>();

/**
 * Stops a process with what it started. A child from spawnCli always stops that way. For any other, only Windows has a
 * way to find the rest of the tree, so elsewhere it is the process alone. Does not wait: see processTreesStopped.
 */
export function killProcessTree(
  child: { pid?: number | undefined; kill(signal?: NodeJS.Signals): boolean },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32" || trees.has(child)) return child.kill();
  return stopTree({ pid: child.pid, exitCode: null, signalCode: null }, () => child.kill());
}

/**
 * Spawns a CLI without a shell, routing Windows shims through planSpawn. Its `kill` stops the whole tree: a shim or an
 * agent starts processes of its own that would otherwise keep running. "SIGKILL" skips the grace period.
 *
 * `detached: false` keeps the CLI in this process's group, for a helper that must end along with it. Off Windows,
 * `kill` then stops the CLI alone.
 */
export function spawnCli(command: string, args: readonly string[], options: SpawnOptions = {}): ChildProcess {
  const plan = planSpawn(command, args, process.platform, options.env ?? process.env);
  // Gives the CLI a process group of its own to stop. On Windows it would open a console window instead.
  const ownGroup = process.platform !== "win32" && options.detached !== false;
  const child = spawn(plan.command, plan.args, {
    ...options,
    shell: false,
    detached: ownGroup,
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
  });
  if (process.platform !== "win32" && !ownGroup) return child;
  const killChild = child.kill.bind(child);
  child.kill = (signal: NodeJS.Signals | number = "SIGTERM") =>
    signal === "SIGTERM" || signal === "SIGKILL"
      ? stopTree(child, () => killChild(signal), { force: signal === "SIGKILL" })
      : killChild(signal);
  trees.add(child);
  return child;
}
