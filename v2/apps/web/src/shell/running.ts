import {
  LONG_COMMAND_MS,
  mayBeServing,
  type RunningEntry,
  runningEntries,
  stopCommandFor,
} from "@zli-v2/client-runtime";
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

export {
  canStop,
  LONG_COMMAND_MS,
  mayHaveAgentServer,
  type RunningEntry,
  runningEntries,
} from "@zli-v2/client-runtime";

/** How often the agent's own servers are checked while the card shows. */
const AGENT_SERVER_POLL_MS = 4_000;

/**
 * Stops what an entry runs: its ZLI terminal, or the background command or server the runtime found. Throws with the
 * runtime's reason when it refuses, so the Stop button can come back.
 */
export async function stopRunningEntry(
  dispatch: (request: unknown) => Promise<RpcResponse | undefined>,
  entry: RunningEntry,
): Promise<void> {
  const command = stopCommandFor(entry);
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
        .filter(mayBeServing)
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
