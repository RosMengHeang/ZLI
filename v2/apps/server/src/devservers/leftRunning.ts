import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";

import type { RuntimeProjection } from "@zli-v2/contracts";

import { agentTree, listProcesses, matchBackgroundCommands, type ProcessLister } from "./backgroundCommands.js";

/** An agent's process, and when it ran its first command, if it ran any. */
export type AgentProcess = { pid: number; firstCommandAt?: number | undefined };
export type LeftRunningHost = {
  processes: ProcessLister;
  /** The processes that listen on a TCP port. */
  listeners: () => Promise<ReadonlySet<number>>;
};

const LOOKUP_TIMEOUT_MS = 10_000;
/** Chats checked together, as in one low-memory sweep, share a lookup this long after it finished. */
const SHARE_MS = 2_000;
/** Start times are exact to a second, and Linux can be one off. */
const START_SLACK_MS = 2_000;

/**
 * Tells whether ending an agent would end something it left running: a background command, or anything that listens on
 * a port. Only the agent's own processes count, since others survive it, and only those started after its first
 * command: the agent itself and its MCP servers can listen too, and are older.
 */
export class LeftRunning {
  private readonly processes: ProcessLister;
  private readonly listeners: LeftRunningHost["listeners"];

  constructor(host: LeftRunningHost = { processes: () => listProcesses(), listeners: () => listListeners() }) {
    this.processes = shared(host.processes);
    this.listeners = shared(host.listeners);
  }

  /** Rejects when the processes or ports cannot be read. */
  async check(
    projection: Pick<RuntimeProjection, "activities">,
    threadId: string,
    { pid, firstCommandAt }: AgentProcess,
  ): Promise<boolean> {
    if (firstCommandAt === undefined) return false;
    const tree = agentTree(await this.processes(), pid);
    if (matchBackgroundCommands(projection.activities ?? [], [threadId], tree, pid).length > 0) return true;
    const since = firstCommandAt - START_SLACK_MS;
    const recent = tree.filter((info) => info.pid !== pid && (info.started ?? since) >= since);
    if (recent.length === 0) return false;
    const listeners = await this.listeners();
    return recent.some((info) => listeners.has(info.pid));
  }
}

function shared<T>(read: () => Promise<T>): () => Promise<T> {
  let current: Promise<T> | undefined;
  return () => {
    if (!current) {
      current = read();
      const forget = () => void setTimeout(() => (current = undefined), SHARE_MS).unref();
      current.then(forget, () => (current = undefined));
    }
    return current;
  };
}

export async function listListeners(platform: NodeJS.Platform = process.platform): Promise<ReadonlySet<number>> {
  return new Set((await listListening(platform)).map((entry) => entry.pid));
}

/** A process and a TCP port it listens on. */
export type Listening = { pid: number; port: number };

/** Every listening TCP port with its process. Another user's process is left out where the system hides it. */
export async function listListening(platform: NodeJS.Platform = process.platform): Promise<Listening[]> {
  if (platform === "win32") return parseNetstat(await run("netstat", ["-ano"]));
  if (platform === "darwin") return parseLsof(await run("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]));
  return readProcListeners();
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { windowsHide: true, timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
    execFile(file, args, options, (error, stdout) => {
      // lsof reports a failure for one process it may not read, after listing the rest.
      if (error && (error.killed || !stdout)) reject(error);
      else resolve(stdout);
    });
  });
}

/** `-Fpn` output: a `p<pid>` line for each process, then an `n<host>:<port>` line for each of its sockets. */
export function parseLsof(output: string): Listening[] {
  const found: Listening[] = [];
  let pid: number | undefined;
  for (const line of output.split("\n")) {
    const process = /^p(\d+)$/u.exec(line)?.[1];
    if (process) pid = Number(process);
    const port = /^n.*:(\d+)$/u.exec(line)?.[1];
    if (port && pid !== undefined) found.push({ pid, port: Number(port) });
  }
  return found;
}

/** `TCP [::1]:5173 [::]:0 LISTENING 42`. The state is in the system's language, so a listener is told by its peer port 0. */
export function parseNetstat(output: string): Listening[] {
  return output.split(/\r?\n/u).flatMap((line) => {
    const match = /^\s*TCP\s+\S+:(\d+)\s+\S+:0\s.*?(\d+)\s*$/u.exec(line);
    return match ? [{ pid: Number(match[2]), port: Number(match[1]) }] : [];
  });
}

/** Linux lists sockets by inode, and each process's open files name theirs. No tool is needed, as `ss` can be missing. */
export async function readProcListeners(proc = "/proc"): Promise<Listening[]> {
  const [tcp, tcp6] = await Promise.all([
    readFile(`${proc}/net/tcp`, "utf8"),
    // Missing when IPv6 is off.
    readFile(`${proc}/net/tcp6`, "utf8").catch(() => ""),
  ]);
  const sockets = new Map(
    `${tcp}\n${tcp6}`.split("\n").flatMap((line): [string, number][] => {
      const fields = line.trim().split(/\s+/u);
      // The local address is hex, as in 0100007F:1435.
      return fields[3] === "0A" ? [[`socket:[${fields[9]}]`, Number.parseInt(fields[1]?.split(":")[1] ?? "", 16)]] : [];
    }),
  );
  const found: Listening[] = [];
  // One process at a time: a busy machine has more open files than may be read at once.
  for (const pid of await readdir(proc)) {
    if (!/^\d+$/u.test(pid)) continue;
    // Another user's process cannot be read, and any can end meanwhile.
    const files = await readdir(`${proc}/${pid}/fd`).catch(() => []);
    const targets = await Promise.all(files.map((file) => readlink(`${proc}/${pid}/fd/${file}`).catch(() => "")));
    for (const target of new Set(targets)) {
      const port = sockets.get(target);
      if (port !== undefined) found.push({ pid: Number(pid), port });
    }
  }
  return found;
}
