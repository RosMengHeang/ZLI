import type {
  PhoneRun,
  PhoneRunGroup,
  RuntimeProjection,
  TerminalProjection,
  WorktreeProjection,
} from "@zli-v2/contracts";
import type { PhoneMachine, PhoneMachineChat } from "@zli-v2/remote-protocol";

import {
  type ActivityBucket,
  type AgentRow,
  activityGroups,
  type ChatLine,
  chatLine,
  lastMessageAt,
  type ProjectSection,
  runningShells,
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

/** One best-of run, listed under the chat it came from. */
export type RunItem = {
  kind: "run";
  key: string;
  groupId: string;
  run: PhoneRun;
  /** The run asks the person something, which counts as still running. */
  asks: boolean;
};

/** Heads the chats of another machine. */
export type MachineItem = {
  kind: "machine";
  key: string;
  title: string;
  /** Says why the chats can be old. */
  note?: string | undefined;
  tone: Tone;
  count: number;
};

export type MachineChatItem = {
  kind: "machineChat";
  key: string;
  machineId: string;
  machineName: string;
  chat: PhoneMachineChat;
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
  | RunItem
  /** Ends a group's runs: how many are done, then the way to compare them. */
  | { kind: "runs"; key: string; groupId: string; done: number; total: number }
  /** Names the runs whose chat is not listed in this folder. */
  | { kind: "runsFrom"; key: string; title: string }
  | {
      kind: "shell";
      key: string;
      shell: TerminalProjection;
      worktree: WorktreeProjection;
      project?: string | undefined;
    };

const ROWS: ReadonlySet<HomeItem["kind"]> = new Set([
  "chat",
  "shell",
  "more",
  "emptyFolder",
  "run",
  "runs",
  "runsFrom",
  "machineChat",
]);

export function edgeOf(items: readonly HomeItem[], index: number): Edge {
  const row = (at: number) => {
    const item = items[at];
    return item !== undefined && ROWS.has(item.kind);
  };
  return { first: !row(index - 1), last: !row(index + 1) };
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
  const rows = (group: PhoneRunGroup): HomeItem[] => {
    listed.add(group.groupId);
    return [
      ...group.runs.map(
        (run): RunItem => ({
          kind: "run",
          key: `run:${run.sessionId}`,
          groupId: group.groupId,
          run,
          asks: run.threadId !== undefined && asking.has(run.threadId),
        }),
      ),
      {
        kind: "runs",
        key: `runs:${group.groupId}`,
        groupId: group.groupId,
        done: group.runs.filter((run) => run.state !== "running").length,
        total: group.runs.length,
      },
    ];
  };
  return {
    isRun: (agent: AgentRow) => members.has(agent.thread.threadId),
    asks: (group: PhoneRunGroup) => group.runs.some((run) => run.threadId !== undefined && asking.has(run.threadId)),
    under: ({ thread }: AgentRow): HomeItem[] =>
      groups
        .filter(
          (group) =>
            !listed.has(group.groupId) &&
            (group.sourceThreadId === thread.threadId || group.sourceSessionId === thread.sessionId),
        )
        .flatMap(rows),
    rows,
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
 * Chats by what they need: those waiting on the person, those working, then the finished ones. Done folds by itself
 * unless it is all there is; `doneOpen` is the person's own choice.
 */
export function byNeed(
  projection: RuntimeProjection,
  doneOpen: boolean | undefined,
  runGroups: readonly PhoneRunGroup[] = NO_RUNS,
): HomeItem[] {
  const runs = runLister(projection, runGroups);
  const groups = activityGroups(projection).flatMap((group) => {
    const chats = group.items.filter((item) => !runs.isRun(item.agent));
    return chats.length > 0 ? [{ ...group, items: chats }] : [];
  });
  const shells = runningShells(projection);
  const items: HomeItem[] = [];
  const add = (bucket: ActivityBucket) => {
    const group = groups.find((candidate) => candidate.bucket === bucket);
    if (!group) return;
    const folds = bucket === "done";
    const folded = folds && !(doneOpen ?? groups.length === 1);
    const newest = group.items[0];
    items.push({
      kind: "group",
      key: bucket,
      title: group.title,
      tone: group.tone,
      count: group.items.length,
      ...(folds ? { folded } : {}),
      ...(folded && newest ? { newest: { name: newest.agent.name, lastAt: newest.lastAt } } : {}),
    });
    if (folded) return;
    for (const item of group.items) {
      items.push({
        kind: "chat",
        key: item.agent.thread.threadId,
        agent: item.agent,
        worktree: item.worktree,
        project: item.project.name,
        line: item.line,
        lastAt: item.lastAt,
      });
      items.push(...runs.under(item.agent));
    }
  };
  add("waiting");
  add("working");
  // Done comes last, so its place is kept until it is known which chats it lists.
  const at = items.length;
  if (shells.length > 0) {
    items.push({ kind: "group", key: "shells", title: "Terminals", tone: "neutral", count: shells.length });
    for (const { shell, worktree, project } of shells) {
      items.push({ kind: "shell", key: shell.terminalId, shell, worktree, project: project.name });
    }
  }
  add("done");
  items.splice(at, 0, ...runs.left().flatMap((group) => [runsHead(group), ...runs.rows(group)]));
  return items;
}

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
    const shells = section.worktrees.flatMap(({ worktree, shells }) => shells.map((shell) => ({ shell, worktree })));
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
    if (chats.length === 0 && shells.length === 0 && groups.length === 0) {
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
      items.push({ kind: "runsFrom", key: `runs-from:${group.groupId}`, title: runsTitle(group) }, ...runs.rows(group));
    }
    if (chats.length > FOLDER_CHATS_SHOWN) {
      items.push({ kind: "more", key: `more:${projectId}`, projectId, hidden: chats.length - shown.length });
    }
    for (const { shell, worktree } of shells) items.push({ kind: "shell", key: shell.terminalId, shell, worktree });
  }
  // Runs that have no folder yet, such as those whose worktrees are still being made.
  for (const group of runs.left()) {
    if (!folded.has(group.groupId)) items.push(runsHead(group), ...runs.rows(group));
  }
  return items;
}

/** Chats on the desktop's other machines, one group each, to go after its own chats. */
export function machineItems(machines: readonly PhoneMachine[] | undefined): HomeItem[] {
  return (machines ?? [])
    .filter((machine) => machine.chats.length > 0)
    .flatMap((machine): HomeItem[] => [
      {
        kind: "machine",
        key: `machine:${machine.id}`,
        title: `On ${machine.name}`,
        ...(machine.state === "connected"
          ? {}
          : { note: machine.state === "connecting" ? "Connecting" : "Not connected" }),
        tone: machine.state === "connected" ? "green" : "neutral",
        count: machine.chats.length,
      },
      ...machine.chats.map(
        (chat): MachineChatItem => ({
          kind: "machineChat",
          key: `machine:${machine.id}:${chat.threadId}`,
          machineId: machine.id,
          machineName: machine.name,
          chat,
        }),
      ),
    ]);
}
