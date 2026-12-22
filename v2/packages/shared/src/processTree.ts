import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";

/** How long a process gets to end by itself after it is asked to. Well within the 5 seconds the app allows at quit. */
const STOP_GRACE_MS = 2_000;
const LIST_TIMEOUT_MS = 1_000;
const POLL_MS = 50;

/** `started` tells a process apart from a later one that was given the same id. */
export type RunningProcess = { pid: number; parent: number; group: number; started: string };

/** The system calls, replaced in tests. */
export type ProcessHost = {
  platform: NodeJS.Platform;
  /** As process.kill: a negative id is a process group, and signal 0 only asks whether it exists. */
  signal(pid: number, signal: NodeJS.Signals | 0): void;
  /** Every process on the machine. Not used on Windows. */
  list(): Promise<RunningProcess[]>;
  /** Windows' own tree kill. Resolves false when it failed. */
  taskkill(pid: number): Promise<boolean>;
  /** The same, for when this process is about to exit and cannot wait. */
  taskkillNow(pid: number): void;
  graceMs: number;
};

type Stop = { done: Promise<void>; endNow(): void };

/** Trees being stopped, by the id of their first process. */
const stops = new Map<number, Stop>();
let watchesExit = false;

type Leader = Pick<ChildProcess, "pid" | "exitCode" | "signalCode">;

/**
 * Stops a process ZLI started together with everything under it. Off Windows, `leader` must have been started with
 * `detached`, so that its id is also the id of a process group ZLI made: nothing else can be in that group.
 *
 * A leader that has already ended is left alone, because its id may belong to another process by now.
 */
export function stopTree(
  leader: Leader,
  killLeader: () => boolean,
  options: { force?: boolean } = {},
  host: ProcessHost = systemHost,
): boolean {
  const { pid } = leader;
  if (pid === undefined) return killLeader();
  if (leader.exitCode !== null || leader.signalCode !== null) return false;
  const current = stops.get(pid);
  if (current) {
    if (options.force) current.endNow();
    return true;
  }
  if (host.platform === "win32") {
    track(pid, {
      done: host.taskkill(pid).then((ended) => {
        if (!ended) killLeader();
      }),
      endNow: () => host.taskkillNow(pid),
    });
    return true;
  }
  // As a group, 0 means ZLI's own and 1 every process the person has.
  if (pid <= 1) return false;
  const signalGroup = groupSignals(host, pid);
  if (options.force) return signalGroup("SIGKILL");
  if (!signalGroup(0)) return false;
  track(pid, { done: endGroup(host, pid, signalGroup), endNow: () => void signalGroup("SIGKILL") });
  return true;
}

/** Resolves once every tree asked to stop is gone. Awaited before ZLI exits, so each gets its grace period. */
export async function processTreesStopped(): Promise<void> {
  await Promise.all([...stops.values()].map((stop) => stop.done));
}

/**
 * On Windows, resolves once stopped trees are gone; elsewhere at once. Awaited after stopping one agent: Windows does
 * not delete a folder that a process still works in, and deleting the agent's worktree can come next.
 */
export async function windowsTreesStopped(platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === "win32") await processTreesStopped();
}

/** Signals the group and the commands an agent moved out of it: SIGTERM, then SIGKILL for what ignored that. */
async function endGroup(host: ProcessHost, group: number, signalGroup: GroupSignals): Promise<void> {
  // Listed before anything is asked to stop: once an agent ends, nothing leads to the commands it moved out.
  const outside = treeOf(await host.list().catch(() => []), group).filter((entry) => entry.group !== group);
  const deadline = Date.now() + host.graceMs;
  signalGroup("SIGTERM");
  // The list was read just now, so these ids are still the processes in it.
  for (const { pid } of outside) send(host, pid, "SIGTERM");
  while (signalGroup(0) || outside.some((entry) => send(host, entry.pid, 0))) {
    if (Date.now() >= deadline) {
      signalGroup("SIGKILL");
      const now = new Map((await host.list().catch(() => [])).map((entry) => [entry.pid, entry.started]));
      for (const { pid, started } of outside) if (now.get(pid) === started) send(host, pid, "SIGKILL");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function track(pid: number, stop: Stop): void {
  const entry = { ...stop, done: stop.done.finally(() => stops.delete(pid)) };
  stops.set(pid, entry);
  if (watchesExit) return;
  watchesExit = true;
  process.once("exit", () => {
    for (const pending of stops.values()) pending.endNow();
  });
}

/** The processes in `group` and everything below them, whatever group that is in. */
function treeOf(processes: readonly RunningProcess[], group: number): RunningProcess[] {
  const children = new Map<number, RunningProcess[]>();
  for (const entry of processes) children.set(entry.parent, [...(children.get(entry.parent) ?? []), entry]);
  const found = new Set(processes.filter((entry) => entry.group === group));
  // A set visits what is added while it is walked, and holds each process once.
  for (const entry of found) for (const child of children.get(entry.pid) ?? []) found.add(child);
  return [...found];
}

type GroupSignals = (signal: NodeJS.Signals | 0) => boolean;

/** Signals a group until it is first found gone, and never again: from then on its id can be another group's. */
function groupSignals(host: ProcessHost, group: number): GroupSignals {
  let gone = false;
  return (signal) => {
    gone ||= !send(host, -group, signal);
    return !gone;
  };
}

function send(host: ProcessHost, pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    host.signal(pid, signal);
    return true;
  } catch {
    return false;
  }
}

const taskkillArgs = (pid: number) => ["/pid", String(pid), "/T", "/F"];

const systemHost: ProcessHost = {
  platform: process.platform,
  signal: (pid, signal) => process.kill(pid, signal),
  list: () =>
    new Promise((resolve, reject) => {
      execFile(
        "ps",
        ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "lstart="],
        { timeout: LIST_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
        (error, stdout) => (error ? reject(error) : resolve(parseProcesses(stdout))),
      );
    }),
  taskkill: (pid) =>
    new Promise((resolve) => {
      const child = spawn("taskkill", taskkillArgs(pid), { windowsHide: true, stdio: "ignore" });
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    }),
  taskkillNow: (pid) => void spawnSync("taskkill", taskkillArgs(pid), { windowsHide: true, stdio: "ignore" }),
  graceMs: STOP_GRACE_MS,
};

export function parseProcesses(output: string): RunningProcess[] {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/u.exec(line);
    if (!match?.[4]) return [];
    return [{ pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), started: match[4] }];
  });
}
