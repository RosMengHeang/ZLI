import { execFile } from "node:child_process";

import {
  type BackgroundCommand,
  MAX_BACKGROUND_COMMANDS,
  type RuntimeProjection,
  type ThreadActivityProjection,
} from "@zli-v2/contracts";
import { killProcessTree } from "@zli-v2/shared";

/** `pgid` is the process group, which Windows does not have. `started` is in milliseconds, exact to a second. */
export type ProcessInfo = { pid: number; ppid: number; pgid?: number; started?: number; commandLine: string };
export type ProcessLister = () => Promise<ProcessInfo[]>;

/** How much of a command has to appear in a process's command line to count as that command. */
const MATCH_LENGTH = 80;
/** Shorter commands are too likely to match an unrelated process. */
const MIN_MATCH_LENGTH = 6;
const LIST_TIMEOUT_MS = 10_000;

/**
 * Every process on the machine with its parent and command line. Windows reads them through CIM, which is
 * the one source that has command lines; elsewhere ps does.
 */
export function listProcesses(platform: NodeJS.Platform = process.platform): Promise<ProcessInfo[]> {
  if (platform === "win32") {
    return run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,CreationDate | ConvertTo-Json -Compress",
    ]).then(parseCim);
  }
  // An app opened from the Dock has no locale, and ps then spells out every accented letter. Start times come without
  // a zone, so they are asked for in UTC: local ones repeat when the clocks go back.
  const env = { ...process.env, LC_ALL: platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8", TZ: "UTC" };
  const columns = ["pid=", "ppid=", "pgid=", "lstart=", "args="].flatMap((column) => ["-o", column]);
  return run("ps", ["-A", ...columns], env).then(parsePs);
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env, windowsHide: true, timeout: LIST_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

export function parseCim(output: string): ProcessInfo[] {
  const parsed: unknown = JSON.parse(output || "[]");
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const { ProcessId, ParentProcessId, CommandLine, CreationDate } = row as Record<string, unknown>;
    if (typeof ProcessId !== "number" || typeof ParentProcessId !== "number") return [];
    // Windows PowerShell writes a date as /Date(milliseconds)/.
    const started = typeof CreationDate === "string" ? Number(/\((\d+)/u.exec(CreationDate)?.[1]) : Number.NaN;
    return [
      {
        pid: ProcessId,
        ppid: ParentProcessId,
        ...(started ? { started } : {}),
        commandLine: typeof CommandLine === "string" ? CommandLine : "",
      },
    ];
  });
}

export function parsePs(output: string): ProcessInfo[] {
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/u.exec(line);
    if (!match) return [];
    const started = Date.parse(`${match[4]} UTC`);
    return [
      {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        ...(started ? { started } : {}),
        commandLine: match[5] ?? "",
      },
    ];
  });
}

/**
 * Shells quote and escape a command on its way into a command line, so both sides drop quotes and
 * backslashes and fold spaces before they are compared. ps shows a line break or tab as `\012` or `\011` on macOS
 * and as `?` on Linux, so those count as spaces.
 */
export function normalizeCommand(text: string): string {
  return text
    .replace(/\\[0-7]{3}/gu, " ")
    .replace(/["'`\\^]/gu, "")
    .replace(/[\s?]+/gu, " ")
    .trim();
}

/** The processes under `root`, each listed before its own children. */
function descendants(processes: readonly ProcessInfo[], root: number): ProcessInfo[] {
  const children = new Map<number, ProcessInfo[]>();
  for (const info of processes) {
    if (info.pid === info.ppid) continue;
    const siblings = children.get(info.ppid) ?? [];
    siblings.push(info);
    children.set(info.ppid, siblings);
  }
  const found: ProcessInfo[] = [];
  const queue = [...(children.get(root) ?? [])];
  const seen = new Set<number>([root]);
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || seen.has(next.pid)) continue;
    seen.add(next.pid);
    found.push(next);
    queue.push(...(children.get(next.pid) ?? []));
  }
  return found;
}

/**
 * The processes that end with the agent `pid`: those below it and, off Windows, those in the group ZLI gave it. A
 * command started with `&` stays in that group after its shell ends, and is listed as the agent's own child.
 */
export function agentTree(processes: readonly ProcessInfo[], pid: number): ProcessInfo[] {
  const group = new Set(processes.filter((info) => info.pgid === pid).map((info) => info.pid));
  const adopted = processes.map((info) =>
    group.has(info.pid) && info.pid !== pid && !group.has(info.ppid) ? { ...info, ppid: pid } : info,
  );
  return [...adopted.filter((info) => info.pid === pid), ...descendants(adopted, pid)];
}

type Match = { command: BackgroundCommand; pid: number };

/**
 * Pairs each background step of these chats with the live process that runs it. Only processes ZLI started,
 * through its agents, are looked at; the first one whose command line holds the step's command is the shell
 * that runs it, and stopping it stops what it started. A process answers for one step, the newest.
 */
export function matchBackgroundCommands(
  activities: readonly ThreadActivityProjection[],
  threadIds: readonly string[],
  processes: readonly ProcessInfo[],
  root: number,
): Match[] {
  const threads = new Set(threadIds);
  const steps = activities.filter(
    (activity) => activity.background && (activity.command || activity.title) && threads.has(activity.threadId),
  );
  if (steps.length === 0) return [];
  const candidates = descendants(processes, root).map((info) => ({
    pid: info.pid,
    line: normalizeCommand(info.commandLine),
  }));
  const taken = new Set<number>();
  const matches: Match[] = [];
  for (let index = steps.length - 1; index >= 0 && matches.length < MAX_BACKGROUND_COMMANDS; index -= 1) {
    const step = steps[index];
    const command = step?.command?.trim() || step?.title.trim();
    if (!step || !command) continue;
    const needle = normalizeCommand(command).slice(0, MATCH_LENGTH);
    if (needle.length < MIN_MATCH_LENGTH) continue;
    const owner = candidates.find((candidate) => !taken.has(candidate.pid) && candidate.line.includes(needle));
    if (!owner) continue;
    // Its children ran the same command, so they belong to this step too.
    for (const info of descendants(processes, owner.pid)) taken.add(info.pid);
    taken.add(owner.pid);
    matches.push({
      pid: owner.pid,
      command: { threadId: step.threadId, activityId: step.activityId, command, title: step.title },
    });
  }
  return matches;
}

/**
 * Found processes are looked up again this often, in case an id now belongs to another program. Only Windows is slow
 * enough to keep an answer. Elsewhere a process that ended but was not collected yet still takes a signal, so every
 * call looks.
 */
export const RELIST_MS = process.platform === "win32" ? 60_000 : 0;
/** A step without a process is looked for again after this long, then after twice as long each time. */
const FIRST_RETRY_MS = 1_000;
/** A listing this young has not read the processes yet, as PowerShell takes longer to start, so it is as good as new. */
const STARTING_MS = 100;
/** Chats whose steps did not change share a listing this old. */
const SHARE_MS = 2_000;

type Listing = { at: number; processes: Promise<ProcessInfo[]> };
type Found = {
  /** The background steps it answers for, as they were. */
  steps: string;
  /** When its processes were listed. */
  at: number;
  wait: number;
  until: number;
  /** The processes that run the commands, and those above them up to ZLI. */
  pids: number[];
  commands: BackgroundCommand[];
};

export type BackgroundCommandsHost = {
  processes: ProcessLister;
  alive: (pid: number) => boolean;
  root: number;
  /** How long an answer may be kept while its processes live. */
  relistMs: number;
};

/**
 * The background commands of chats that still run. The card asks every few seconds and a listing on Windows costs
 * over a second of CPU, so an answer is kept while its steps are the same and its processes live.
 */
export class BackgroundCommands {
  private readonly host: BackgroundCommandsHost;
  private readonly found = new Map<string, Found>();
  private listing: Listing | undefined;

  constructor(host: Partial<BackgroundCommandsHost> = {}) {
    this.host = {
      processes: () => listProcesses(),
      alive: isAlive,
      root: process.pid,
      relistMs: RELIST_MS,
      ...host,
    };
  }

  /** Newest first. Rejects when the processes cannot be read. */
  async find(
    projection: Pick<RuntimeProjection, "activities">,
    threadIds: readonly string[],
  ): Promise<BackgroundCommand[]> {
    const threads = new Set(threadIds);
    const background = (projection.activities ?? []).filter(
      (activity) => activity.background && threads.has(activity.threadId),
    );
    // Listing processes is slow on Windows, so it waits until a chat has a background step.
    if (background.length === 0) return [];
    const chat = threadIds.join(" ");
    const steps = JSON.stringify(
      background.map(({ activityId, status, title, command }) => [activityId, status, title, command]),
    );
    const last = this.found.get(chat);
    const same = last?.steps === steps && last.pids.every(this.host.alive) ? last : undefined;
    if (same && performance.now() < same.until) return same.commands;

    const { relistMs, root } = this.host;
    const { at, processes } = this.list(Math.min(relistMs, same ? SHARE_MS : STARTING_MS));
    const listed = await processes;
    const matches = matchBackgroundCommands(background, threadIds, listed, root);
    const wait = Math.min(relistMs, same ? same.wait * 2 : FIRST_RETRY_MS);
    const newer = this.found.get(chat);
    // A slow listing can end after one that began later.
    if (!newer || newer.at <= at) {
      this.found.set(chat, {
        steps,
        at,
        wait,
        until: at + (matches.length < background.length ? wait : relistMs),
        pids: matches.flatMap((match) => lineage(listed, match.pid, root)),
        commands: matches.map((match) => match.command),
      });
    }
    for (const [key, entry] of this.found) if (entry.until + relistMs < at) this.found.delete(key);
    return matches.map((match) => match.command);
  }

  /** The latest listing when it began at most `age` ago, whether or not it is done, or else a new one. */
  private list(age: number): Listing {
    const now = performance.now();
    if (this.listing && now - this.listing.at <= age) return this.listing;
    const listing = { at: now, processes: this.host.processes() };
    this.listing = listing;
    listing.processes.catch(() => {
      if (this.listing === listing) this.listing = undefined;
    });
    return listing;
  }
}

/** `pid` and the processes above it, short of `root`. */
function lineage(processes: readonly ProcessInfo[], pid: number, root: number): number[] {
  const parents = new Map(processes.map((info) => [info.pid, info.ppid]));
  const line: number[] = [];
  for (let next: number | undefined = pid; next !== undefined && next !== root; next = parents.get(next)) {
    if (line.includes(next)) break;
    line.push(next);
  }
  return line;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // It runs, but as another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Ends one background command with every process under it. False when it already ended or was never
 * found under ZLI, so nothing outside ZLI's own processes is touched.
 */
export async function stopBackgroundCommand(
  projection: Pick<RuntimeProjection, "activities">,
  threadId: string,
  activityId: string,
  list: ProcessLister = () => listProcesses(),
  root: number = process.pid,
  kill: (processes: readonly ProcessInfo[], pid: number) => void = killTree,
): Promise<boolean> {
  const activities = (projection.activities ?? []).filter((activity) => activity.threadId === threadId);
  const processes = await list();
  const match = matchBackgroundCommands(activities, [threadId], processes, root).find(
    (candidate) => candidate.command.activityId === activityId,
  );
  if (!match) return false;
  kill(processes, match.pid);
  return true;
}

/** Ends `pid` with every process under it. */
export function killTree(processes: readonly ProcessInfo[], pid: number): void {
  if (process.platform === "win32") {
    killProcessTree({ pid, kill: () => safeKill(pid) });
    return;
  }
  // Children first, so none is left behind when its parent goes.
  for (const info of descendants(processes, pid).reverse()) safeKill(info.pid);
  safeKill(pid);
}

function safeKill(pid: number): boolean {
  try {
    return process.kill(pid, "SIGTERM");
  } catch {
    return false;
  }
}
