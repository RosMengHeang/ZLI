import type { MachineSummary, PullRequestInfo } from "@zli-v2/contracts";
import { useEffect, useMemo, useRef } from "react";

import { providerDisplayName } from "../agent/providers.js";
import { NO_PROJECT } from "../chat/scratchPlace.js";
import { isRemoteWorking, type RemoteChatEntry } from "../machines/frames/useRemoteMachineChats.js";
import { MachineIcon, machineKindLabel } from "../machines/MachineIcon.js";
import { machineStatus } from "../machines/machineStatus.js";
import { type PullRequestEntry, refreshPullRequest, usePullRequestPolling } from "../review/pullRequestStore.js";
import type { MachineBridge } from "../runtime/bridge.js";
import type { SessionStatus } from "../sessions/sessions.js";
import { Button } from "../ui/Button.js";
import type { ActivityChat } from "./activity.js";
import { chatPullRequest } from "./chatPullRequest.js";

/*
 * Chats on other machines, as the sidebar lists them among this computer's own. This computer knows only what a
 * MachineChat says about one; its messages stay there.
 */

export type RemoteItem = ActivityChat & { status: SessionStatus; remote: RemoteChatEntry };

const STATUS: Record<RemoteChatEntry["chat"]["status"], SessionStatus> = {
  starting: "starting",
  working: "working",
  waiting: "waiting",
  idle: "ready",
  stopped: "ended",
  failed: "failed",
};

export function remoteItem(remote: RemoteChatEntry): RemoteItem {
  const { chat, machine } = remote;
  return {
    sessionId: `remote:${machine.machineId}:${chat.chatId ?? chat.threadId}`,
    status: STATUS[chat.status],
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    remote,
  };
}

export const isRemoteItem = (chat: object): chat is RemoteItem => "remote" in chat;

/** A folder there and one here with the same name are the same project to the person. */
export const folderKey = (name: string | undefined): string => (name ?? NO_PROJECT).toLowerCase();

export function remoteMatches({ remote: { chat, machine } }: RemoteItem, needle: string): boolean {
  return [chat.title, providerDisplayName(chat.provider, undefined), chat.project, chat.branch, machine.label].some(
    (field) => field?.toLowerCase().includes(needle),
  );
}

/**
 * A chat's pull request. In the project's own folder other chats share the branch, so its pull request shows on the
 * row but is not the chat's `own`: it does not mark the chat done when it merges.
 */
export function remotePullRequest(
  { remote: { chat } }: RemoteItem,
  entries: ReadonlyMap<string, PullRequestEntry>,
  own: boolean,
): PullRequestInfo | undefined {
  const current = chat.worktreeId ? entries.get(chat.worktreeId)?.status?.pullRequest : undefined;
  if (chat.checkout) return own ? undefined : current;
  return chatPullRequest(chat, current, undefined);
}

/** A machine is asked about the branches of this many of its newest chats. */
const ASKED_BRANCHES = 25;

/** Keeps the pull requests of a connected machine's chats current, by asking that machine. Shows nothing. */
export function RemotePullRequests({
  machineId,
  dispatch: send,
  chats,
}: {
  machineId: string;
  dispatch: NonNullable<NonNullable<MachineBridge["frames"]>["dispatch"]>;
  chats: readonly RemoteItem[];
}) {
  const dispatch = useMemo(() => (request: unknown) => send(machineId, request), [machineId, send]);
  const asked = [...new Set(chats.flatMap(({ remote }) => remote.chat.worktreeId ?? []))].slice(0, ASKED_BRANCHES);
  usePullRequestPolling(dispatch, asked);
  // An agent that just stopped may have pushed or opened one.
  const running = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const now = new Set<string>();
    for (const { remote } of chats)
      if (isRemoteWorking(remote.chat) && remote.chat.worktreeId) now.add(remote.chat.worktreeId);
    for (const worktreeId of running.current)
      if (!now.has(worktreeId)) void refreshPullRequest(dispatch, worktreeId, true);
    running.current = now;
  }, [chats, dispatch]);
  return null;
}

/** A machine's kind and state in a few words, such as "Sandbox · Connected". */
export const machineNote = (machine: MachineSummary): string =>
  `${machineKindLabel(machine)} · ${machineStatus(machine).text}`;

export const linkIsDown = (machine: MachineSummary): boolean =>
  machine.link === "disconnected" || machine.link === "failed";

/** The machine the list is narrowed to. Open shows it in the main area, which connects or wakes it first. */
export function MachineScope({ machine, onOpen }: { machine: MachineSummary; onOpen?: (() => void) | undefined }) {
  const status = machineStatus(machine);
  const tone = status.busy ? " is-working" : ["warning", "danger"].includes(status.tone) ? ` is-${status.tone}` : "";
  return (
    <div className="sidebar-machine">
      <MachineIcon entry={machine} />
      <span className="sidebar-machine-copy">
        <span className="sidebar-machine-name" title={machine.label}>
          {machine.label}
        </span>
        <span className={`sidebar-machine-state${tone}`} title={status.detail}>
          {machineNote(machine)}
        </span>
      </span>
      {onOpen ? (
        <Button size="xs" variant="ghost" aria-label={`Open ${machine.label}`} onClick={onOpen}>
          Open
        </Button>
      ) : null}
    </div>
  );
}
