import { conversationRequests, jobGroup } from "@zli-v2/client-runtime";
import {
  type BuddyGroup,
  type BuddyProjection,
  buddiesInOrder,
  groupMembers,
  needsYou,
  type RuntimeProjection,
  type TaskProjection,
  workProjects,
} from "@zli-v2/contracts";
import { type CSSProperties, type FormEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { ConfirmDialog } from "../review/ConfirmDialog.js";
import { makeCommandId } from "../runtime/commandId.js";
import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { Button, IconButton } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Select } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { Segmented } from "../ui/Segmented.js";
import { buddyStatus, buddyStyle, statusMood } from "./BuddiesPane.js";
import { GroupChat, groupChatWaiting, groupWork } from "./GroupChat.js";
import { GroupSettings } from "./GroupSettings.js";
import { teamPageId, teamStatus } from "./TeamView.js";
import { type Run, useRun } from "./useRun.js";
import "./groups.css";

/** The page id of a group, as BuddiesPane and the sidebar pass it around. */
export function groupPageId(groupId: string): string {
  return `group:${groupId}`;
}

export function groupFromPageId(pageId: string | undefined): string | undefined {
  return pageId?.startsWith("group:") ? pageId.slice("group:".length) : undefined;
}

export type GroupStatus = { label: string; tone: "" | "is-working" | "is-warn" };

/** What a group is doing, in a word or two: waiting on the person, working, or idle. */
export function groupStatus(projection: RuntimeProjection, group: BuddyGroup): GroupStatus {
  const work = groupWork(projection, group.groupId);
  const asks =
    conversationRequests(projection, { groupId: group.groupId }).length +
    work.filter((entry) => entry.status === "needs_you").length +
    needsYou(projection).filter((task) => jobGroup(projection, task) === group.groupId).length;
  if (asks > 0) return { label: "Needs you", tone: "is-warn" };
  const working = work.filter((entry) => entry.status === "working").length;
  if (working > 0) return { label: working === 1 ? "Working" : `${working} working`, tone: "is-working" };
  if (groupChatWaiting(projection, group).length > 0) return { label: "Answering", tone: "is-working" };
  return { label: "Idle", tone: "" };
}

/** Faces a mark has room for; one more member than that and the last place counts the rest. */
const PLACES = 4;
/** A count needs a place this wide to read; in a smaller one a plain "+" says there are more. */
const COUNT_PLACE = 13;

/**
 * A group, drawn as one square tile with its members standing in it: one in the middle, two corner to corner, three
 * as a pyramid, four in a square, and past that three faces and "+N". The square never changes with the count, no
 * face covers another, and each face keeps its own mood.
 */
export function GroupMark({
  members,
  projection,
  size = 42,
}: {
  members: readonly BuddyProjection[];
  /** Given, each face moves with what that member is doing. */
  projection?: RuntimeProjection;
  size?: number;
}) {
  // Whole pixels, so the pixel bodies stay sharp. What rounding leaves over goes to the gap.
  const edge = Math.max(1, Math.floor(size * 0.08));
  const inner = size - 2 * edge;
  const place = Math.floor((inner - Math.max(1, Math.round(size * 0.05))) / 2);
  const shown = members.length > PLACES ? members.slice(0, PLACES - 1) : members;
  const more = members.length - shown.length;
  // Alone, a face takes the middle. Two stand corner to corner, where round corners leave each a little more room.
  const face =
    members.length === 1
      ? 2 * Math.round(size * 0.36)
      : members.length === 2
        ? Math.max(place, Math.floor(inner * 0.53))
        : place;
  return (
    <span
      className={`group-mark is-${Math.min(members.length, PLACES)}`}
      style={
        {
          "--mark": `${size}px`,
          "--place": `${place}px`,
          "--gap": `${inner - 2 * place}px`,
          "--dot": `${Math.min(8, Math.max(4, Math.round(face * 0.3)))}px`,
        } as CSSProperties
      }
      aria-hidden="true"
    >
      {shown.map((buddy) => (
        <BuddyAvatar
          key={buddy.buddyId}
          buddy={buddy.color}
          look={lookOf(buddy)}
          image={buddy.image}
          size={face}
          mood={projection ? statusMood(buddyStatus(buddy, projection)) : "idle"}
        />
      ))}
      {members.length === 0 ? <VacantBuddy size={12 * Math.max(1, Math.round(size / 21))} /> : null}
      {more > 0 ? (
        <span className="group-mark-more" style={{ fontSize: place >= COUNT_PLACE ? place * 0.62 : place * 1.4 }}>
          {place >= COUNT_PLACE ? `+${more}` : "+"}
        </span>
      ) : null}
    </span>
  );
}

/** The outline of a buddy with nobody in it, for a group with no members. Drawn on 12 pixels, so sizes go by 12. */
function VacantBuddy({ size }: { size: number }) {
  return (
    <svg
      className="group-mark-vacant"
      viewBox="0 0 12 12"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M1 0h2v1h1v1h4V1h1V0h2v3h1v7h-1v1h-1v1H2v-1H1v-1H0V3h1zM2 1v2H1v7h1v1h8v-1h1V3h-1V1H9v1H8v1H4V2H3V1z"
      />
    </svg>
  );
}

/** "Builder, Tester and 2 more", for a group's row. */
export function memberLine(members: readonly BuddyProjection[]): string {
  if (members.length === 0) return "Nobody yet";
  const names = members.map((buddy) => buddy.name);
  if (names.length <= 3)
    return names.length === 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

const NO_PROJECT = "";

/**
 * Making or changing a group: a name, who is in it, who leads, and where its work goes. The lead answers when a
 * message names nobody and plans bigger work for the others.
 */
export function GroupDialog({
  projection,
  group,
  onClose,
  onSaved,
}: {
  projection: RuntimeProjection;
  /** The group to change; left out, a new one. */
  group?: BuddyGroup | undefined;
  onClose(): void;
  onSaved(groupId: string): void;
}) {
  const [error, setError] = useState<string>();
  const run = useRun(setError);
  const team = buddiesInOrder(projection);
  const projects = workProjects(projection.projects);
  const [name, setName] = useState(group?.name ?? "");
  const [picked, setPicked] = useState<string[]>(
    group ? groupMembers(projection, group).map((buddy) => buddy.buddyId) : [],
  );
  const [lead, setLead] = useState(group?.leadId ?? "");
  const [projectId, setProjectId] = useState(
    group?.projectId ?? (projects.length === 1 ? (projects[0]?.projectId ?? NO_PROJECT) : NO_PROJECT),
  );
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const trimmed = name.trim();
  const leadId = picked.includes(lead) ? lead : (picked[0] ?? "");
  const problem = !trimmed ? "Name the group." : picked.length === 0 ? "Pick at least one buddy." : undefined;
  const toggle = (buddyId: string) =>
    setPicked((current) =>
      current.includes(buddyId) ? current.filter((id) => id !== buddyId) : [...current, buddyId],
    );
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (problem) {
      if (!trimmed) nameRef.current?.focus();
      return;
    }
    setBusy(true);
    const groupId = group?.groupId ?? makeCommandId();
    const ok = group
      ? await run({
          type: "buddies.group.update",
          groupId,
          changes: { name: trimmed, buddyIds: picked, leadId, projectId: projectId || null },
        })
      : await run({
          type: "buddies.group.create",
          group: { groupId, name: trimmed, buddyIds: picked, leadId, ...(projectId ? { projectId } : {}) },
        });
    setBusy(false);
    if (ok) onSaved(groupId);
  };
  return (
    <Dialog
      label={group ? `Edit ${group.name}` : "New group"}
      title={group ? "Edit group" : "New group"}
      subtitle={group ? undefined : "Put a few buddies together to work on something."}
      size="md"
      initialFocusRef={nameRef}
      onClose={onClose}
    >
      <form className="new-buddy-form" onSubmit={(event) => void submit(event)}>
        <div className="dialog-body new-buddy group-dialog">
          <label className="new-buddy-field">
            <span className="new-buddy-label">Name</span>
            <input
              ref={nameRef}
              className="input"
              value={name}
              placeholder="Such as Checkout revamp"
              maxLength={60}
              aria-required="true"
              aria-invalid={tried && !trimmed ? true : undefined}
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <fieldset className="new-buddy-field">
            <legend className="new-buddy-label">Members</legend>
            <ul className="group-pick">
              {team.map((buddy) => {
                const on = picked.includes(buddy.buddyId);
                return (
                  <li key={buddy.buddyId}>
                    <button
                      type="button"
                      className={`group-pick-row${on ? " is-on" : ""}`}
                      style={buddyStyle(buddy)}
                      aria-pressed={on}
                      onClick={() => toggle(buddy.buddyId)}
                    >
                      <span className="group-pick-tile">
                        <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={22} />
                      </span>
                      <span className="group-pick-name">{buddy.name}</span>
                      {buddy.title && buddy.title !== buddy.name ? (
                        <span className="group-pick-role">{buddy.title}</span>
                      ) : null}
                      <span className="group-pick-check" aria-hidden="true">
                        {on ? <Icon name="check" size={13} /> : null}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </fieldset>

          <div className="group-dialog-row">
            <div className="new-buddy-field">
              <span className="new-buddy-label">Lead</span>
              <Select<string>
                label="Lead"
                value={leadId}
                disabled={picked.length === 0}
                options={
                  picked.length === 0
                    ? [{ value: "", label: "Pick members first" }]
                    : picked.flatMap((id) => {
                        const buddy = team.find((entry) => entry.buddyId === id);
                        return buddy ? [{ value: id, label: buddy.name }] : [];
                      })
                }
                onChange={setLead}
              />
            </div>
            <div className="new-buddy-field">
              <span className="new-buddy-label">Project</span>
              <Select<string>
                label="Project"
                value={projectId}
                options={[
                  { value: NO_PROJECT, label: "Ask each time" },
                  ...projects.map((project) => ({ value: project.projectId, label: project.name })),
                ]}
                onChange={setProjectId}
              />
            </div>
          </div>
          <span className="new-buddy-hint">
            The lead answers when you name nobody, and splits bigger work across the group.
          </span>

          {tried && problem ? (
            <p className="inline-error" role="alert">
              {problem}
            </p>
          ) : null}
          {error ? (
            <p className="inline-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <div className="dialog-footer">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy}>
            {group ? "Save" : "Create group"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

type GroupTab = "work" | "members" | "settings";
const GROUP_TABS: readonly { value: GroupTab; label: string }[] = [
  { value: "work", label: "Work" },
  { value: "members", label: "Members" },
  { value: "settings", label: "Settings" },
];

/** Below this width the details would cover the chat, so they start folded. */
const NARROW_VIEW = 700;

/** A group: its chat, with its work and members beside it. */
export function GroupPage({
  projection,
  group,
  run,
  error,
  onSelect,
  renderJob,
}: {
  projection: RuntimeProjection;
  group: BuddyGroup;
  run: Run;
  error: ReactNode;
  renderJob(task: TaskProjection): ReactNode;
  onSelect(pageId: string | undefined): void;
}) {
  const [info, setInfo] = useState(true);
  const [tab, setTab] = useState<GroupTab>("work");
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const viewRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return undefined;
    const isNarrow = () => view.clientWidth > 0 && view.clientWidth < NARROW_VIEW;
    let narrow = isNarrow();
    if (narrow) setInfo(false);
    if (typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(() => {
      const now = isNarrow();
      if (now && !narrow) setInfo(false);
      narrow = now;
    });
    observer.observe(view);
    return () => observer.disconnect();
  }, []);
  const members = groupMembers(projection, group);
  const status = groupStatus(projection, group);
  const work = groupWork(projection, group.groupId);
  const live = work.filter((entry) => entry.status === "working" || entry.status === "needs_you");
  const ended = work.filter((entry) => entry.status === "done" || entry.status === "stopped");
  const project = projection.projects.find((entry) => entry.projectId === group.projectId);
  const remove = async () => {
    setBusy(true);
    const ok = await run({ type: "buddies.group.remove", groupId: group.groupId });
    setBusy(false);
    if (ok) onSelect(undefined);
  };
  return (
    <div className="buddy-view group-view" ref={viewRef}>
      <div className="buddy-view-main">
        <header className="buddy-view-top">
          <button
            type="button"
            className="buddy-view-tag group-view-tag"
            aria-expanded={info}
            aria-label={`${group.name}, ${info ? "hide" : "show"} details`}
            title={info ? "Hide details" : "Show details"}
            onClick={() => setInfo((open) => !open)}
          >
            <GroupMark members={members} projection={projection} size={64} />
            <span className="buddy-view-chip">
              <h2 className="buddy-view-name">{group.name}</h2>
              {status.tone === "is-warn" ? <span className="buddy-needs">Needs you</span> : null}
            </span>
          </button>
        </header>
        {error}
        <GroupChat projection={projection} group={group} run={run} onSelect={onSelect} renderJob={renderJob} />
      </div>
      <aside
        className={`buddy-view-info${info ? " is-open" : ""}`}
        aria-label={`About ${group.name}`}
        aria-hidden={!info}
        inert={!info}
      >
        <div className="buddy-view-info-inner">
          <div className="buddy-info-hero group-info-hero">
            <IconButton
              className="buddy-info-close"
              label="Hide details"
              icon="x"
              size="sm"
              onClick={() => setInfo(false)}
            />
            <GroupMark members={members} size={72} />
            <h3 className="group-info-name">{group.name}</h3>
            <span className="buddy-info-pills">
              <span className="buddy-info-pill" title="Project">
                <Icon name="folder" size={12} /> {project?.name ?? "Asks each time"}
              </span>
              <span className="buddy-info-pill" title="Members">
                <Icon name="users" size={12} /> {members.length} {members.length === 1 ? "member" : "members"}
              </span>
            </span>
          </div>
          <Segmented<GroupTab>
            className="buddy-tabs"
            label="Details"
            value={tab}
            options={GROUP_TABS}
            onChange={setTab}
          />
          {tab === "work" ? (
            <section className="group-info-section" aria-label="Work">
              {work.length === 0 ? (
                <p className="group-info-empty">
                  Nothing yet. Ask the group for something bigger than one job and the lead plans it here.
                </p>
              ) : null}
              {live.length > 0 ? <h4 className="buddy-label">Going now</h4> : null}
              {live.map((entry) => (
                <button
                  key={entry.goalId}
                  type="button"
                  className={`group-work-card is-${entry.status}`}
                  onClick={() => onSelect(teamPageId(entry.goalId))}
                >
                  <span className="group-work-text">
                    <span className="group-work-title">{entry.text}</span>
                    <span className="group-work-line">{teamStatus(entry)}</span>
                  </span>
                  <Icon name="chevronRight" size={14} className="group-work-go" />
                </button>
              ))}
              {ended.length > 0 ? <h4 className="buddy-label">Finished</h4> : null}
              {ended.slice(0, 8).map((entry) => (
                <button
                  key={entry.goalId}
                  type="button"
                  className={`group-work-card is-${entry.status}`}
                  onClick={() => onSelect(teamPageId(entry.goalId))}
                >
                  <span className="group-work-text">
                    <span className="group-work-title">{entry.text}</span>
                    <span className="group-work-line">{teamStatus(entry)}</span>
                  </span>
                  <Icon name="chevronRight" size={14} className="group-work-go" />
                </button>
              ))}
            </section>
          ) : tab === "settings" ? (
            <GroupSettings projection={projection} group={group} run={run} />
          ) : (
            <section className="group-info-section" aria-label="Members">
              <ul className="group-members">
                {members.map((buddy) => (
                  <li key={buddy.buddyId}>
                    <button
                      type="button"
                      className="group-member"
                      style={buddyStyle(buddy)}
                      onClick={() => onSelect(buddy.buddyId)}
                    >
                      <span className="group-pick-tile">
                        <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={22} />
                      </span>
                      <span className="group-pick-name">{buddy.name}</span>
                      {buddy.buddyId === group.leadId ? <span className="zli-pill">Lead</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
              <div className="group-info-actions">
                <Button size="sm" icon="pencil" onClick={() => setEditing(true)}>
                  Edit group
                </Button>
                <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemoving(true)}>
                  Delete group
                </Button>
              </div>
            </section>
          )}
        </div>
      </aside>
      {editing ? (
        <GroupDialog
          projection={projection}
          group={group}
          onClose={() => setEditing(false)}
          onSaved={() => setEditing(false)}
        />
      ) : null}
      {removing ? (
        <ConfirmDialog
          label={`Delete ${group.name}`}
          title={`Delete ${group.name}?`}
          detail="The group and its chat go away. Its buddies stay, and work it started keeps going."
          confirmLabel="Delete"
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => setRemoving(false)}
        />
      ) : null}
    </div>
  );
}
