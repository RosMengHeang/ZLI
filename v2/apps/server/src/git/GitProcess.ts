import { spawn } from "node:child_process";

import { withoutPrivateEnv } from "@zli-v2/contracts";

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

export type GitResult = {
  code: number;
  stdout: string;
  stderr: string;
};

export type GitRunOptions = {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Added to the inherited environment, for example GIT_INDEX_FILE. */
  env?: Readonly<Record<string, string>>;
  /** Written to git's stdin, for lists too long for a command line. */
  input?: string;
};

export type GitExecutor = (args: readonly string[], options: GitRunOptions) => Promise<GitResult>;

export class GitProcessError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly args: readonly string[],
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitProcessError";
  }
}

export class GitProcess {
  private readonly execute: GitExecutor;
  private readonly maxOutputBytes: number;

  constructor(options: { execute?: GitExecutor; maxOutputBytes?: number } = {}) {
    this.execute = options.execute ?? executeGit;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  async run(args: readonly string[], options: GitRunOptions): Promise<GitResult> {
    if (!options.cwd || args.length === 0) {
      throw new Error("GitProcess requires a cwd and at least one argument.");
    }
    if (options.signal?.aborted) {
      throw abortError();
    }
    const maxOutputBytes = options.maxOutputBytes ?? this.maxOutputBytes;
    const result = await this.execute(args, { ...options, maxOutputBytes });
    const bounded = {
      ...result,
      stdout: limitOutput(result.stdout, maxOutputBytes),
      stderr: limitOutput(result.stderr, maxOutputBytes),
    };
    if (bounded.code !== 0) {
      const diagnostic = bounded.stderr.trim();
      throw new GitProcessError(
        `git ${args.join(" ")} exited with code ${bounded.code}.${diagnostic ? ` ${limitOutput(diagnostic, 2_000)}` : ""}`,
        bounded.code,
        args,
        bounded.stdout,
        bounded.stderr,
      );
    }
    return bounded;
  }
}

/**
 * Set for every git ZLI starts. ZLI reads some of git's messages, and git translates them to the system language, so
 * they are asked for in English; LC_ALL would do that too, but it also changes the text encoding hooks see. Without
 * GIT_OPTIONAL_LOCKS=0, `git status` holds index.lock to save what it learned, and an agent's `git add` in that
 * moment fails. `git diff` ignores that variable; see QUIET_DIFF.
 */
export const GIT_BASE_ENV = { LANGUAGE: "en", GIT_OPTIONAL_LOCKS: "0" } as const;

/** Goes before `diff` when it reads the working tree, which otherwise takes index.lock once a file's time changed. */
export const QUIET_DIFF = ["-c", "diff.autoRefreshIndex=false"] as const;

/** Git subcommands that run user hooks, network transfers, or large checkouts and must not be killed at 60s. */
const UNBOUNDED_GIT_SUBCOMMANDS = new Set([
  "commit",
  "worktree",
  "clone",
  "push",
  "pull",
  "fetch",
  "rebase",
  "merge",
  "cherry-pick",
  "checkout",
  "switch",
  "submodule",
]);

function gitSubcommand(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

async function executeGit(args: readonly string[], options: GitRunOptions): Promise<GitResult> {
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const subcommand = gitSubcommand(args);
  const defaultTimeout = subcommand && UNBOUNDED_GIT_SUBCOMMANDS.has(subcommand) ? 0 : DEFAULT_GIT_TIMEOUT_MS;
  const timeoutMs = options.timeoutMs ?? defaultTimeout;
  return new Promise<GitResult>((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd: options.cwd,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...withoutPrivateEnv(process.env),
        ...GIT_BASE_ENV,
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes",
        ...(options.env ?? {}),
      },
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    const readStdout = () => Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
    const readStderr = () => Buffer.concat(stderrChunks, stderrBytes).toString("utf8");
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => {
      child.kill();
      finish(() => reject(abortError()));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        child.kill();
        finish(() => reject(new GitProcessError("git command timed out.", -1, args, readStdout(), readStderr())));
      }, timeoutMs);
    }
    // A git that exits before reading everything closes the pipe; its exit code tells what happened.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxBytes) return;
      const remaining = maxBytes - stdoutBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxBytes) return;
      const remaining = maxBytes - stderrBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", (code) =>
      finish(() => resolve({ code: code ?? -1, stdout: readStdout(), stderr: readStderr() })),
    );
  });
}

function limitOutput(value: string, maxBytes: number): string {
  return Buffer.byteLength(value, "utf8") <= maxBytes
    ? value
    : Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
}

function abortError(): Error {
  return new DOMException("Git command was cancelled.", "AbortError");
}
