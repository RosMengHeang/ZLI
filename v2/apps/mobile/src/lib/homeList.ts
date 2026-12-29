import type { PhoneRunGroup, RuntimeProjection, WorktreeProjection } from "@zli-v2/contracts";
import type { PhoneMachine, PhoneMachineChat } from "@zli-v2/remote-protocol";

import {
  type ActivityCardRow,
  type AgentRow,
  activityGroups,
  type ChatLine,
  chatLine,
  lastMessageAt,
  type ProjectSection,
  type Tone,
} from "./views.js";

/** Chats a folder lists before the rest fold under "Show more". */
export const FOLDER_CHATS_SHOWN = 5;

/** Where a row sits in its island, which decides its corners and divider. */
export type Edge = { first: boolean; last: boolean };

export type ChatItem = {
  kind: "chat";
  key: string;
  agent: AgentRow;
  worktree: WorktreeProjection;
  /** The project's name, in a list that mixes projects. */
  project?: string | undefined;
  line: ChatLine;
  lastAt: string | undefined;
};

/** A chat's best-of runs, in one row under it. */
export type RunsItem = {
  kind: "runs";
  key: string;
  group: PhoneRunGroup;
  /** Numbers of the runs that ask the person something, which count as still running. */
  asking: number[];
  /** Names the runs in a folder that does not list their chat. */
  title?: string | undefined;
};

/** Heads the chats of another machine. */
export type MachineItem = {
  kind: "machine";
  key: string;
  title: string;
  cloud: boolean;
  /** What it is, and whether the desktop reaches it, which says why the chats can be old. */
  note: string;
  tone: Tone;
  count: number;
};

export type MachineChatItem = {
  kind: "machineChat";
  key: string;
  machineId: string;
  machineName: string;
  cloud: boolean;
  chat: PhoneMachineChat;
  /** Set in Needs you and Done, which mix machines, so the row says where the chat ran. */
  mixed?: boolean | undefined;
};

export type HomeItem =
  | MachineItem
  | MachineChatItem
  | {
      kind: "group";
      key: string;
      title: string;
      tone: Tone;
      count: number;
      /** Set on a group that folds. */
      folded?: boolean | undefined;
      /** The newest chat inside a folded group, so folding does not hide what just finished. */
      newest?: { name: string; lastAt: string | undefined } | undefined;
    }
  | { kind: "folder"; key: string; section: ProjectSection; chats: number; waiting: number; collapsed: boolean }
  | { kind: "emptyFolder"; key: string; projectId: string }
  | { kind: "more"; key: string; projectId: string; hidden: number }
  | ChatItem
  | RunsItem;

const ROWS: ReadonlySet<HomeItem["kind"]> = new Set(["chat", "more", "emptyFolder", "runs", "machineChat"]);

export function edgeOf(items: readonly HomeItem[], index: number): Edge {
  const row = (at: number) => {
    const item = items[at];
    return item !== undefined && ROWS.has(item.kind);
  };
  return { first: !row(index - 1), last: !row(index + 1) };
}

/** Whether an item is the heading or a row of the group that waits on the person, the one group drawn as a box. */
export function waitsOnPerson(items: readonly HomeItem[], index: number): boolean {
  for (let at = index; at >= 0; at -= 1) {
    const item = items[at];
    if (item && !ROWS.has(item.kind)) return item.key === "waiting";
  }
  return false;
}

const NO_RUNS: readonly PhoneRunGroup[] = [];

/** Lists each group's runs once: under their chat, or by themselves when that chat is not listed. */
function runLister(projection: RuntimeProjection, groups: readonly PhoneRunGroup[]) {
  const asking = new Set<string>([
    ...(projection.requests ?? []).map((request) => request.threadId),
    ...projection.threads.filter((thread) => thread.status === "waiting").map((thread) => thread.threadId),
  ]);
  const members = new Set(groups.flatMap(({ runs }) => runs.flatMap((run) => (run.threadId ? [run.threadId] : []))));
  const listed = new Set<string>();
  const asks = (run: PhoneRunGroup["runs"][number]) => run.threadId !== undefined && asking.has(run.threadId);
  const row = (group: PhoneRunGroup, title?: string): RunsItem => {
    listed.add(group.groupId);
    return {
      kind: "runs",
      key: `runs:${group.groupId}`,
      group,
      asking: group.runs.filter(asks).map((run) => run.number),
      ...(title ? { title } : {}),
    };
  };
  return {
    isRun: (agent: AgentRow) => members.has(agent.thread.threadId),
    asks: (group: PhoneRunGroup) => group.runs.some(asks),
    under: ({ thread }: AgentRow): RunsItem[] =>
      groups
        .filter(
          (group) =>
            !listed.has(group.groupId) &&
            (group.sourceThreadId === thread.threadId || group.sourceSessionId === thread.sessionId),
        )
        .map((group) => row(group)),
    row,
    left: () => groups.filter((group) => !listed.has(group.groupId)),
  };
}

const runsTitle = (group: PhoneRunGroup) => `Runs from ${group.label}`;

function runsHead(group: PhoneRunGroup): HomeItem {
  return {
    kind: "group",
    key: `runs-from:${group.groupId}`,
    title: runsTitle(group),
    tone: "neutral",
    count: group.runs.length,
  };
}

/**
 * Chats by what they need: those waiting on the person on any machine, those working, what other machines do, then every
 * finished chat wherever it ran. Done folds by itself unless it is all there is; `doneOpen` is the person's own choice.
 */
export function byNeed(
  projection: RuntimeProjection,
  doneOpen: boolean | undefined,
  runGroups: readonly PhoneRunGroup[] = NO_RUNS,
  machines: readonly PhoneMachine[] = [],
): HomeItem[] {
  const runs = runLister(projection, runGroups);
  const groups = activityGroups(projection).flatMap((group) => {
    const chats = group.items.filter((item) => !runs.isRun(item.agent));
    return chats.length > 0 ? [{ ...group, items: chats }] : [];
  });
  const items: HomeItem[] = [];
  const rowOf = (item: ActivityCardRow): ChatItem => ({
    kind: "chat",
    key: item.agent.thread.threadId,
    agent: item.agent,
    worktree: item.worktree,
    project: item.project.name,
    line: item.line,
    lastAt: item.lastAt,
  });
  const waiting = [
    ...(groups.find((group) => group.bucket === "waiting")?.items ?? []).map((item) => ({
      lastAt: item.lastAt,
      rows: [rowOf(item), ...runs.under(item.agent)] as HomeItem[],
    })),
    ...machines.flatMap((machine) =>
      machine.chats
        .filter((chat) => canAnswer(machine, chat))
        .map((chat) => ({ lastAt: chat.lastAt, rows: [{ ...machineRow(machine, chat), mixed: true }] as HomeItem[] })),
    ),
  ].sort(newestFirst);
  if (waiting.length > 0) {
    items.push({ kind: "group", key: "waiting", title: "Needs you", tone: "amber", count: waiting.length });
    items.push(...waiting.flatMap((entry) => entry.rows));
  }
  for (const group of groups) {
    if (group.bucket === "done" || group.bucket === "waiting") continue;
    items.push({
      kind: "group",
      key: group.bucket,
      title: group.title,
      tone: group.tone,
      count: group.items.length,
    });
    for (const item of group.items) items.push(rowOf(item), ...runs.under(item.agent));
  }
  const busy = machineItems(
    machines.map((machine) => ({
      ...machine,
      chats: machine.chats.filter((chat) => !isFinished(chat) && !canAnswer(machine, chat)),
    })),
  );
  const finished = [
    ...(groups.find((group) => group.bucket === "done")?.items ?? []).map((item) => ({
      name: item.agent.name,
      lastAt: item.lastAt,
      rows: (): HomeItem[] => [rowOf(item), ...runs.under(item.agent)],
    })),
    ...machines.flatMap((machine) =>
      machine.chats.filter(isFinished).map((chat) => ({
        name: chat.title,
        lastAt: chat.lastAt,
        rows: (): HomeItem[] => [{ ...machineRow(machine, chat), mixed: true }],
      })),
    ),
  ].sort(newestFirst);
  const [newest] = finished;
  const folded = !(doneOpen ?? (items.length === 0 && busy.length === 0));
  // Built before the runs left over are listed, since those are the ones no chat here lists.
  const done = folded ? [] : finished.flatMap((entry) => entry.rows());
  items.push(...runs.left().flatMap((group) => [runsHead(group), runs.row(group)]), ...busy);
  if (newest) {
    items.push({
      kind: "group",
      key: "done",
      title: "Done",
      tone: "green",
      count: finished.length,
      folded,
      ...(folded ? { newest: { name: newest.name, lastAt: newest.lastAt } } : {}),
    });
  }
  return [...items, ...done];
}

type Timed = { lastAt?: string | undefined };
const millis = ({ lastAt }: Timed) => (lastAt ? Date.parse(lastAt) : -1);
const newestFirst = (left: Timed, right: Timed) => millis(right) - millis(left);

/** Whether a chat waits on the person on a machine that can take the answer. */
const canAnswer = (machine: PhoneMachine, chat: PhoneMachineChat) => chat.needsYou && machine.state !== "offline";

/** How many chats on other machines wait on the person, for the count on the Chats tab. */
export function machinesWaiting(machines: readonly PhoneMachine[] | undefined): number {
  return (machines ?? []).reduce(
    (total, machine) => total + machine.chats.filter((chat) => canAnswer(machine, chat)).length,
    0,
  );
}

const isFinished = (chat: PhoneMachineChat) =>
  !chat.needsYou && chat.status !== "working" && chat.status !== "starting" && chat.status !== "waiting";

/** Chats under the project they work in. */
export function byFolder(
  projection: RuntimeProjection,
  sections: readonly ProjectSection[],
  { collapsed, expanded }: { collapsed: readonly string[]; expanded: ReadonlySet<string> },
  runGroups: readonly PhoneRunGroup[] = NO_RUNS,
): HomeItem[] {
  const runs = runLister(projection, runGroups);
  const items: HomeItem[] = [];
  const folded = new Set<string>();
  for (const section of sections) {
    const { projectId } = section.project;
    const chats = section.worktrees.flatMap(({ worktree, agents }) =>
      agents.filter((agent) => !runs.isRun(agent)).map((agent) => ({ agent, worktree })),
    );
    const worktreeIds = new Set<string>(section.worktrees.map(({ worktree }) => worktree.worktreeId));
    const groups = runGroups.filter((group) =>
      group.runs.some((run) => run.worktreeId !== undefined && worktreeIds.has(run.worktreeId)),
    );
    const isCollapsed = collapsed.includes(projectId);
    items.push({
      kind: "folder",
      key: `folder:${projectId}`,
      section,
      chats: chats.length,
      waiting: chats.filter(({ agent }) => agent.status.tone === "amber").length + groups.filter(runs.asks).length,
      collapsed: isCollapsed,
    });
    if (isCollapsed) {
      for (const group of groups) folded.add(group.groupId);
      continue;
    }
    if (chats.length === 0 && groups.length === 0) {
      items.push({ kind: "emptyFolder", key: `empty:${projectId}`, projectId });
      continue;
    }
    const shown = expanded.has(projectId) ? chats : chats.slice(0, FOLDER_CHATS_SHOWN);
    for (const { agent, worktree } of shown) {
      items.push({
        kind: "chat",
        key: agent.thread.threadId,
        agent,
        worktree,
        line: chatLine(projection, agent.thread),
        lastAt: lastMessageAt(projection, agent.thread),
      });
      items.push(...runs.under(agent));
    }
    const apart = new Set(runs.left());
    for (const group of groups) {
      if (!apart.has(group)) continue;
      items.push(runs.row(group, runsTitle(group)));
    }
    if (chats.length > FOLDER_CHATS_SHOWN) {
      items.push({ kind: "more", key: `more:${projectId}`, projectId, hidden: chats.length - shown.length });
    }
  }
  // Runs that have no folder yet, such as those whose worktrees are still being made.
  for (const group of runs.left()) {
    if (!folded.has(group.groupId)) items.push(runsHead(group), runs.row(group));
  }
  return items;
}

const KINDS = {
  computer: "Another computer",
  server: "Cloud server",
  sandbox: "Cloud sandbox",
  unknown: "Another machine",
};
const STATES = { connected: "", connecting: ", connecting", offline: ", not connected" };

const isCloud = (machine: PhoneMachine) => machine.kind === "sandbox" || machine.kind === "server";

const machineRow = (machine: PhoneMachine, chat: PhoneMachineChat): MachineChatItem => ({
  kind: "machineChat",
  key: `machine:${machine.id}:${chat.threadId}`,
  machineId: machine.id,
  machineName: machine.name,
  cloud: isCloud(machine),
  chat,
});

/** Chats on the desktop's other machines, one group each. */
export function machineItems(machines: readonly PhoneMachine[] | undefined): HomeItem[] {
  return (machines ?? [])
    .filter((machine) => machine.chats.length > 0)
    .flatMap((machine): HomeItem[] => [
      {
        kind: "machine",
        key: `machine:${machine.id}`,
        title: machine.name,
        cloud: isCloud(machine),
        note: `${KINDS[machine.kind ?? "unknown"]}${STATES[machine.state]}`,
        tone: machine.state === "connected" ? "green" : "neutral",
        count: machine.chats.length,
      },
      ...machine.chats.map((chat) => machineRow(machine, chat)),
    ]);
}
