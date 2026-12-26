import {
  type AgentServer,
  AgentServersResult,
  type BackgroundCommand,
  type DevServerProjection,
  type RpcResponse,
  type RuntimeProjection,
  type TerminalProjection,
  type ThreadActivityProjection,
  type ThreadProjection,
  worktreeDevServers,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import type { IconName } from "../ui/Icon.js";

/** One thing the chat has running: a server, an app, or a command the agent is waiting on. */
export type RunningEntry = {
  id: string;
  icon: IconName;
  /** The address for a server, else the command. */
  name: string;
  /** Where it came from: the terminal's title or the command that printed the address. */
  detail?: string | undefined;
  url?: string | undefined;
  status: "starting" | "running" | "exited";
  /** The ZLI terminal that runs it, which ZLI can stop. Absent when the agent owns the process. */
  terminalId?: string | undefined;
  /** The agent's step that left it running in the background, which ZLI found and can stop. */
  background?: { threadId: string; activityId: string } | undefined;
  /** The port of a server these chats' agents started, whose process ZLI found and can stop. */
  server?: { threadIds: readonly string[]; port: number } | undefined;
};

/** Whether ZLI knows what process to stop for an entry. */
export function canStop(entry: RunningEntry): boolean {
  return !!(entry.terminalId || entry.background || entry.server);
}

/** A command shorter than this is a quick step, not something left running. */
export const LONG_COMMAND_MS = 5_000;
/** How often the agent's own servers are checked while the card shows. */
const AGENT_SERVER_POLL_MS = 4_000;

/** Commands that start a desktop or mobile app rather than a server or a script. */
const APP_COMMAND =
  /\b(?:electron(?:-forge|-vite)?|tauri|wails|flutter run|expo (?:start|run)|react-native run|dotnet run|cargo run|xcodebuild|gradlew|run-android|run-ios)\b/iu;
const LOCAL_ADDRESS = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d/u;

export function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

function commandIcon(command: string): IconName {
  return APP_COMMAND.test(command) ? "monitor" : "terminal";
}

/**
 * True when a chat step printed a local address or was left running in the background, so its agent may have
 * something running worth checking.
 */
export function mayHaveAgentServer(activities: readonly ThreadActivityProjection[]): boolean {
  return activities.some(
    (activity) =>
      activity.kind === "command" &&
      (activity.background === true || (!!activity.detail && LOCAL_ADDRESS.test(activity.detail))),
  );
}

/**
 * What runs for the chat right now, from four real sources: servers ZLI's own terminals in the worktree
 * announced (checked by the runtime and stoppable), servers the chat's agent started from its shell tool and
 * that still answer, commands the agent left running in the background (found by the runtime and stoppable),
 * and the agent's commands that have run for a while and not finished.
 */
export function runningEntries({
  devServers,
  terminals,
  agentServers,
  background = NO_BACKGROUND,
  activities,
  threadIds = [],
  threadStatus,
  now,
}: {
  devServers: readonly DevServerProjection[];
  terminals: readonly TerminalProjection[];
  agentServers: readonly AgentServer[];
  background?: readonly BackgroundCommand[];
  activities: readonly ThreadActivityProjection[];
  /** The chat's threads, which a stop names so only their servers can end. */
  threadIds?: readonly string[];
  threadStatus: ThreadProjection["status"] | undefined;
  now: number;
}): RunningEntry[] {
  const entries: RunningEntry[] = [];
  const ports = new Set<number>();
  for (const server of devServers) {
    const terminal = terminals.find((candidate) => candidate.terminalId === server.terminalId);
    ports.add(server.port);
    entries.push({
      id: `terminal:${server.terminalId}:${server.port}`,
      icon: "globe",
      name: hostOf(server.url),
      detail: terminal?.title,
      url: server.url,
      status: terminal?.status === "starting" ? "starting" : "running",
      terminalId: server.terminalId,
    });
  }
  const serving = new Set<string>();
  const stoppable = new Map(background.map((command) => [command.activityId, command]));
  for (const server of agentServers) {
    if (ports.has(server.port)) continue;
    ports.add(server.port);
    serving.add(server.activityId);
    const owner = stoppable.get(server.activityId);
    entries.push({
      id: `agent:${server.port}`,
      icon: server.command && APP_COMMAND.test(server.command) ? "monitor" : "globe",
      name: hostOf(server.url),
      // A script of several lines says less than its title.
      detail: server.command && !server.command.includes("\n") ? server.command : server.title,
      url: server.url,
      status: "running",
      ...(owner
        ? { background: { threadId: owner.threadId, activityId: owner.activityId } }
        : server.stoppable
          ? { server: { threadIds, port: server.port } }
          : {}),
    });
  }
  for (const command of background) {
    if (serving.has(command.activityId)) continue;
    serving.add(command.activityId);
    entries.push({
      id: `background:${command.activityId}`,
      icon: commandIcon(command.command),
      name: command.command,
      status: "running",
      background: { threadId: command.threadId, activityId: command.activityId },
    });
  }
  // A step still marked running after its agent stopped did not finish; it was cut off with the turn.
  const live = threadStatus === "working" || threadStatus === "starting" || threadStatus === "waiting";
  if (live) {
    for (const activity of activities) {
      if (activity.kind !== "command" || activity.status !== "running" || serving.has(activity.activityId)) continue;
      const started = activity.startedAt ? Date.parse(activity.startedAt) : undefined;
      if (started !== undefined && now - started < LONG_COMMAND_MS) continue;
      const command = activity.command ?? activity.title;
      entries.push({
        id: `step:${activity.activityId}`,
        icon: commandIcon(command),
        name: command,
        detail: activity.command && activity.title !== activity.command ? activity.title : undefined,
        status: "running",
      });
    }
  }
  return entries;
}

/**
 * Stops what an entry runs: its ZLI terminal, or the background command or server the runtime found. Throws with the
 * runtime's reason when it refuses, so the Stop button can come back.
 */
export async function stopRunningEntry(
  dispatch: (request: unknown) => Promise<RpcResponse | undefined>,
  entry: RunningEntry,
): Promise<void> {
  const command = entry.terminalId
    ? { type: "terminal.stop" as const, terminalId: entry.terminalId }
    : entry.background
      ? { type: "devserver.stopBackground" as const, ...entry.background }
      : entry.server
        ? { type: "devserver.stopAgentServer" as const, ...entry.server }
        : undefined;
  if (!command) return;
  const response = await dispatch({ protocolVersion: 1, commandId: makeCommandId(), command });
  if (response && !response.accepted) throw new Error(response.error?.message ?? "Could not stop it.");
}

/** The newest threads of a chat, as many as one request may name. */
const chatThreads = (chainKey: string) => chainKey.split(" ").filter(Boolean).slice(-20);

const EMPTY_SERVERS: readonly AgentServer[] = [];
const NO_BACKGROUND: readonly BackgroundCommand[] = [];
type AgentRunning = { servers: readonly AgentServer[]; background: readonly BackgroundCommand[] };
const NOTHING_RUNNING: AgentRunning = { servers: EMPTY_SERVERS, background: NO_BACKGROUND };

/**
 * The servers the chat's agent started itself and the commands it left running in the background, checked
 * while the card shows and the chat printed an address or backgrounded a command. Once the chat is idle and
 * nothing is running, polling pauses until the chat works again or adds another matching step.
 */
function useAgentServers(threadIds: string, signalKey: string, active: boolean): AgentRunning {
  const { dispatch } = useRuntime();
  const [servers, setServers] = useState<AgentRunning>(NOTHING_RUNNING);
  useEffect(() => {
    if (!signalKey || !threadIds) {
      setServers(NOTHING_RUNNING);
      return;
    }
    let live = true;
    let timer: number | undefined;
    const check = async () => {
      let hasRunning = false;
      try {
        const response = await dispatch({
          protocolVersion: 1,
          commandId: makeCommandId(),
          command: { type: "devserver.agentServers", threadIds: chatThreads(threadIds) },
        });
        if (!live) return;
        const parsed = response?.accepted ? AgentServersResult.safeParse(response.result) : undefined;
        // A runtime that cannot answer shows nothing rather than a guess.
        const next: AgentRunning = parsed?.success
          ? { servers: parsed.data.servers, background: parsed.data.background ?? NO_BACKGROUND }
          : NOTHING_RUNNING;
        hasRunning = next.servers.length > 0 || next.background.length > 0;
        setServers((current) =>
          sameServers(current.servers, next.servers) && sameBackground(current.background, next.background)
            ? current
            : next,
        );
      } catch {
        if (live) setServers(NOTHING_RUNNING);
      }
      if (live && (hasRunning || active)) {
        timer = window.setTimeout(() => void check(), AGENT_SERVER_POLL_MS);
      }
    };
    void check();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [dispatch, threadIds, signalKey, active]);
  return servers;
}

function sameServers(left: readonly AgentServer[], right: readonly AgentServer[]): boolean {
  return (
    left.length === right.length &&
    left.every((server, index) => server.url === right[index]?.url && server.activityId === right[index]?.activityId)
  );
}

function sameBackground(left: readonly BackgroundCommand[], right: readonly BackgroundCommand[]): boolean {
  return (
    left.length === right.length && left.every((command, index) => command.activityId === right[index]?.activityId)
  );
}

const EMPTY_DEV_SERVERS: readonly DevServerProjection[] = [];
const EMPTY_TERMINALS: readonly TerminalProjection[] = [];

/**
 * The chat's running entries, with each one that stops kept a short while as exited so the change is seen.
 * `chainKey` is the chat's thread ids joined by spaces.
 */
export function useRunning({
  worktreeId,
  chainKey,
  activities,
  threadStatus,
}: {
  worktreeId: string | undefined;
  chainKey: string;
  activities: readonly ThreadActivityProjection[];
  threadStatus: ThreadProjection["status"] | undefined;
}): RunningEntry[] {
  const allDevServers = useRuntimeSelector(
    useCallback((value: RuntimeProjection | undefined) => value?.devServers ?? EMPTY_DEV_SERVERS, []),
  );
  const terminals = useRuntimeSelector(
    useCallback((value: RuntimeProjection | undefined) => value?.terminals ?? EMPTY_TERMINALS, []),
  );
  const devServers = useMemo(() => worktreeDevServers(allDevServers, worktreeId), [allDevServers, worktreeId]);
  const signalKey = useMemo(
    () =>
      activities
        .filter(
          (activity) =>
            activity.kind === "command" &&
            (activity.background === true || (!!activity.detail && LOCAL_ADDRESS.test(activity.detail))),
        )
        .map((activity) => activity.activityId)
        .join(" "),
    [activities],
  );
  const threadActive = threadStatus === "working" || threadStatus === "starting" || threadStatus === "waiting";
  const { servers: agentServers, background } = useAgentServers(chainKey, signalKey, threadActive);
  const [now, setNow] = useState(() => Date.now());
  const current = runningEntries({
    devServers,
    terminals,
    agentServers,
    background,
    activities,
    threadIds: chatThreads(chainKey),
    threadStatus,
    now,
  });

  // A command crosses the long-running line: render again then.
  const waitingCommand =
    (threadStatus === "working" || threadStatus === "starting" || threadStatus === "waiting") &&
    activities.some(
      (activity) =>
        activity.kind === "command" &&
        activity.status === "running" &&
        activity.startedAt !== undefined &&
        now - Date.parse(activity.startedAt) < LONG_COMMAND_MS,
    );
  useEffect(() => {
    if (!waitingCommand) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 1_000);
    return () => window.clearTimeout(timer);
  });

  return current;
}
