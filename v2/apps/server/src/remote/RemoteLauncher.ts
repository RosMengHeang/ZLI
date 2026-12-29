import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

import { EnvironmentId } from "@zli-v2/contracts";

import { DaemonSupervisor, daemonEndpointPath } from "../daemon/DaemonSupervisor.js";
import { SECRETS_KEYCHAIN_SLOW_ENV } from "../secrets/SecretBox.js";
import { entryCommand } from "./hostBundle.js";

/** Bumped when the launcher's output or the bridge framing changes; the desktop refuses other versions. */
export const REMOTE_LAUNCHER_PROTOCOL = 1;

export type RemotePaths = {
  home: string;
  statePath: string;
  descriptorPath: string;
  environmentIdPath: string;
  databasePath: string;
  logPath: string;
  lockPath: string;
};

/** Where the host keeps its runtime: $ZLI_REMOTE_HOME, else $XDG_DATA_HOME/zli-remote, else ~/.local/share. */
export function remotePaths(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): RemotePaths {
  const base =
    env.ZLI_REMOTE_HOME?.trim() || join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "zli-remote");
  const root = resolve(base);
  return {
    home: root,
    statePath: join(root, "runtime.json"),
    descriptorPath: join(root, "runtime.descriptor.json"),
    environmentIdPath: join(root, "environment-id"),
    databasePath: join(root, "runtime.sqlite"),
    logPath: join(root, "runtime.log"),
    lockPath: join(root, "start.lock"),
  };
}

/** What the launcher remembers about the runtime it started. The token never leaves the host. */
export type RuntimeState = {
  pid: number;
  url: string;
  token: string;
  environmentId: string;
  startedAt: string;
};

/** The one line `status`, `start`, and `stop` print. It carries no token. */
export type StatusReport = {
  zliRemote: typeof REMOTE_LAUNCHER_PROTOCOL;
  state: "running" | "stopped";
  environmentId?: string;
  startedAt?: string;
};

export type LauncherDeps = {
  spawnRuntime(input: {
    serverEntry: string;
    serverArgs: readonly string[];
    env: NodeJS.ProcessEnv;
    logPath: string;
  }): Promise<{ pid: number }>;
  isAlive(pid: number): boolean;
  ownsRuntime(pid: number, token: string): Promise<boolean>;
  /** Whether something accepts TCP connections at the runtime's loopback address. */
  probe(url: string): Promise<boolean>;
  kill(pid: number, signal: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
};

export class LauncherError extends Error {}

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 15_000;
const STALE_LOCK_MS = 60_000;

export class RemoteLauncher {
  constructor(
    private readonly paths: RemotePaths,
    private readonly options: {
      serverEntry: string;
      /** Arguments after the server script, such as the runtime role when it is zli-host.js itself. */
      serverArgs?: readonly string[];
      env?: NodeJS.ProcessEnv;
      deps?: Partial<LauncherDeps>;
      startTimeoutMs?: number;
    },
  ) {}

  private get deps(): LauncherDeps {
    return { ...defaultDeps, ...this.options.deps };
  }

  /** The runtime this launcher started, when it is still running. */
  async running(): Promise<RuntimeState | undefined> {
    const state = await readState(this.paths.statePath);
    if (!state) return undefined;
    if (!(await this.deps.ownsRuntime(state.pid, state.token)) || !(await this.deps.probe(state.url))) return undefined;
    return state;
  }

  async status(): Promise<StatusReport> {
    const state = await this.running();
    return report(state);
  }

  /** Starts the runtime detached from this SSH session, so it keeps running after the session ends. */
  async start(): Promise<StatusReport> {
    const current = await this.running();
    if (current) return report(current);
    await ensurePrivateDir(this.paths.home);
    const release = await this.lock();
    try {
      const again = await this.running();
      if (again) return report(again);
      const environmentId = await this.environmentId();
      const token = randomBytes(32).toString("hex");
      await rm(this.paths.descriptorPath, { force: true });
      const env: NodeJS.ProcessEnv = {
        ...(this.options.env ?? process.env),
        ZLI_DATABASE_PATH: this.paths.databasePath,
        ZLI_RUNTIME_TOKEN: token,
        ZLI_ENVIRONMENT_ID: environmentId,
        ZLI_ENVIRONMENT_LABEL: `ZLI on ${hostname()}`,
        ZLI_RUNTIME_DESCRIPTOR_PATH: this.paths.descriptorPath,
        ZLI_REMOTE_MACHINE: "1",
        // Leave the person's own agent settings on the host alone, and never save secrets unsealed there.
        ZLI_BROWSER_USER_SETTINGS: "0",
        [SECRETS_KEYCHAIN_SLOW_ENV]: "1",
      };
      delete env.ZLI_RUNTIME_STOP_ON_STDIN_END;
      const { pid } = await this.deps.spawnRuntime({
        serverEntry: this.options.serverEntry,
        serverArgs: this.options.serverArgs ?? [],
        env,
        logPath: this.paths.logPath,
      });
      const url = await this.waitForDescriptor(pid, token);
      const state: RuntimeState = { pid, url, token, environmentId, startedAt: new Date().toISOString() };
      await writePrivate(this.paths.statePath, JSON.stringify(state));
      await rm(this.paths.descriptorPath, { force: true });
      return report(state);
    } finally {
      await release();
    }
  }

  /** Asks the runtime to stop its agents and exit, then ends its terminals, which run in a process that outlives it. */
  async stop(): Promise<StatusReport> {
    const state = await readState(this.paths.statePath);
    if (state && (await this.deps.ownsRuntime(state.pid, state.token))) {
      this.deps.kill(state.pid, "SIGTERM");
      const deadline = Date.now() + STOP_TIMEOUT_MS;
      while (Date.now() < deadline && (await this.deps.ownsRuntime(state.pid, state.token))) await this.deps.sleep(200);
      if (await this.deps.ownsRuntime(state.pid, state.token)) this.deps.kill(state.pid, "SIGKILL");
    }
    await new DaemonSupervisor({ endpointPath: daemonEndpointPath(this.paths.databasePath) }).shutdown();
    await rm(this.paths.statePath, { force: true });
    return report(undefined);
  }

  private async environmentId(): Promise<string> {
    try {
      const saved = (await readFile(this.paths.environmentIdPath, "utf8")).trim();
      if (EnvironmentId.safeParse(saved).success) return saved;
    } catch {
      // First start on this host.
    }
    const created = randomUUID();
    await writePrivate(this.paths.environmentIdPath, created);
    return created;
  }

  private async waitForDescriptor(pid: number, token: string): Promise<string> {
    const deadline = Date.now() + (this.options.startTimeoutMs ?? START_TIMEOUT_MS);
    while (Date.now() < deadline) {
      try {
        const parsed = JSON.parse(await readFile(this.paths.descriptorPath, "utf8")) as {
          url?: unknown;
          token?: unknown;
        };
        if (typeof parsed.url === "string" && parsed.token === token) return parsed.url;
      } catch {
        // Not written yet.
      }
      if (!this.deps.isAlive(pid)) {
        throw new LauncherError("The runtime exited while starting. Check runtime.log on the host.");
      }
      await this.deps.sleep(100);
    }
    if (await this.deps.ownsRuntime(pid, token)) this.deps.kill(pid, "SIGTERM");
    throw new LauncherError("The runtime did not start in time. Check runtime.log on the host.");
  }

  /** One start at a time, so two desktops connecting at once never start two runtimes. */
  private async lock(): Promise<() => Promise<void>> {
    const deadline = Date.now() + (this.options.startTimeoutMs ?? START_TIMEOUT_MS);
    for (;;) {
      try {
        const handle = await open(this.paths.lockPath, "wx", 0o600);
        await handle.close();
        return () => rm(this.paths.lockPath, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const age = await stat(this.paths.lockPath).then(
          (info) => Date.now() - info.mtimeMs,
          () => 0,
        );
        if (age > STALE_LOCK_MS) await rm(this.paths.lockPath, { force: true });
        else if (Date.now() > deadline) throw new LauncherError("Another start is still running on this host.");
        else await this.deps.sleep(200);
      }
    }
  }
}

function report(state: RuntimeState | undefined): StatusReport {
  return state
    ? {
        zliRemote: REMOTE_LAUNCHER_PROTOCOL,
        state: "running",
        environmentId: state.environmentId,
        startedAt: state.startedAt,
      }
    : { zliRemote: REMOTE_LAUNCHER_PROTOCOL, state: "stopped" };
}

export async function readState(path: string): Promise<RuntimeState | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<RuntimeState>;
    if (
      typeof value.pid === "number" &&
      Number.isSafeInteger(value.pid) &&
      value.pid > 1 &&
      typeof value.url === "string" &&
      typeof value.token === "string" &&
      typeof value.environmentId === "string" &&
      typeof value.startedAt === "string" &&
      isLoopbackUrl(value.url)
    ) {
      return value as RuntimeState;
    }
  } catch {
    // Missing or unreadable means not started.
  }
  return undefined;
}

/** The runtime is only ever reached on loopback; a state file naming another address is ignored. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "ws:" && parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700).catch(() => undefined);
}

async function writePrivate(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, contents, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

export type OwnsRuntimeDeps = {
  platform: NodeJS.Platform;
  readFile(path: string): Promise<string>;
  /** What macOS's ps prints for one process: its command line, then its environment. Empty when it is gone. */
  ps(pid: number): Promise<string>;
};

const ownsRuntimeDeps: OwnsRuntimeDeps = {
  platform: process.platform,
  readFile: (path) => readFile(path, "utf8"),
  ps: (pid) =>
    new Promise((resolvePromise, reject) => {
      // By its full path, so nothing earlier on PATH can answer for it.
      const args = ["-E", "-ww", "-o", "command=", "-p", String(pid)];
      execFile("/bin/ps", args, { maxBuffer: 4 * 1024 * 1024, timeout: 5_000 }, (error, stdout, stderr) => {
        // ps exits 1 and says nothing when no process has that id.
        if (error && !(error.code === 1 && !stdout && !stderr)) reject(error);
        else resolvePromise(stdout);
      });
    }),
};

/**
 * Whether `pid` is the runtime started with `token`. Only the launch environment proves it: the token is random and
 * known to that process alone, while a process id is reused. Linux and macOS both keep showing the environment a
 * process started with, even after the runtime clears its launch token, and only to the same user.
 */
export async function ownsRuntime(pid: number, token: string, deps = ownsRuntimeDeps): Promise<boolean> {
  const entry = `ZLI_RUNTIME_TOKEN=${token}`;
  try {
    // ps separates entries with spaces; the token has none, so its entry still stands alone.
    if (deps.platform === "darwin") return (await deps.ps(pid)).split(/\s+/u).includes(entry);
    return (await deps.readFile(`/proc/${pid}/environ`)).split("\0").includes(entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ESRCH")
      return false;
    throw new LauncherError("Could not verify the runtime process on this host.");
  }
}

const defaultDeps: LauncherDeps = {
  ownsRuntime,
  async spawnRuntime({ serverEntry, serverArgs, env, logPath }) {
    const log = await open(logPath, "a", 0o600);
    try {
      // detached puts the runtime in its own session, so the SSH session's hangup does not reach it.
      const child = spawn(process.execPath, [serverEntry, ...serverArgs], {
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
        env,
      });
      child.unref();
      if (!child.pid) throw new LauncherError("The runtime did not receive a process id.");
      return { pid: child.pid };
    } finally {
      await log.close();
    }
  },
  isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  probe(url) {
    return new Promise((resolvePromise) => {
      const parsed = new URL(url);
      const socket = createConnection({ host: "127.0.0.1", port: Number(parsed.port) });
      const done = (result: boolean) => {
        socket.destroy();
        resolvePromise(result);
      };
      socket.setTimeout(2_000, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
  },
  kill(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  },
  sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
};

/** How this launcher starts the runtime: server-entry.js next to it, or zli-host.js in its runtime role. */
export function defaultServerCommand(): { path: string; args: string[] } {
  return entryCommand("runtime", "server-entry.js");
}
