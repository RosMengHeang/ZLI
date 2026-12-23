import { type ChildProcess, spawn as spawnChild } from "node:child_process";
import { win32 } from "node:path";

export type RunOptions = {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string | Buffer;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Larger output is cut off and the process killed, so a runaway command cannot exhaust memory. */
  readonly maxOutputBytes?: number;
};

export type RunResult = {
  readonly code: number | null;
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly timedOut: boolean;
};

export type SpawnOptions = {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** On Windows, kill() also ends what the command started. Batch files always get this. */
  readonly killTree?: boolean;
};

/** A process that keeps running, such as the emulator or the scrcpy server. */
export type RunningProcess = {
  readonly pid: number | undefined;
  onStdout(listener: (chunk: Buffer) => void): void;
  onStderr(listener: (chunk: Buffer) => void): void;
  write(data: string): void;
  endInput(): void;
  kill(): void;
  /** Resolves with the exit code once the process ends, or null when it was killed by a signal. */
  readonly exited: Promise<number | null>;
};

/** Everything the mobile drivers run goes through this, so tests can script every command. */
export type ProcessRunner = {
  run(command: string, args: readonly string[], options?: RunOptions): Promise<RunResult>;
  spawn(command: string, args: readonly string[], options?: SpawnOptions): RunningProcess;
};

const DEFAULT_MAX_OUTPUT = 64 * 1024 * 1024;

export class ProcessError extends Error {
  constructor(
    message: string,
    readonly result: RunResult,
  ) {
    super(message);
    this.name = "ProcessError";
  }
}

/**
 * A runner whose commands get env unless the caller passes its own. Without it a command inherits the app's whole
 * environment.
 */
export function withDefaultEnv(runner: ProcessRunner, env: NodeJS.ProcessEnv): ProcessRunner {
  return {
    run: (command, args, options) => runner.run(command, args, { ...options, env: options?.env ?? env }),
    spawn: (command, args, options) => runner.spawn(command, args, { ...options, env: options?.env ?? env }),
  };
}

/** Runs a command and throws with its stderr when it fails or times out. */
export async function runChecked(
  runner: ProcessRunner,
  command: string,
  args: readonly string[],
  options?: RunOptions,
): Promise<RunResult> {
  const result = await runner.run(command, args, options);
  if (result.timedOut) throw new ProcessError(`${commandName(command)} did not finish in time.`, result);
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.toString("utf8").trim()).slice(-1_500);
    throw new ProcessError(
      `${commandName(command)} ${args[0] ?? ""} failed${detail ? `: ${detail}` : ` with exit code ${result.code}`}`,
      result,
    );
  }
  return result;
}

export function commandName(command: string): string {
  return (command.split(/[\\/]/u).pop() ?? command).replace(/\.(exe|bat|cmd)$/iu, "");
}

/**
 * Windows runs .bat and .cmd files only through cmd.exe, which re-parses the whole line. Every argument is
 * quoted, and characters cmd.exe would still expand inside quotes are refused rather than escaped.
 */
export function windowsBatchInvocation(
  command: string,
  args: readonly string[],
): { command: string; args: string[]; verbatim: true } {
  for (const value of [command, ...args]) {
    if (/["%^&|<>\r\n!]/u.test(value)) throw new Error(`Cannot pass ${JSON.stringify(value)} to a Windows batch file.`);
  }
  const line = [command, ...args].map((value) => `"${value}"`).join(" ");
  return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

function resolveInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): { command: string; args: string[]; verbatim: boolean } {
  if (platform === "win32" && /\.(bat|cmd)$/iu.test(command)) return windowsBatchInvocation(command, args);
  return { command, args: [...args], verbatim: false };
}

/** Ends a Windows process and everything it started. */
function taskkillTree(child: ChildProcess): void {
  const taskkill = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  spawnChild(taskkill, ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
    .on("error", () => child.kill())
    .on("exit", (code) => {
      if (code !== 0) child.kill();
    });
}

export function createNodeProcessRunner(
  platform: NodeJS.Platform = process.platform,
  endTree: (child: ChildProcess) => void = taskkillTree,
): ProcessRunner {
  /**
   * Windows ends only the process it is given. The rest, such as the java under sdkmanager.bat or the qemu under
   * emulator.exe, would keep running and hold the output pipes open, so the command would never count as exited.
   */
  const ended = new WeakSet<ChildProcess>();
  const end = (child: ChildProcess, tree: boolean) => {
    // Output past the limit asks again with every chunk until the process is gone.
    if (ended.has(child)) return;
    ended.add(child);
    if (tree && platform === "win32" && child.pid !== undefined) endTree(child);
    else child.kill();
  };
  return {
    run: (command, args, options = {}) =>
      new Promise((resolve, reject) => {
        const invocation = resolveInvocation(command, args, platform);
        const child = spawnChild(invocation.command, invocation.args, {
          cwd: options.cwd,
          env: options.env ?? process.env,
          windowsHide: true,
          windowsVerbatimArguments: invocation.verbatim,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const limit = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let size = 0;
        let timedOut = false;
        let settled = false;
        const collect = (target: Buffer[]) => (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) {
            end(child, invocation.verbatim);
            return;
          }
          target.push(chunk);
        };
        child.stdout.on("data", collect(stdout));
        child.stderr.on("data", collect(stderr));
        const timer =
          options.timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                timedOut = true;
                end(child, invocation.verbatim);
              }, options.timeoutMs);
        const abort = () => end(child, invocation.verbatim);
        options.signal?.addEventListener("abort", abort, { once: true });
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
          reject(error);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
          resolve({
            code,
            stdout: Buffer.concat(stdout),
            stderr: Buffer.concat(stderr).toString("utf8"),
            timedOut,
          });
        });
        child.stdin.on("error", () => undefined);
        if (options.input !== undefined) child.stdin.end(options.input);
        else child.stdin.end();
      }),
    spawn: (command, args, options = {}) => {
      const invocation = resolveInvocation(command, args, platform);
      const child = spawnChild(invocation.command, invocation.args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.verbatim,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.on("error", () => undefined);
      const exited = new Promise<number | null>((resolve) => {
        child.on("error", () => resolve(-1));
        child.on("close", (code) => resolve(code));
      });
      return {
        pid: child.pid,
        onStdout: (listener) => {
          child.stdout.on("data", listener);
        },
        onStderr: (listener) => {
          child.stderr.on("data", listener);
        },
        write: (data) => {
          if (!child.stdin.destroyed) child.stdin.write(data);
        },
        endInput: () => child.stdin.end(),
        kill: () => {
          if (child.exitCode === null && child.signalCode === null)
            end(child, invocation.verbatim || options.killTree === true);
        },
        exited,
      };
    },
  };
}
