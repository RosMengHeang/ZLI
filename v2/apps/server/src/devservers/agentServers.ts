import {
  type AgentServer,
  MAX_AGENT_SERVERS,
  type RuntimeProjection,
  type ThreadActivityProjection,
} from "@zli-v2/contracts";

import {
  isAlive,
  killTree,
  listProcesses,
  type ProcessInfo,
  type ProcessLister,
  RELIST_MS,
} from "./backgroundCommands.js";
import { probePort } from "./DevServerReactor.js";
import { detectDevServerUrls } from "./devServerDetector.js";
import { type Listening, listListening } from "./leftRunning.js";

export type PortProbe = (url: string) => Promise<boolean>;

/** How many printed ports are looked at in all, newest first: past it, older ones are not probed. */
const MAX_CANDIDATES = 64;

/**
 * The local servers the commands of these chats named and that still answer, whoever started them.
 * A chat agent's commands run inside the agent, not in a ZLI terminal, so the only signs are the address a
 * command printed (read with the same banner rules as terminals, so a `curl localhost:3000` is not a server)
 * and a port that accepts a connection now. The newest step that names a port speaks for it.
 */
export async function findAgentServers(
  projection: Pick<RuntimeProjection, "activities">,
  threadIds: readonly string[],
  probe: PortProbe = (url) => probePort(url, 500),
): Promise<AgentServer[]> {
  const threads = new Set(threadIds);
  const byPort = new Map<number, AgentServer>();
  const activities = (projection.activities ?? []).filter(
    (activity) => threads.has(activity.threadId) && activity.kind === "command" && activity.detail,
  );
  // Newest first, so the latest step that printed a port names it.
  for (let index = activities.length - 1; index >= 0 && byPort.size < MAX_CANDIDATES; index -= 1) {
    const activity = activities[index];
    if (!activity?.detail) continue;
    for (const line of activity.detail.split(/\r\n|\n|\r/u)) {
      for (const url of detectDevServerUrls(line)) {
        const port = Number(new URL(url).port);
        if (byPort.has(port) || byPort.size >= MAX_CANDIDATES) continue;
        byPort.set(port, {
          threadId: activity.threadId,
          activityId: activity.activityId,
          url,
          port,
          ...(activity.command ? { command: activity.command } : {}),
          title: activity.title,
        });
      }
    }
  }
  // Probed a batch at a time, newest first, until enough answer: a closed newer port never hides an older live one.
  const candidates = [...byPort.values()];
  const live: AgentServer[] = [];
  for (let start = 0; start < candidates.length && live.length < MAX_AGENT_SERVERS; start += MAX_AGENT_SERVERS) {
    const batch = candidates.slice(start, start + MAX_AGENT_SERVERS);
    const open = await Promise.all(batch.map((server) => probe(server.url).catch(() => false)));
    live.push(...batch.filter((_, index) => open[index]));
  }
  return live.slice(0, MAX_AGENT_SERVERS);
}

/** Start times are exact to a second, and Linux can be one off. */
const START_SLACK_MS = 2_000;
/** A command that returns at once, such as one ending in `&`, can start its server a little later. */
const LATE_START_MS = 10_000;
/** How long a stopped server gets to let go of its port. */
const STOP_WAIT_MS = 5_000;

export type AgentServerHost = {
  probe: PortProbe;
  listening: () => Promise<Listening[]>;
  processes: ProcessLister;
  kill: (processes: readonly ProcessInfo[], pid: number) => void;
  alive: (pid: number) => boolean;
  /** ZLI's own process, which is never a chat's server. */
  root: number;
  stopWaitMs: number;
  /** How long the ports may be kept while the chat's servers live. */
  relistMs: number;
};

/**
 * The servers these chats really started. A command can print the address of any program on the machine, such as
 * a vendor's service, so a server counts only when the process on its port, or one above it, started while one of
 * the chat's commands ran. That also makes it safe to stop.
 */
export class AgentServers {
  private readonly host: AgentServerHost;
  /** Whether a process on a port is the chat's, kept while it listens there: listing processes is slow on Windows. */
  private readonly verdicts = new Map<string, boolean>();
  private ports: { at: number; listening: Listening[] } | undefined;

  constructor(host: Partial<AgentServerHost> = {}) {
    this.host = {
      probe: (url) => probePort(url, 500),
      listening: () => listListening(),
      processes: () => listProcesses(),
      kill: killTree,
      alive: isAlive,
      root: process.pid,
      stopWaitMs: STOP_WAIT_MS,
      relistMs: RELIST_MS,
      ...host,
    };
  }

  /** Rejects when the ports or processes cannot be read. */
  async find(projection: Pick<RuntimeProjection, "activities">, threadIds: readonly string[]): Promise<AgentServer[]> {
    const live = await findAgentServers(projection, threadIds, this.host.probe);
    if (live.length === 0) return [];
    const chat = threadIds.join(" ");
    const listening = await this.listening(live, chat);
    const open = new Set(listening.map(({ pid, port }) => `${port}:${pid}`));
    for (const key of this.verdicts.keys()) if (!open.has(key.split(" ")[0] ?? "")) this.verdicts.delete(key);

    let processes: ProcessInfo[] | undefined;
    const found: AgentServer[] = [];
    for (const server of live) {
      for (const { pid } of listening.filter((entry) => entry.port === server.port)) {
        const key = `${server.port}:${pid} ${chat}`;
        let own = this.verdicts.get(key);
        if (own === undefined) {
          processes ??= await this.host.processes();
          own = startedByChat(projection.activities ?? [], threadIds, processes, pid, this.host.root);
          this.verdicts.set(key, own);
        }
        if (!own) continue;
        found.push({ ...server, stoppable: true });
        break;
      }
    }
    return found;
  }

  /** The listening ports, read again unless each of these servers is known to be the chat's and its process lives. */
  private async listening(live: readonly AgentServer[], chat: string): Promise<Listening[]> {
    const at = performance.now();
    const last = this.ports;
    if (
      last &&
      at - last.at < this.host.relistMs &&
      live.every((server) =>
        last.listening.some(
          ({ pid, port }) =>
            port === server.port && this.verdicts.get(`${port}:${pid} ${chat}`) === true && this.host.alive(pid),
        ),
      )
    )
      return last.listening;
    const listening = await this.host.listening();
    this.ports = { at, listening };
    return listening;
  }

  /**
   * Ends the server these chats started on `port` with what it started. False when no process there is theirs or
   * the port stays open, so nothing else is touched.
   */
  async stop(
    projection: Pick<RuntimeProjection, "activities">,
    threadIds: readonly string[],
    port: number,
  ): Promise<boolean> {
    const server = (await findAgentServers(projection, threadIds, this.host.probe)).find(
      (entry) => entry.port === port,
    );
    if (!server) return false;
    // Read again rather than from `find`: the process may have changed since the card last asked.
    const [listening, processes] = await Promise.all([this.host.listening(), this.host.processes()]);
    const own = listening.filter(
      (entry) =>
        entry.port === port &&
        startedByChat(projection.activities ?? [], threadIds, processes, entry.pid, this.host.root),
    );
    if (own.length === 0) return false;
    for (const pid of new Set(own.map((entry) => entry.pid))) this.host.kill(processes, pid);
    const deadline = Date.now() + this.host.stopWaitMs;
    while (await this.host.probe(server.url).catch(() => false)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return true;
  }
}

/** Whether `pid`, or a process above it short of ZLI, started while a command of these chats ran. */
function startedByChat(
  activities: readonly ThreadActivityProjection[],
  threadIds: readonly string[],
  processes: readonly ProcessInfo[],
  pid: number,
  root: number,
): boolean {
  const threads = new Set(threadIds);
  const spans = activities.flatMap((activity) => {
    if (activity.kind !== "command" || !activity.startedAt || !threads.has(activity.threadId)) return [];
    const from = Date.parse(activity.startedAt);
    const to = Math.max(activity.completedAt ? Date.parse(activity.completedAt) : 0, from + LATE_START_MS);
    return [{ from: from - START_SLACK_MS, to: to + START_SLACK_MS }];
  });
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const seen = new Set<number>([root]);
  let info = byPid.get(pid);
  while (info && !seen.has(info.pid)) {
    seen.add(info.pid);
    const { started, ppid } = info;
    if (started === undefined) return false;
    if (spans.some((span) => started >= span.from && started <= span.to)) return true;
    const parent = byPid.get(ppid);
    // Windows reuses process ids, so a younger "parent" is a stranger that took the id of one that ended.
    info = parent?.started !== undefined && parent.started <= started + START_SLACK_MS ? parent : undefined;
  }
  return false;
}
