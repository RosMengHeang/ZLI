import type { ProviderDiscovery, ThreadActivityProjection, WorktreeProjection } from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";

import { providerDisplayName } from "../agent/providers.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { liveStepLabel } from "./liveStatus.js";
import { type RoomHelper, runningStep } from "./room.js";
import { elapsedLabel } from "./WorkLog.js";

export type SubAgentStatus = "waiting" | "working" | "starting" | "done" | "failed";

export type SubAgentItem = {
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
  detail: string;
  terminal?: boolean | undefined;
  startedAt: number;
  finishedAt?: number | undefined;
  branch?: string | undefined;
};

type Filter = "all" | "active" | "done";

const STATUS_RANK: Record<SubAgentStatus, number> = {
  waiting: 0,
  working: 1,
  starting: 2,
  failed: 3,
  done: 4,
};

const isActive = (status: SubAgentStatus) => status === "waiting" || status === "working" || status === "starting";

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
  const items: SubAgentItem[] = helpers.map((helper) => {
    if (helper.kind === "chat") {
      const { thread } = helper;
      const status = normalizeThreadStatus(thread.status);
      const ownActivities = activities.filter((entry) => entry.threadId === thread.threadId);
      const step = status === "working" ? runningStep(ownActivities) : undefined;
      const agent = providerDisplayName(thread.provider, providers);
      const name = thread.name ?? agent;
      const created = parseTime(thread.createdAt);
      let startedAt = created ?? seenAt.get(thread.threadId);
      if (startedAt === undefined) {
        startedAt = now;
        seenAt.set(thread.threadId, startedAt);
      }
      const finishedAt = isActive(status) ? undefined : (parseTime(thread.updatedAt) ?? startedAt);
      let detail: string;
      if (status === "waiting") detail = "Needs your input";
      else if (status === "starting") detail = "Starting";
      else if (status === "failed") detail = firstLine(thread.errorMessage) ?? "Failed";
      else if (status === "working") detail = step ? liveStepLabel(step) : "Thinking";
      else detail = doneSummary(ownActivities);
      return {
        id: thread.threadId,
        parentId: thread.startedBy,
        name,
        agent,
        provider: thread.provider,
        model: thread.model,
        accountId: thread.accountId,
        accountLabel: thread.accountId ? accountLabels?.get(thread.accountId) : undefined,
        status,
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
  items.sort((left, right) => {
    const rank = STATUS_RANK[left.status] - STATUS_RANK[right.status];
    if (rank !== 0) return rank;
    return right.startedAt - left.startedAt;
  });
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string, SubAgentItem[]>();
  for (const item of items) {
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
    if (item.status === "waiting") waiting += 1;
    else if (item.status === "working" || item.status === "starting") working += 1;
    else if (item.status === "failed") failed += 1;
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

function StatusMark({ status }: { status: SubAgentStatus }) {
  if (status === "done") return <Icon name="check" size={12} className="sub-agent-mark is-done" />;
  if (status === "failed") return <Icon name="x" size={12} className="sub-agent-mark is-failed" />;
  if (status === "waiting") return <span className="sub-agent-dot is-waiting" aria-hidden="true" />;
  return <span className="sub-agent-dot is-working" aria-hidden="true" />;
}

function SubAgentRow({
  item,
  now,
  onOpen,
  onStop,
  compact = false,
}: {
  item: SubAgentItem;
  now: number;
  onOpen?: ((id: string) => void) | undefined;
  onStop?: ((item: SubAgentItem) => void) | undefined;
  compact?: boolean;
}) {
  const elapsed = Math.max(0, (item.finishedAt ?? now) - item.startedAt);
  const active = isActive(item.status);
  const metaTitle = [...(item.parents ?? []), item.name, item.agent, item.model, item.accountLabel]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className={`sub-agent-row is-${item.status}${compact ? " is-compact" : ""}`}>
      <StatusMark status={item.status} />
      {item.provider ? (
        <ProviderMark provider={item.provider} size={13} className="sub-agent-logo" />
      ) : (
        <Icon name="terminal" size={12} className="sub-agent-logo" />
      )}
      <span className="sub-agent-name" title={metaTitle}>
        {item.parents?.length ? `${item.parents.at(-1)} / ` : null}
        {item.name}
      </span>
      {item.accountLabel ? <span className="sub-agent-account">{item.accountLabel}</span> : null}
      {item.branch ? <code className="sub-agent-branch">{item.branch}</code> : null}
      <span
        className={`sub-agent-detail${item.status === "working" && item.detail === "Thinking" ? " shimmer-text" : ""}`}
        title={item.detail}
      >
        {item.detail}
      </span>
      <span className="sub-agent-time">{elapsedLabel(elapsed)}</span>
      {onOpen ? (
        <Button variant="ghost" size="xs" className="sub-agent-open" onClick={() => onOpen(item.id)}>
          Open
        </Button>
      ) : null}
      {active && onStop ? (
        <IconButton
          icon="square"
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

/**
 * Grouped, collapsible card inside the chat stream for all sub-agents spawned by this chat.
 * Scales cleanly from 1 to 20+ parallel sub-agents with status sorting and a capped scroll area.
 */
export function SubAgentsCard({
  items,
  onOpen,
  onStop,
}: {
  items: readonly SubAgentItem[];
  onOpen?: ((id: string) => void) | undefined;
  onStop?: ((item: SubAgentItem) => void) | undefined;
}) {
  const stats = useMemo(() => summarizeSubAgents(items), [items]);
  const [open, setOpen] = useState(true);
  const [filter, setFilter] = useState<Filter>("all");
  const now = useLiveClock(stats.active > 0);

  if (items.length === 0) return null;

  const showFilters = items.length >= 6 && stats.active > 0 && stats.done + stats.failed > 0;
  const activeFilter: Filter = showFilters ? filter : "all";
  const visible =
    activeFilter === "active"
      ? items.filter((item) => isActive(item.status))
      : activeFilter === "done"
        ? items.filter((item) => !isActive(item.status))
        : items;

  const headStatus: SubAgentStatus =
    stats.waiting > 0 ? "waiting" : stats.working > 0 ? "working" : stats.failed > 0 ? "failed" : "done";

  return (
    <section className={`sub-agents-card is-${headStatus}`} aria-label="Sub-agents">
      <div className="sub-agents-head">
        <button
          type="button"
          className="sub-agents-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <StatusMark status={headStatus} />
          <span className="sub-agents-title">{items.length === 1 ? "Sub-agent" : "Sub-agents"}</span>
          {stats.summary ? <span className="sub-agents-pill">{stats.summary}</span> : null}
          <span className="sub-agents-spacer" />
          {items.length > 1 ? <span className="sub-agents-total">{items.length} total</span> : null}
          <Icon name="chevronDown" size={12} className="sub-agents-chevron" />
        </button>
      </div>
      {open ? (
        <>
          {showFilters ? (
            <div className="sub-agents-filters" role="tablist" aria-label="Filter sub-agents">
              <button
                type="button"
                role="tab"
                aria-selected={activeFilter === "all"}
                className={`sub-agents-filter${activeFilter === "all" ? " is-on" : ""}`}
                onClick={() => setFilter("all")}
              >
                All {stats.total}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeFilter === "active"}
                className={`sub-agents-filter${activeFilter === "active" ? " is-on" : ""}`}
                onClick={() => setFilter("active")}
              >
                Running {stats.active}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeFilter === "done"}
                className={`sub-agents-filter${activeFilter === "done" ? " is-on" : ""}`}
                onClick={() => setFilter("done")}
              >
                Done {stats.done + stats.failed}
              </button>
            </div>
          ) : null}
          <ul className="sub-agents-list">
            {visible.map((item) => (
              <SubAgentRow key={item.id} item={item} now={now} onOpen={onOpen} onStop={onStop} />
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

/**
 * Collapsible live-status tray docked above the composer while sub-agents are working.
 * Starts collapsed to one line so it stays out of the way, and disappears once all finish.
 */
export function SubAgentsTray({
  items,
  onOpen,
  onStop,
  onStopAll,
}: {
  items: readonly SubAgentItem[];
  onOpen?: ((id: string) => void) | undefined;
  onStop?: ((item: SubAgentItem) => void) | undefined;
  onStopAll?: (() => void) | undefined;
}) {
  const stats = useMemo(() => summarizeSubAgents(items), [items]);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const now = useLiveClock(stats.active > 0);

  useEffect(() => {
    if (stats.active === 0) setOpen(false);
  }, [stats.active]);

  if (stats.active === 0) return null;

  const lead = items.find((item) => isActive(item.status));
  const heading =
    stats.waiting > 0 && stats.working === 0
      ? stats.waiting === 1
        ? "1 sub-agent needs you"
        : `${stats.waiting} sub-agents need you`
      : stats.total === 1
        ? "1 sub-agent working"
        : stats.active === stats.total
          ? `${stats.active} sub-agents working`
          : `${stats.active} of ${stats.total} sub-agents working`;

  const showFilters = stats.total >= 4 && stats.done + stats.failed > 0;
  const activeFilter: Filter = showFilters ? filter : "all";
  const visible =
    activeFilter === "active"
      ? items.filter((item) => isActive(item.status))
      : activeFilter === "done"
        ? items.filter((item) => !isActive(item.status))
        : items;

  return (
    <section className="sub-agents-tray" aria-label="Active sub-agents">
      <div className="tray-head sub-agents-tray-head">
        <button
          type="button"
          className="plan-card-toggle sub-agents-tray-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {stats.waiting > 0 ? (
            <span className="sub-agent-dot is-waiting" aria-hidden="true" />
          ) : (
            <span className="sub-agents-ring" aria-hidden="true" />
          )}
          <span className="tray-title">{heading}</span>
          {!open && lead ? (
            <span className="tray-meta">
              {lead.name}: {lead.detail}
            </span>
          ) : (
            <span className="tray-meta" />
          )}
          <Icon name="chevronDown" size={12} className="plan-card-chevron" />
        </button>
        {onStopAll ? (
          <Button variant="ghost" size="xs" className="sub-agents-stop-all" onClick={onStopAll}>
            {stats.active === 1 ? "Stop" : "Stop all"}
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="sub-agents-tray-body">
          {showFilters ? (
            <div className="sub-agents-filters" role="tablist" aria-label="Filter active sub-agents">
              <button
                type="button"
                role="tab"
                aria-selected={activeFilter === "all"}
                className={`sub-agents-filter${activeFilter === "all" ? " is-on" : ""}`}
                onClick={() => setFilter("all")}
              >
                All {stats.total}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeFilter === "active"}
                className={`sub-agents-filter${activeFilter === "active" ? " is-on" : ""}`}
                onClick={() => setFilter("active")}
              >
                Running {stats.active}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeFilter === "done"}
                className={`sub-agents-filter${activeFilter === "done" ? " is-on" : ""}`}
                onClick={() => setFilter("done")}
              >
                Done {stats.done + stats.failed}
              </button>
            </div>
          ) : null}
          <ul className="sub-agents-list is-tray">
            {visible.map((item) => (
              <SubAgentRow key={item.id} item={item} now={now} onOpen={onOpen} onStop={onStop} compact />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
