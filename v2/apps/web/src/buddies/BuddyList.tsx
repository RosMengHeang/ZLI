import {
  type BuddyProjection,
  groupMembers,
  groupsOf,
  needsYou,
  openQuestion,
  type RuntimeProjection,
  type TaskProjection,
  teamsOf,
} from "@zli-v2/contracts";
import { type MouseEvent, useState } from "react";
import { ConfirmDialog } from "../review/ConfirmDialog.js";
import { relativeTime } from "../sessions/sessions.js";

import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { Menu, type MenuRequest } from "../ui/Menu.js";
import { buddyStatus, buddyStyle, statusMood, TeamSettingsDialog } from "./BuddiesPane.js";
import { BoardLine } from "./ChatBoard.js";
import { ConnectedAppsDialog } from "./ConnectedAppsDialog.js";
import { GroupMark } from "./GroupMark.js";
import { GroupDialog, groupPageId, groupStatus, memberLine } from "./Groups.js";
import { NewBuddyDialog } from "./NewBuddyDialog.js";
import { teamPageId, teamStatus } from "./TeamView.js";
import { moveBuddy } from "./team.js";
import type { Run } from "./useRun.js";

/** What a buddy that needs the person is asking, in one line. */
function askLine(task: TaskProjection): string {
  return openQuestion(task)?.text ?? task.needs?.text ?? "Needs you";
}

/**
 * The team as a list beside the open chat, like contacts in a messenger: the person's groups first, then every
 * buddy in the order the person set, with its face, status, last line and time.
 */
export function BuddyList({
  projection,
  team,
  selectedId,
  run,
  onSelect,
}: {
  projection: RuntimeProjection;
  team: readonly BuddyProjection[];
  selectedId: string | undefined;
  run: Run;
  onSelect(buddyId: string | undefined): void;
}) {
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [grouping, setGrouping] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [dragged, setDragged] = useState<string>();
  const [menu, setMenu] = useState<MenuRequest>();
  const [removing, setRemoving] = useState<BuddyProjection>();
  const [busy, setBusy] = useState(false);
  /** Right-click, Shift+F10 or the Menu key on a row. With no pointer position, the menu opens under the row. */
  const openMenu = (event: MouseEvent<HTMLElement>, buddy: BuddyProjection) => {
    event.preventDefault();
    const row = event.currentTarget.getBoundingClientRect();
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    // The same reorder as dragging, for keyboard and screen reader use.
    const up = moveBuddy(team, buddy.buddyId, -1);
    const down = moveBuddy(team, buddy.buddyId, 1);
    setMenu({
      x: fromKeyboard ? row.left : event.clientX,
      y: fromKeyboard ? row.bottom : event.clientY,
      label: `${buddy.name} actions`,
      items: [
        { label: "Open chat", icon: "message", run: () => onSelect(buddy.buddyId) },
        ...(buddy.role === "primary"
          ? []
          : [
              {
                label: "Move up",
                disabled: !up,
                run: () => {
                  if (up) void run({ type: "buddy.reorder", buddyIds: up });
                },
              },
              {
                label: "Move down",
                disabled: !down,
                run: () => {
                  if (down) void run({ type: "buddy.reorder", buddyIds: down });
                },
              },
            ]),
        { separator: true },
        { label: `Remove ${buddy.name}`, icon: "trash", tone: "danger", run: () => setRemoving(buddy) },
      ],
    });
  };
  const remove = async (buddy: BuddyProjection) => {
    setBusy(true);
    const ok = await run({ type: "buddy.archive", buddyId: buddy.buddyId });
    setBusy(false);
    if (!ok) return;
    setRemoving(undefined);
    if (selectedId === buddy.buddyId) onSelect(undefined);
  };
  const waiting = needsYou(projection);
  const paused = projection.buddySettings?.paused ?? false;
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? team.filter((buddy) => `${buddy.name} ${buddy.title ?? ""}`.toLowerCase().includes(needle))
    : team;
  const primary = !needle ? shown.find((buddy) => buddy.role === "primary") : undefined;
  const mates = primary ? shown.filter((buddy) => buddy.buddyId !== primary.buddyId) : shown;
  const groups = groupsOf(projection);
  // Teams started before groups, or outside one, stay reachable while they run and for a while after.
  const loose = teamsOf(projection).filter((entry) => !entry.groupId);
  const isLive = (entry: (typeof loose)[number]) => entry.status === "working" || entry.status === "needs_you";
  const teams = [...loose.filter(isLive), ...loose.filter((entry) => !isLive(entry)).slice(0, 3)];
  const drop = (targetId: string) => {
    if (!dragged || dragged === targetId) return;
    const order = team.map((buddy) => buddy.buddyId);
    // Dragged down, it lands after the row it was dropped on; dragged up, before it.
    const movingDown = order.indexOf(dragged) < order.indexOf(targetId);
    const ids = order.filter((id) => id !== dragged);
    ids.splice(ids.indexOf(targetId) + (movingDown ? 1 : 0), 0, dragged);
    setDragged(undefined);
    void run({ type: "buddy.reorder", buddyIds: ids });
  };
  return (
    <nav className="buddy-list" aria-label="Team">
      <header className="buddy-list-head">
        <h2>Buddies</h2>
        <IconButton
          label="Team settings"
          tooltip="Team settings: pause, how Auto picks models, import"
          icon="settings"
          size="sm"
          onClick={() => setSettingsOpen(true)}
        />
        <IconButton label="Add a buddy" tooltip="Add a buddy" icon="plus" size="sm" onClick={() => setAdding(true)} />
      </header>
      {/* Paused says so where the team is listed, with the way back one click away. */}
      {paused ? (
        <div className="buddy-list-paused" role="status">
          <Icon name="pause" size={14} />
          <span title="Nothing new starts until you resume">Buddies are paused</span>
          <Button size="xs" onClick={() => void run({ type: "buddies.resume" })}>
            Resume
          </Button>
        </div>
      ) : null}
      {team.length > 4 ? (
        <label className="buddy-list-find">
          <Icon name="search" size={14} />
          <input
            type="search"
            placeholder="Find a buddy"
            aria-label="Find a buddy"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
      ) : null}
      <div className="buddy-list-scroll">
        {primary
          ? (() => {
              const status = buddyStatus(primary, projection);
              const mood = statusMood(status);
              const active = selectedId === primary.buddyId;
              const asks = waiting.filter((task) => task.buddyId === primary.buddyId);
              const ask = asks.find((task) => task.status === "needs_you");
              return (
                <div className="buddy-primary-wrap">
                  <button
                    type="button"
                    className={`buddy-list-row buddy-primary-card buddies-row-main is-${mood}${active ? " is-active" : ""}`}
                    style={buddyStyle(primary)}
                    aria-current={active ? "page" : undefined}
                    title={ask ? askLine(ask) : primary.name}
                    onClick={() => onSelect(primary.buddyId)}
                    onContextMenu={(event) => openMenu(event, primary)}
                  >
                    {status.tone ? (
                      <span className={`buddy-tile-dot ${status.tone}`} title={status.label} aria-hidden="true" />
                    ) : null}
                    <span className="buddy-primary-avatar">
                      <BuddyAvatar
                        buddy={primary.color}
                        look={lookOf(primary)}
                        image={primary.image}
                        size={56}
                        mood={mood}
                        name={primary.name}
                      />
                      <span className="buddy-primary-star" aria-hidden="true">
                        <Icon name="sparkle" size={10} />
                      </span>
                    </span>
                    <span className="buddy-primary-name buddies-row-name">
                      <span className="buddy-list-person">{primary.name}</span>
                    </span>
                    <BoardLine projection={projection} />
                    {primary.lastLine?.text ? <span className="sr-only">{primary.lastLine.text}</span> : null}
                    {status.tone === "is-warn" ? (
                      <span className="sr-only">
                        {status.label}
                        {asks.length > 1 ? ` · ${asks.length}` : ""}
                      </span>
                    ) : null}
                  </button>
                </div>
              );
            })()
          : null}

        <section className="buddy-list-section" aria-label="Everyone">
          <h3 className="buddy-list-heading buddy-label">
            Buddies {mates.length > 0 ? <span>· {mates.length}</span> : null}
          </h3>
          {mates.length > 0 ? (
            <ul className="buddy-list-items">
              {mates.map((buddy) => {
                const status = buddyStatus(buddy, projection);
                const mood = statusMood(status);
                const role = buddy.title && buddy.title !== buddy.name ? buddy.title : undefined;
                const active = selectedId === buddy.buddyId;
                const asks = waiting.filter((task) => task.buddyId === buddy.buddyId);
                const ask = asks.find((task) => task.status === "needs_you");
                const line = buddy.lastLine?.text ?? "Ready for a job";
                const at = buddy.lastLine?.at;
                return (
                  <li
                    key={buddy.buddyId}
                    className={`buddies-row${dragged === buddy.buddyId ? " is-dragging" : ""}`}
                    draggable={buddy.role !== "primary" && !needle}
                    onDragStart={() => setDragged(buddy.buddyId)}
                    onDragEnd={() => setDragged(undefined)}
                    onDragOver={(event) => {
                      if (dragged && buddy.role !== "primary") event.preventDefault();
                    }}
                    onDrop={() => drop(buddy.buddyId)}
                  >
                    <button
                      type="button"
                      className={`buddy-list-row buddies-row-main is-${mood}${active ? " is-active" : ""}`}
                      style={buddyStyle(buddy)}
                      aria-current={active ? "page" : undefined}
                      onClick={() => onSelect(buddy.buddyId)}
                      onContextMenu={(event) => openMenu(event, buddy)}
                    >
                      <span className="buddy-list-tile">
                        <BuddyAvatar
                          buddy={buddy.color}
                          look={lookOf(buddy)}
                          image={buddy.image}
                          size={34}
                          mood={mood}
                          name={buddy.name}
                        />
                      </span>
                      <span className="buddy-list-text">
                        <span className="buddy-list-name buddies-row-name">
                          <span className="buddy-list-person">{buddy.name}</span>
                          {role ? <span className="buddy-list-role">{role}</span> : null}
                          {status.tone === "is-warn" ? (
                            <span className="buddy-needs">
                              {status.label}
                              {asks.length > 1 ? ` · ${asks.length}` : ""}
                            </span>
                          ) : null}
                        </span>
                        <span className="buddy-list-line">
                          <span className="buddy-list-line-text">{line}</span>
                          {at ? <span className="buddy-list-time">{relativeTime(at)}</span> : null}
                        </span>
                        {ask ? <span className="buddy-list-line is-ask">{askLine(ask)}</span> : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {shown.length === 0 ? <p className="buddy-list-empty">No buddy by that name.</p> : null}
        </section>

        {!needle ? (
          <section className="buddy-list-section" aria-label="Groups">
            <h3 className="buddy-list-heading buddy-label">
              Groups {groups.length > 0 ? <span>· {groups.length}</span> : null}
            </h3>
            <ul className="buddy-list-items">
              {groups.map((group) => {
                const page = groupPageId(group.groupId);
                const members = groupMembers(projection, group);
                const status = groupStatus(projection, group);
                const active = selectedId === page;
                return (
                  <li key={group.groupId}>
                    <button
                      type="button"
                      className={`buddy-list-row buddies-row-main is-group${active ? " is-active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      title={memberLine(members)}
                      onClick={() => onSelect(page)}
                    >
                      <GroupMark members={members} leadId={group.leadId} projection={projection} />
                      <span className="buddy-list-text">
                        <span className="buddy-list-name buddies-row-name">
                          <span className="buddy-list-group-name">{group.name}</span>
                          {status.tone === "is-warn" ? <span className="buddy-needs">Needs you</span> : null}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <button
              type="button"
              className="buddy-list-row buddies-row-main is-new-group"
              onClick={() => setGrouping(true)}
            >
              <span className="group-mark is-new" aria-hidden="true">
                <Icon name="plus" size={16} />
              </span>
              <span>New group</span>
            </button>
          </section>
        ) : null}

        {!needle && teams.length > 0 ? (
          <section className="buddy-list-section" aria-label="Other work">
            <h3 className="buddy-list-heading buddy-label">
              Other work <span>· {teams.length}</span>
            </h3>
            {teams.map((entry) => {
              const page = teamPageId(entry.goalId);
              return (
                <button
                  key={entry.goalId}
                  type="button"
                  className={`buddy-list-row buddies-row-main is-team${selectedId === page ? " is-active" : ""}`}
                  aria-current={selectedId === page ? "page" : undefined}
                  onClick={() => onSelect(page)}
                >
                  <span className="buddy-list-board" aria-hidden="true">
                    <Icon name="board" size={16} />
                  </span>
                  <span className="buddy-list-text">
                    <span className="buddy-list-name buddies-row-name">{entry.text}</span>
                    <span className="buddy-list-line">{teamStatus(entry)}</span>
                  </span>
                </button>
              );
            })}
          </section>
        ) : null}
      </div>
      {/* Apps every buddy can use, at the foot of the list like a sidebar's settings. */}
      <footer className="buddy-list-foot">
        <button
          type="button"
          className="buddy-list-foot-btn"
          title="Connected apps: Gmail, Slack, GitHub and more"
          onClick={() => setAppsOpen(true)}
        >
          <Icon name="extensions" size={15} />
          <span>Connected apps</span>
          <Icon name="chevronRight" size={14} className="buddy-list-foot-go" />
        </button>
      </footer>
      {settingsOpen ? (
        <TeamSettingsDialog projection={projection} run={run} onClose={() => setSettingsOpen(false)} />
      ) : null}
      {appsOpen ? <ConnectedAppsDialog onClose={() => setAppsOpen(false)} /> : null}
      {menu ? <Menu request={menu} onClose={() => setMenu(undefined)} /> : null}
      {removing ? (
        <ConfirmDialog
          label={`Remove ${removing.name}`}
          title={`Remove ${removing.name}?`}
          detail={`${removing.name} leaves the team for good, with its chat and what it remembers. Jobs waiting in its queue are cancelled. This can't be undone.`}
          confirmLabel="Remove"
          busy={busy}
          onConfirm={() => void remove(removing)}
          onCancel={() => setRemoving(undefined)}
        />
      ) : null}
      {grouping ? (
        <GroupDialog
          projection={projection}
          onClose={() => setGrouping(false)}
          onSaved={(groupId) => {
            setGrouping(false);
            onSelect(groupPageId(groupId));
          }}
        />
      ) : null}
      {adding ? (
        <NewBuddyDialog
          projection={projection}
          onClose={() => setAdding(false)}
          onCreated={(buddyId) => {
            setAdding(false);
            onSelect(buddyId);
          }}
        />
      ) : null}
    </nav>
  );
}
