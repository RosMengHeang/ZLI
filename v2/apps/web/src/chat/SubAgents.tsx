import type {
  ProviderDiscovery,
  ThreadActivityProjection,
  ThreadProjection,
  ThreadTurnProjection,
  WorktreeProjection,
} from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";

import { providerDisplayName } from "../agent/providers.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { type MatrixState, stepState, WorkingMatrix } from "../ui/WorkingMatrix.js";
import { liveStepLabel } from "./liveStatus.js";
import { type RoomHelper, runningStep } from "./room.js";
import { elapsedLabel } from "./WorkLog.js";

export type SubAgentStatus = "waiting" | "working" | "starting" | "done" | "failed" | "limited" | "stopped" | "login";

export function needsLogin(thread: ThreadProjection | undefined) {
  return (
    thread?.status === "failed" &&
    /\b(?:not logged in|sign in required|authentication required|please (?:sign|log) in|login required)\b/iu.test(
      thread.errorMessage ?? "",
    )
  );
}

export type SubAgentItem = {
  originPromptId?: string | undefined;
  turnId?: string | undefined;
  taskId?: string;
  attempts?: ThreadProjection[];
  elapsedMs?: number;
  runningSince?: number | undefined;
  parentId?: string | undefined;
  parents?: string[];
  id: string;
  name: string;
  agent: string;
  provider: string;
  model?: string | undefined;
  accountId?: string | undefined;
  accountLabel?: string | undefined;
  status: SubAgentStatus;
  /** The kind of step a chat is on, when it reports one. */
  step?: ThreadActivityProjection["kind"];
  detail: string;
  native?: boolean;
  prompt?: string | undefined;
  report?: string | undefined;
  terminal?: boolean | undefined;
  startedAt: number;
  finishedAt?: number | undefined;
  branch?: string | undefined;
};

const STATUS_RANK: Record<SubAgentStatus, number> = {
  login: 0,
  limited: 0,
  stopped: 4,
  waiting: 0,
  working: 1,
  starting: 2,
  failed: 3,
  done: 4,
};

export const isActive = (status: SubAgentStatus) =>
  status === "waiting" || status === "working" || status === "starting";

function parseTime(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function firstLine(text: string | undefined): string | undefined {
  const line = text
    ?.split(/\r?\n/u)
    .map((part) => part.trim())
    .find(Boolean);
  return line;
}

function doneSummary(activities: readonly ThreadActivityProjection[]): string {
  if (activities.length === 0) return "Done";
  const edited = new Set<string>();
  const read = new Set<string>();
  let commands = 0;
  for (const activity of activities) {
    if (activity.kind === "file-edit") {
      if (activity.files?.length) for (const f of activity.files) edited.add(f);
      else edited.add(activity.activityId);
    } else if (activity.kind === "file-read") {
      if (activity.files?.length) for (const f of activity.files) read.add(f);
      else read.add(activity.activityId);
    } else if (activity.kind === "command") {
      commands += 1;
    }
  }
  const parts: string[] = [];
  if (edited.size > 0) parts.push(`${edited.size} ${edited.size === 1 ? "file" : "files"} edited`);
  else if (read.size > 0) parts.push(`${read.size} ${read.size === 1 ? "file" : "files"} reviewed`);
  if (commands > 0) parts.push(`${commands} ${commands === 1 ? "command" : "commands"}`);
  if (parts.length > 0) return `Done · ${parts.join(", ")}`;
  const last = activities.at(-1);
  return last ? `Done · ${liveStepLabel(last)}` : "Done";
}

function normalizeThreadStatus(status: string): SubAgentStatus {
  if (status === "stopped") return "stopped";
  if (status === "waiting") return "waiting";
  if (status === "working") return "working";
  if (status === "starting") return "starting";
  if (status === "failed") return "failed";
  return "done";
}

function normalizeTerminalStatus(status: string): SubAgentStatus {
  if (status === "running") return "working";
  if (status === "starting") return "starting";
  if (status === "failed") return "failed";
  return "done";
}

export function buildSubAgents(input: {
  turns?: readonly ThreadTurnProjection[];
  nativeActivities?: readonly ThreadActivityProjection[];
  threads?: readonly ThreadProjection[];
  helpers: readonly RoomHelper[];
  activities: readonly ThreadActivityProjection[];
  providers: readonly ProviderDiscovery[] | undefined;
  worktrees: readonly WorktreeProjection[];
  hostWorktreeId: string;
  seenAt: Map<string, number>;
  accountLabels?: ReadonlyMap<string, string> | undefined;
}): SubAgentItem[] {
  const { helpers, activities, providers, worktrees, hostWorktreeId, seenAt, accountLabels } = input;
  const now = Date.now();
  const branchOf = (worktreeId: string): string | undefined => {
    if (worktreeId === hostWorktreeId) return undefined;
    return worktrees.find((entry) => entry.worktreeId === worktreeId)?.branch;
  };
  const attempts = new Map<string, ThreadProjection[]>();
  const latest = new Map<string, string>();
  for (const helper of helpers) {
    if (helper.kind !== "chat") continue;
    const chain = [helper.thread];
    const seen = new Set([helper.id]);
    let earlier = helper.thread.continues;
    while (earlier && !seen.has(earlier)) {
      const previous = input.threads?.find((entry) => entry.threadId === earlier);
      if (!previous || previous.sessionId !== helper.thread.sessionId) break;
      seen.add(previous.threadId);
      chain.unshift(previous);
      earlier = previous.continues;
    }
    attempts.set(helper.id, chain);
    for (const previous of chain.slice(0, -1)) {
      const current = latest.get(previous.threadId);
      if (!current || chain.some((entry) => entry.threadId === current)) latest.set(previous.threadId, helper.id);
    }
  }
  const items: SubAgentItem[] = helpers
    .filter((helper) => !latest.has(helper.id))
    .map((helper) => {
      if (helper.kind === "chat") {
        const { thread } = helper;
        const chain = attempts.get(helper.id) ?? [thread];
        const first = chain[0] ?? thread;
        const status = thread.usageLimit
          ? "limited"
          : needsLogin(thread)
            ? "login"
            : normalizeThreadStatus(thread.status);
        const ownActivities = activities.filter((entry) => entry.threadId === thread.threadId);
        const step = status === "working" ? runningStep(ownActivities) : undefined;
        const agent = providerDisplayName(thread.provider, providers);
        const name = first.name ?? thread.name ?? first.chatTitle ?? thread.chatTitle ?? agent;
        const created = parseTime(first.createdAt);
        let startedAt = created ?? seenAt.get(thread.threadId);
        if (startedAt === undefined) {
          startedAt = now;
          seenAt.set(thread.threadId, startedAt);
        }
        const ticking = status === "working" || status === "starting";
        const finishedAt = ticking ? undefined : (parseTime(thread.updatedAt) ?? startedAt);
        let detail: string;
        if (status === "limited") detail = "Limit reached";
        else if (status === "login") detail = "Sign in required";
        else if (status === "stopped") detail = "Stopped";
        else if (status === "waiting") detail = "Needs your input";
        else if (status === "starting") detail = "Starting";
        else if (status === "failed") detail = firstLine(thread.errorMessage) ?? "Failed";
        else if (status === "working") detail = step ? liveStepLabel(step) : "Thinking";
        else detail = doneSummary(ownActivities);
        const turns = input.turns?.filter((turn) => chain.some((entry) => entry.threadId === turn.threadId)) ?? [];
        const runningSince = turns.findLast(
          (turn) => !turn.completedAt && turn.threadId === thread.threadId,
        )?.startedAt;
        const elapsedMs = turns.reduce(
          (total, turn) =>
            total + (turn.completedAt ? Math.max(0, Date.parse(turn.completedAt) - Date.parse(turn.startedAt)) : 0),
          0,
        );
        return {
          id: thread.threadId,
          taskId: first.threadId,
          attempts: chain,
          originPromptId: first.originPromptId ?? thread.originPromptId,
          ...(turns.length ? { elapsedMs, runningSince: ticking ? parseTime(runningSince) : undefined } : {}),
          parentId: first.startedBy ?? thread.startedBy,
          name,
          agent,
          provider: thread.provider,
          model: thread.model,
          accountId: thread.accountId,
          accountLabel: thread.accountId ? accountLabels?.get(thread.accountId) : undefined,
          status,
          ...(step ? { step: step.kind } : {}),
          detail,
          startedAt,
          finishedAt,
          branch: branchOf(thread.worktreeId),
        };
      }
      const { terminal } = helper;
      const provider = terminal.agent?.provider ?? "";
      const agent = provider ? providerDisplayName(provider, providers) : "Terminal";
      const name = terminal.name ?? agent;
      const status = normalizeTerminalStatus(terminal.status);
      let startedAt = parseTime(terminal.createdAt) ?? seenAt.get(terminal.terminalId);
      if (startedAt === undefined) {
        startedAt = now;
        seenAt.set(terminal.terminalId, startedAt);
      }
      const finishedAt = isActive(status) ? undefined : (parseTime(terminal.updatedAt) ?? startedAt);
      const detail =
        status === "starting"
          ? "Starting terminal"
          : status === "working"
            ? "Working in terminal"
            : status === "failed"
              ? "Terminal failed"
              : "Finished";
      const accountId = terminal.agent?.accountId;
      return {
        id: terminal.terminalId,
        originPromptId: terminal.originPromptId,
        parentId: terminal.startedBy,
        name,
        agent,
        provider,
        model: terminal.agent?.model,
        accountId,
        accountLabel: accountId ? accountLabels?.get(accountId) : undefined,
        status,
        detail,
        terminal: true,
        startedAt,
        finishedAt,
        branch: branchOf(terminal.worktreeId),
      };
    });
  for (const activity of input.nativeActivities ?? []) {
    if (!activity.subAgent) continue;
    const startedAt = parseTime(activity.startedAt) ?? seenAt.get(activity.activityId) ?? now;
    if (!activity.startedAt) seenAt.set(activity.activityId, startedAt);
    const owner = input.threads?.find((entry) => entry.threadId === activity.threadId);
    if (!owner) continue;
    const provider = owner.provider;
    const stopped = activity.status === "running" && (owner.status === "stopped" || owner.status === "failed");
    const running = activity.status === "running" && !stopped;
    const failed = stopped || activity.status === "failed";
    const recovery = items.find(
      (item) =>
        item.attempts?.[0]?.nativeTaskId === activity.activityId && item.attempts[0].startedBy === owner.threadId,
    );
    if (recovery) {
      recovery.taskId = activity.activityId;
      recovery.name = activity.subAgent;
      recovery.originPromptId = activity.originPromptId;
      recovery.turnId = activity.turnId;
      const duration = Math.max(0, (parseTime(activity.completedAt) ?? startedAt) - startedAt);
      if (recovery.elapsedMs === undefined) {
        recovery.elapsedMs = Math.max(0, (recovery.finishedAt ?? recovery.startedAt) - recovery.startedAt);
        if (!recovery.finishedAt) recovery.runningSince = recovery.startedAt;
      }
      recovery.elapsedMs += duration;
      recovery.startedAt = startedAt;
      continue;
    }
    items.push({
      id: activity.activityId,
      originPromptId: activity.originPromptId,
      turnId: activity.turnId,
      accountId: owner.accountId,
      model: activity.input?.find((field) => field.key === "model" && field.value !== "inherit")?.value ?? owner.model,
      accountLabel: owner.accountId ? accountLabels?.get(owner.accountId) : undefined,
      parentId: activity.threadId,
      native: true,
      prompt: activity.input?.find((field) => field.key === "prompt")?.value,
      name: activity.subAgent,
      agent: providerDisplayName(provider, providers),
      provider,
      startedAt,
      finishedAt: running ? undefined : (parseTime(activity.completedAt ?? owner.updatedAt) ?? startedAt),
      status: running ? "working" : stopped || activity.detail === "Stopped" ? "stopped" : failed ? "failed" : "done",
      detail: running
        ? (firstLine(activity.detail) ?? "Working")
        : stopped || activity.detail === "Stopped"
          ? "Stopped"
          : failed
            ? "Failed"
            : "Done",
      report: activity.status === "running" ? undefined : activity.detail,
    });
  }
  items.sort((left, right) => {
    const rank = STATUS_RANK[left.status] - STATUS_RANK[right.status];
    if (rank !== 0) return rank;
    return right.startedAt - left.startedAt;
  });
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string, SubAgentItem[]>();
  for (const item of items) {
    if (item.parentId) item.parentId = latest.get(item.parentId) ?? item.parentId;
    const parent = item.parentId && ids.has(item.parentId) ? item.parentId : "";
    const siblings = children.get(parent) ?? [];
    siblings.push(item);
    children.set(parent, siblings);
  }
  const tree: SubAgentItem[] = [];
  const visit = (id: string, parents: string[]) => {
    for (const item of children.get(id) ?? []) {
      tree.push(parents.length ? { ...item, parents } : item);
      visit(item.id, [...parents, item.name]);
    }
  };
  visit("", []);
  return tree.length === items.length ? tree : items;
}

export function summarizeSubAgents(items: readonly SubAgentItem[]) {
  let waiting = 0;
  let working = 0;
  let done = 0;
  let failed = 0;
  for (const item of items) {
    if (item.status === "waiting" || item.status === "limited" || item.status === "login") waiting += 1;
    else if (item.status === "working" || item.status === "starting") working += 1;
    else if (item.status === "failed" || item.status === "stopped") failed += 1;
    else done += 1;
  }
  const active = waiting + working;
  const parts: string[] = [];
  if (waiting > 0) parts.push(`${waiting} waiting`);
  if (working > 0) parts.push(`${working} running`);
  if (done > 0) parts.push(`${done} done`);
  if (failed > 0) parts.push(`${failed} failed`);
  return {
    total: items.length,
    active,
    waiting,
    working,
    done,
    failed,
    summary: parts.join(" · "),
  };
}

function useLiveClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

const statusStates: Record<Exclude<SubAgentStatus, "working">, MatrixState> = {
  starting: "starting",
  waiting: "waiting",
  limited: "waiting",
  login: "waiting",
  done: "done",
  failed: "failed",
  stopped: "stopped",
};

function StatusMark({ item }: { item: SubAgentItem }) {
  const working = item.step || item.detail !== "Thinking" ? stepState(item.step) : "thinking";
  return <WorkingMatrix state={item.status === "working" ? working : statusStates[item.status]} />;
}

const chatStatus: Record<SubAgentStatus, string> = {
  login: "Sign in required",
  limited: "Limit reached",
  stopped: "Stopped",
  starting: "Working",
  working: "Working",
  done: "Done",
  waiting: "Needs input",
  failed: "Failed",
};

function SubAgentRow({
  item,
  history,
  now,
  onOpen,
  onStop,
}: {
  item: SubAgentItem;
  history: boolean;
  now: number;
  onOpen?: ((id: string) => void) | undefined;
  onStop?: ((item: SubAgentItem) => void) | undefined;
}) {
  const elapsed =
    item.elapsedMs === undefined
      ? Math.max(0, (item.finishedAt ?? now) - item.startedAt)
      : item.elapsedMs + (item.runningSince === undefined ? 0 : Math.max(0, now - item.runningSince));
  const active = isActive(item.status);
  const metaTitle = [...(item.parents ?? []), item.name, item.agent, item.model, item.accountLabel]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className={`sub-agent-row is-${item.status}`}>
      <button
        type="button"
        className="sub-agent-open"
        disabled={!onOpen}
        aria-label={`Open ${item.name}`}
        onClick={() => onOpen?.(item.id)}
      >
        {history ? <StatusMark item={item} /> : null}
        {item.provider ? (
          <ProviderMark provider={item.provider} size={13} className="sub-agent-logo" />
        ) : (
          <Icon name="terminal" size={12} className="sub-agent-logo" />
        )}
        <span className="sub-agent-name" title={metaTitle}>
          {history && item.parents?.length ? `${item.parents.at(-1)} / ` : null}
          {item.name}
        </span>
        {history ? (
          <>
            {item.attempts && item.attempts.length > 1 ? (
              <span
                className="sub-agent-account"
                title={item.attempts
                  .map(
                    (attempt, index) =>
                      `${index + 1}. ${attempt.provider} · ${attempt.model ?? "Default"} · ${attempt.usageLimit ? "Limit reached" : attempt.status}`,
                  )
                  .join("\n")}
              >
                {item.attempts.length} attempts
              </span>
            ) : null}
            {item.accountLabel ? <span className="sub-agent-account">{item.accountLabel}</span> : null}
            {item.branch ? <code className="sub-agent-branch">{item.branch}</code> : null}
            <span
              className={`sub-agent-detail${item.status === "working" && item.detail === "Thinking" ? " shimmer-text" : ""}`}
              title={item.detail}
            >
              {item.detail}
            </span>
          </>
        ) : (
          <span className="sub-agent-detail">{chatStatus[item.status]}</span>
        )}
        <span className="sub-agent-time">{elapsedLabel(elapsed)}</span>
      </button>
      {active && !item.native && onStop ? (
        <IconButton
          icon="square"
          {...(history ? {} : { tone: "danger" as const })}
          size="xs"
          iconSize={10}
          className="sub-agent-stop"
          label={`Stop ${item.name}`}
          tooltip={`Stop ${item.name}`}
          onClick={() => onStop(item)}
        />
      ) : null}
    </li>
  );
}

export function NativeTaskView({
  item,
  onBack,
  onRecover,
}: {
  item: SubAgentItem;
  onBack(): void;
  onRecover?: (() => Promise<string | undefined>) | undefined;
}) {
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <section className="chat-log native-task" aria-label={item.name}>
      <div className="chat-column">
        <div className="native-task-head">
          <Button variant="ghost" size="sm" onClick={onBack}>
            Back to chat
          </Button>
          <span>Read only</span>
        </div>
        <div className="chat-message chat-message-user">
          <p>{item.prompt || item.name}</p>
        </div>
        <div className="chat-message chat-message-assistant">
          <div className="chat-message-label">
            <StatusMark item={item} />
            {item.agent} · {item.detail}
          </div>
          {item.report ? <p>{item.report}</p> : null}
          {onRecover ? (
            confirm ? (
              <>
                <p>
                  Start a new read-only chat with {item.agent} (
                  {item.accountLabel ?? (item.accountId ? "same saved account" : "default account")}) on this worktree?
                  It uses credits to review the available task and output. This does not resume the original process.
                </p>
                <Button
                  size="sm"
                  disabled={pending}
                  onClick={async () => {
                    setPending(true);
                    const failure = await onRecover();
                    if (failure) {
                      setError(failure);
                      setPending(false);
                    }
                  }}
                >
                  Start read-only review
                </Button>
                <Button variant="ghost" size="sm" disabled={pending} onClick={() => setConfirm(false)}>
                  Cancel
                </Button>
                {error ? <p role="alert">{error}</p> : null}
              </>
            ) : (
              <Button size="sm" onClick={() => setConfirm(true)}>
                Continue as ZLI agent
              </Button>
            )
          ) : null}
        </div>
      </div>
    </section>
  );
}

const PREVIEW_ROWS = 3;

export function SubAgentsCard({
  items,
  onOpen,
  onStop,
  history = false,
  onResumeAtReset,
}: {
  items: readonly SubAgentItem[];
  onOpen?: ((id: string) => void) | undefined;
  onStop?: ((item: SubAgentItem) => void) | undefined;
  history?: boolean;
  onResumeAtReset?: ((items: readonly SubAgentItem[]) => void) | undefined;
}) {
  const stats = useMemo(() => summarizeSubAgents(items), [items]);
  const active = stats.active > 0;
  const [open, setOpen] = useState(history || active);
  const [all, setAll] = useState(false);
  const [previousActive, setPreviousActive] = useState(active);
  const now = useLiveClock(stats.working > 0 && open);
  if (previousActive !== active) {
    setPreviousActive(active);
    if (!history) setOpen(active);
    setAll(false);
  }
  if (!items.length) return null;

  const status = stats.waiting ? "waiting" : stats.working ? "working" : stats.failed ? "failed" : "done";
  const ordered = [...items].sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]);
  const extra = items.length - PREVIEW_ROWS;
  const limited = history ? items.filter((item) => item.status === "limited") : [];
  const resetGroups = new Map<string, SubAgentItem[]>();
  for (const item of limited) {
    const attempt = item.attempts?.at(-1);
    if (!attempt?.providerSessionId || attempt.stopRequested) continue;
    const limit = attempt.usageLimit;
    if (!limit?.resetsAt || limit.autoResume || !(Date.parse(limit.resetsAt) > Date.now())) continue;
    const key = JSON.stringify([item.provider, item.accountId]);
    resetGroups.set(key, [...(resetGroups.get(key) ?? []), item]);
  }
  return (
    <section
      className={`sub-agents-card is-${status}${history ? " zli-block is-history" : ""}`}
      aria-label="Sub-agents"
    >
      <div className="sub-agents-head">
        <button
          type="button"
          className="sub-agents-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
            setAll(false);
          }}
        >
          <Icon name="bot" size={14} className="sub-agents-icon" />
          <span className="sub-agents-title">
            {items.length} {items.length === 1 ? "sub-agent" : "sub-agents"}
          </span>
          <Icon name="chevronDown" size={12} className="sub-agents-chevron" />
        </button>
      </div>
      {open ? (
        <>
          <ul className="sub-agents-list">
            {(all ? ordered : ordered.slice(0, PREVIEW_ROWS)).map((item) => (
              <SubAgentRow
                key={item.taskId ?? item.id}
                item={item}
                history={history}
                now={now}
                onOpen={onOpen}
                onStop={onStop}
              />
            ))}
          </ul>
          {limited.some((blocked) =>
            items.some(
              (item) =>
                isActive(item.status) && item.provider === blocked.provider && item.accountId === blocked.accountId,
            ),
          ) ? (
            <span className="sub-agent-detail">Another agent on this account hit a limit. Running work continues.</span>
          ) : null}
          {onResumeAtReset
            ? [...resetGroups].map(([key, group]) => {
                const first = group[0];
                return first && group.length > 1 && (!first.accountId || first.accountLabel) ? (
                  <Button key={key} variant="ghost" size="xs" onClick={() => onResumeAtReset(group)}>
                    Resume {group.length} at reset · {first.agent} ({first.accountLabel ?? "default"})
                  </Button>
                ) : null;
              })
            : null}
          {extra > 0 ? (
            <Button
              variant="ghost"
              size="xs"
              className="sub-agents-more"
              aria-expanded={all}
              onClick={() => setAll(!all)}
            >
              {all ? "Show less" : `Show ${extra} more`}
            </Button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
