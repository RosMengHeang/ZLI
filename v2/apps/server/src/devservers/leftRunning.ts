import { execFile } from "node:child_process";

import type { RuntimeProjection } from "@zli-v2/contracts";

import { announcedServers } from "./agentServers.js";
import { agentTree, listProcesses, matchBackgroundCommands, type ProcessLister } from "./backgroundCommands.js";

/** The processes listening on each local TCP port. */
export type PortListeners = ReadonlyMap<number, ReadonlySet<number>>;
export type LeftRunningHost = { processes: ProcessLister; listeners: () => Promise<PortListeners> };

const LOOKUP_TIMEOUT_MS = 10_000;
/** Chats checked together, as in one low-memory sweep, share a lookup this long after it finished. */
const SHARE_MS = 2_000;

/**
 * Tells whether ending an agent would end something it left running: a background command, or a server whose address
 * one of its commands printed. Only the agent's own processes count. A server outside them survives the agent, and
 * another chat's, or the person's own, says nothing about this one.
 */
export class LeftRunning {
  private readonly processes: ProcessLister;
  private readonly listeners: () => Promise<PortListeners>;

  constructor(host: LeftRunningHost = { processes: () => listProcesses(), listeners: () => listListeners() }) {
    this.processes = shared(host.processes);
    this.listeners = shared(host.listeners);
  }

  /** Rejects when the processes or ports cannot be read. */
  async check(projection: Pick<RuntimeProjection, "activities">, threadId: string, agentPid: number): Promise<boolean> {
    const steps = (projection.activities ?? []).filter((step) => step.threadId === threadId);
    const ports = announcedServers(steps, [threadId]).map((server) => server.port);
    if (ports.length === 0 && !steps.some((step) => step.background)) return false;
    const tree = agentTree(await this.processes(), agentPid);
    if (matchBackgroundCommands(steps, [threadId], tree, agentPid).length > 0) return true;
    if (ports.length === 0) return false;
    const listeners = await this.listeners();
    return ports.some((port) => tree.some((info) => listeners.get(port)?.has(info.pid)));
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

export async function listListeners(platform: NodeJS.Platform = process.platform): Promise<PortListeners> {
  if (platform === "win32") return parseNetstat(await run("netstat", ["-ano"]));
  if (platform === "darwin") return parseLsof(await run("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]));
  return parseSs(await run("ss", ["-Hltnp"]));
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

function collect(pairs: Iterable<readonly [port: number, pid: number]>): PortListeners {
  const listeners = new Map<number, Set<number>>();
  for (const [port, pid] of pairs) listeners.set(port, (listeners.get(port) ?? new Set()).add(pid));
  return listeners;
}

/** `-F` output: a `p<pid>` line, then an `n<address>:<port>` line for each socket of that process. */
export function parseLsof(output: string): PortListeners {
  let pid = 0;
  return collect(
    output.split("\n").flatMap((line) => {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      const port = /^n.*:(\d+)$/u.exec(line)?.[1];
      return port ? [[Number(port), pid] as const] : [];
    }),
  );
}

/** `LISTEN 0 511 *:5173 *:* users:(("node",pid=42,fd=20))` */
export function parseSs(output: string): PortListeners {
  return collect(
    output.split("\n").flatMap((line) => {
      const port = /:(\d+)\s/u.exec(line)?.[1];
      return port ? [...line.matchAll(/\bpid=(\d+)/gu)].map((match) => [Number(port), Number(match[1])] as const) : [];
    }),
  );
}

/** `TCP [::1]:5173 [::]:0 LISTENING 42`. The state is in the system's language, so a listener is told by its peer port 0. */
export function parseNetstat(output: string): PortListeners {
  return collect(
    output.split(/\r?\n/u).flatMap((line) => {
      const match = /^\s*TCP\s+\S+:(\d+)\s+\S+:0\s.*?(\d+)\s*$/u.exec(line);
      return match ? [[Number(match[1]), Number(match[2])] as const] : [];
    }),
  );
}
