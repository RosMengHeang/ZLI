import { jobCard } from "@zli-v2/client-runtime";
import {
  BUDDY_COLORS,
  BUDDY_LOOKS,
  type BuddyColor,
  type BuddyEngine,
  type BuddyGroup,
  type BuddyLook,
  type BuddyProjection,
  type BuddyQuality,
  firstSentence,
  type GoalProjection,
  isOpenTask,
  jobGroup,
  type PermissionMode,
  type RuntimeProjection,
  type TaskProjection,
  taskGroup,
} from "@zli-v2/contracts";

import { helperAsks } from "./buddies.js";
import type { Tone } from "./views.js";

/** How much a buddy may do on its own, in the desktop's words. */
export const BUDDY_ACCESS: readonly { value: PermissionMode; label: string; description: string }[] = [
  { value: "read-only", label: "Read only", description: "Looks and reports; changes no files" },
  { value: "supervised", label: "Ask first", description: "Asks your yes before risky commands" },
  { value: "full-access", label: "Full access", description: "Works without stopping to ask" },
];

export function accessLabel(mode: PermissionMode): string {
  return BUDDY_ACCESS.find((entry) => entry.value === mode)?.label ?? mode;
}

/** The levels Auto picks models at, as the desktop names them. */
export const QUALITY_LEVELS: readonly { value: BuddyQuality; label: string; description: string }[] = [
  { value: "save", label: "Budget", description: "The cheapest model that can do the job" },
  { value: "balanced", label: "Balanced", description: "The model each job needs" },
  { value: "best", label: "Best", description: "Stronger models, even for small jobs" },
];

/** The voices the desktop offers; anything else is the person's own words. */
export const VOICES: readonly { value: string | undefined; label: string; description: string }[] = [
  { value: undefined, label: "Default", description: "Warm and quick, a little playful" },
  { value: "warm", label: "Warm", description: "Kind, gentle when something breaks" },
  { value: "dry", label: "Dry", description: "Understated, deadpan" },
  { value: "cheerful", label: "Cheerful", description: "Upbeat, enjoys a win" },
  { value: "blunt", label: "Blunt", description: "Verdict first, no padding" },
  { value: "calm", label: "Calm", description: "Steady, unhurried" },
];

/** Which model a buddy runs, as one short label: the Auto level, the agent it prefers, or the locked model. */
export function engineLabel(
  engine: BuddyEngine,
  projection: Pick<RuntimeProjection, "providers" | "buddySettings">,
): string {
  if (engine.mode === "auto") {
    const quality = engine.quality ?? projection.buddySettings?.quality ?? "balanced";
    return `Auto, ${QUALITY_LEVELS.find((level) => level.value === quality)?.label ?? "Balanced"}`;
  }
  if (engine.mode === "locked" && engine.model) return engine.model;
  return (
    projection.providers?.find((provider) => provider.provider === engine.provider)?.displayName ?? engine.provider
  );
}

/** A color nobody on the team wears yet, so a new buddy stands apart; the first one when all are taken. */
export function freeColor(buddies: readonly Pick<BuddyProjection, "color" | "archived">[]): BuddyColor {
  const used = new Set(buddies.filter((buddy) => !buddy.archived).map((buddy) => buddy.color));
  return BUDDY_COLORS.find((color) => !used.has(color)) ?? "sky";
}

/** A body nobody on the team has yet. */
export function freeLook(buddies: readonly Pick<BuddyProjection, "look" | "archived">[]): BuddyLook {
  const used = new Set(buddies.filter((buddy) => !buddy.archived).map((buddy) => buddy.look));
  return BUDDY_LOOKS.find((look) => !used.has(look)) ?? "blob";
}

export type BuddyStats = {
  done: number;
  failed: number;
  open: number;
  /** Share of finished jobs that went well; none before any job finished. */
  successRate: number | undefined;
  revisions: number;
  costUsd: number;
  models: { model: string; jobs: number; ok: number }[];
};

/** A buddy's track record from its jobs, counted the way the desktop's Activity tab counts it. */
export function buddyStats(buddyId: string, tasks: readonly TaskProjection[]): BuddyStats {
  let done = 0;
  let failed = 0;
  let open = 0;
  let revisions = 0;
  let costUsd = 0;
  const models = new Map<string, { jobs: number; ok: number }>();
  for (const task of tasks) {
    if (task.buddyId !== buddyId) continue;
    revisions += task.revisions.length;
    costUsd += task.result?.costUsd ?? 0;
    const ok = task.status === "ready" || task.status === "shipped" || (task.status === "closed" && !task.undone);
    const bad = task.status === "failed" || task.undone === true;
    if (ok) done += 1;
    else if (bad) failed += 1;
    else if (task.status !== "cancelled" && task.status !== "stopped") open += 1;
    if (task.pick && (ok || bad)) {
      const key = task.pick.model ?? task.pick.provider;
      const entry = models.get(key) ?? { jobs: 0, ok: 0 };
      entry.jobs += 1;
      if (ok) entry.ok += 1;
      models.set(key, entry);
    }
  }
  return {
    done,
    failed,
    open,
    successRate: done + failed > 0 ? done / (done + failed) : undefined,
    revisions,
    costUsd,
    models: [...models.entries()]
      .map(([model, entry]) => ({ model, ...entry }))
      .sort((left, right) => right.ok / right.jobs - left.ok / left.jobs || right.jobs - left.jobs),
  };
}

export function money(usd: number): string {
  return usd >= 100 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
}

/** The groups the person made, in the order they were made, with their members who are still around. */
export function groupRows(
  projection: Pick<RuntimeProjection, "buddyGroups" | "buddies" | "buddyMessages"> | undefined,
): { group: BuddyGroup; members: BuddyProjection[]; last: GroupChatLine | undefined }[] {
  if (!projection) return [];
  const byId = new Map(
    (projection.buddies ?? []).filter((buddy) => !buddy.archived).map((buddy) => [buddy.buddyId, buddy]),
  );
  return (projection.buddyGroups ?? []).map((group) => ({
    group,
    members: group.buddyIds.map((id) => byId.get(id)).filter((buddy): buddy is BuddyProjection => buddy !== undefined),
    last: groupChatLines(projection, group.groupId).at(-1),
  }));
}

export type GroupChatLine =
  | { kind: "you"; key: string; text: string; at: string; to: BuddyProjection[] }
  | { kind: "buddy"; key: string; text: string; at: string; buddy: BuddyProjection | undefined; unanswered: boolean };

/**
 * A group's chat as one thread, as the desktop builds it. Each buddy keeps its own copy of the person's message, so
 * the copies show as one line naming who it reached, followed by each buddy's answer under its own name.
 */
export function groupChatLines(
  projection: Pick<RuntimeProjection, "buddies" | "buddyMessages">,
  groupId: string,
): GroupChatLine[] {
  const byId = new Map((projection.buddies ?? []).map((buddy) => [buddy.buddyId, buddy]));
  const lines: GroupChatLine[] = [];
  const asked = new Map<string, Extract<GroupChatLine, { kind: "you" }>>();
  for (const message of projection.buddyMessages ?? []) {
    if (!message.team) continue;
    const buddy = byId.get(message.buddyId);
    if (message.role === "you") {
      if (message.group !== groupId) continue;
      const line = asked.get(message.team);
      if (line) {
        if (buddy) line.to.push(buddy);
        continue;
      }
      const next = {
        kind: "you" as const,
        key: message.team,
        text: message.text,
        at: message.at,
        to: buddy ? [buddy] : [],
      };
      asked.set(message.team, next);
      lines.push(next);
    } else if (!message.to && !message.progress && asked.has(message.team)) {
      lines.push({
        kind: "buddy",
        key: message.messageId,
        text: message.text,
        at: message.at,
        // A teammate's answer brought back here is that teammate's.
        buddy: message.from ? byId.get(message.from) : buddy,
        unanswered: message.unanswered === true,
      });
    }
  }
  return lines;
}

/** Members still answering a message sent in the group: a copy with no final answer after it. */
export function groupWaiting(
  projection: Pick<RuntimeProjection, "buddyMessages">,
  group: Pick<BuddyGroup, "groupId">,
  members: readonly BuddyProjection[],
): BuddyProjection[] {
  const messages = projection.buddyMessages ?? [];
  const groupTeams = new Set(
    messages
      .filter((message) => message.role === "you" && message.group === group.groupId && message.team)
      .map((message) => message.team as string),
  );
  return members.filter((buddy) => {
    const own = messages.filter(
      (message) =>
        message.buddyId === buddy.buddyId &&
        ((message.role === "you" && message.group === group.groupId) ||
          // A note to a teammate, or its answer brought back, is not the buddy's own last word.
          (message.role === "buddy" &&
            !message.progress &&
            !message.from &&
            !message.to &&
            message.team !== undefined &&
            groupTeams.has(message.team))),
    );
    const lastAnswer = own.findLastIndex((message) => message.role === "buddy");
    return own.slice(lastAnswer + 1).some((message) => message.role === "you");
  });
}

/**
 * The jobs waiting on the person in one conversation: where each was started, as the desktop shows them. A job with an
 * agent inside it that asks is on its buddy's page wherever it was started, only to open its chat.
 */
export function waitingJobs(
  projection: RuntimeProjection | undefined,
  where: { buddyId: string } | { groupId: string },
): TaskProjection[] {
  if (!projection) return [];
  const asksInside = helperAsks(projection);
  return (projection.tasks ?? []).flatMap((task) => {
    const group = jobGroup(projection, task);
    const waits = task.status === "needs_you";
    if ("groupId" in where) return waits && group === where.groupId ? [task] : [];
    if (task.buddyId !== where.buddyId) return [];
    if (waits && group === undefined) return [task];
    return asksInside(task)
      ? [{ ...task, questions: [], needs: { kind: "approval", text: "An agent in this job is waiting for you." } }]
      : [];
  });
}

export interface JobRow {
  taskId: string;
  threadId?: string;
  title: string;
  line: string;
  busy: boolean;
}

const RECENT_MS = 24 * 60 * 60_000;

/**
 * The jobs of one conversation that go on without the person, and how those of the last day ended, in the order they
 * were given. One that waits on the person is not among them: that has its own box.
 */
export function jobRows(
  projection: RuntimeProjection | undefined,
  where: { buddyId: string } | { groupId: string },
  now: Date,
): JobRow[] {
  if (!projection) return [];
  return (projection.tasks ?? []).flatMap((task) => {
    const group = jobGroup(projection, task);
    const here = "groupId" in where ? group === where.groupId : task.buddyId === where.buddyId && !group;
    if (!here || task.kind !== "job") return [];
    const { state, label, detail } = jobCard(task, now);
    const over = state === "done" || state === "ended";
    if (state === "needs" || (over && now.getTime() - Date.parse(task.updatedAt) > RECENT_MS)) return [];
    return [
      {
        taskId: task.taskId,
        ...(task.threadId ? { threadId: task.threadId } : {}),
        title: firstSentence(task.goal, 100),
        line: detail ? `${label} · ${detail}` : label,
        busy: state === "working",
      },
    ];
  });
}

/**
 * What one group member is on right now, for the row of members over the group chat. Work started somewhere else is
 * not named here.
 */
export function memberNow(
  projection: RuntimeProjection,
  groupId: string,
  buddy: BuddyProjection,
): { line: string; tone: Tone } {
  const own = (projection.tasks ?? []).filter((task) => task.buddyId === buddy.buddyId);
  const latest = (...states: TaskProjection["status"][]) => own.filter((task) => states.includes(task.status)).at(-1);
  const goal = (task: TaskProjection) =>
    jobGroup(projection, task) === groupId ? (task.goal.split("\n")[0] ?? "") : "Other work";
  const waiting = latest("needs_you");
  if (waiting) return { line: goal(waiting), tone: "amber" };
  const busy = latest("working", "preparing");
  if (busy) return { line: goal(busy), tone: "blue" };
  const chatting = projection.threads.some(
    (thread) => thread.threadId === buddy.chatThreadId && (thread.status === "working" || thread.status === "starting"),
  );
  if (chatting) return { line: "Answering in chat", tone: "blue" };
  const next = latest("queued");
  if (next) return { line: `Next: ${goal(next)}`, tone: "neutral" };
  return { line: "Free", tone: "green" };
}

/** The group's work still running: its live goals, and its open jobs that no goal owns. Stop all stops these. */
export function groupWork(
  projection: RuntimeProjection,
  groupId: string,
): { goals: GoalProjection[]; tasks: TaskProjection[] } {
  return {
    goals: (projection.goals ?? []).filter(
      (goal) => goal.groupId === groupId && (goal.status === "working" || goal.status === "needs_you"),
    ),
    tasks: (projection.tasks ?? []).filter(
      (task) => isOpenTask(task) && !task.origin.goalId && taskGroup(projection, task)?.groupId === groupId,
    ),
  };
}

/** Standup times offered, as cron lines in the desktop's local time. */
export const GROUP_STANDUPS: readonly { value: string; label: string }[] = [
  { value: "0 9 * * 1-5", label: "Weekdays at 9:00" },
  { value: "0 10 * * 1-5", label: "Weekdays at 10:00" },
  { value: "0 17 * * 1-5", label: "Weekdays at 17:00" },
  { value: "0 9 * * *", label: "Every day at 9:00" },
];

/** How many times another member checks a job before it reaches the person. */
export const GROUP_REVIEWS: readonly { value: number; label: string; description?: string }[] = [
  { value: 0, label: "Off", description: "Work comes straight to you" },
  { value: 1, label: "1 round", description: "Another member checks it once" },
  { value: 2, label: "2 rounds" },
  { value: 3, label: "3 rounds" },
];

/** Weekly limits offered, in US dollars. 0 is no limit. */
export const GROUP_BUDGETS: readonly number[] = [0, 5, 10, 25, 50, 100];
