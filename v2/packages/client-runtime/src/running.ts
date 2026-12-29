import type {
  AgentServer,
  BackgroundCommand,
  DevServerProjection,
  TerminalProjection,
  ThreadActivityProjection,
  ThreadProjection,
} from "@zli-v2/contracts";

/** One thing the chat has running: a server, an app, or a command the agent is waiting on. */
export type RunningEntry = {
  id: string;
  icon: "globe" | "monitor" | "terminal";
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
/** Commands that start a desktop or mobile app rather than a server or a script. */
const APP_COMMAND =
  /\b(?:electron(?:-forge|-vite)?|tauri|wails|flutter run|expo (?:start|run)|react-native run|dotnet run|cargo run|xcodebuild|gradlew|run-android|run-ios)\b/iu;
const LOCAL_ADDRESS = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d/u;

function addressOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

function commandIcon(command: string): "monitor" | "terminal" {
  return APP_COMMAND.test(command) ? "monitor" : "terminal";
}

/**
 * True when a chat step printed a local address or was left running in the background, so its agent may have
 * something running worth checking.
 */
export function mayHaveAgentServer(activities: readonly ThreadActivityProjection[]): boolean {
  return activities.some(mayBeServing);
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
  background?: readonly BackgroundCommand[] | undefined;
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
      name: addressOf(server.url),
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
      name: addressOf(server.url),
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

/** Whether a step may have left something running that only the desktop can find. */
export function mayBeServing(activity: ThreadActivityProjection): boolean {
  return (
    activity.kind === "command" &&
    (activity.background === true || (!!activity.detail && LOCAL_ADDRESS.test(activity.detail)))
  );
}

/** The command that stops what an entry runs, or none when ZLI does not know its process. */
export function stopCommandFor(entry: RunningEntry) {
  if (entry.terminalId) return { type: "terminal.stop" as const, terminalId: entry.terminalId };
  if (entry.background) return { type: "devserver.stopBackground" as const, ...entry.background };
  if (entry.server) return { type: "devserver.stopAgentServer" as const, ...entry.server };
  return undefined;
}

const NO_BACKGROUND: readonly BackgroundCommand[] = [];
