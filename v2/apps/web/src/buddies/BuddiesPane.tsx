import { chatsWaiting, conversationRequests, jobCard, jobGroup, proofLine } from "@zli-v2/client-runtime";
import {
  type BuddyProjection,
  type BuddyQuality,
  buddiesInOrder,
  FULL_ACCESS_WARNING,
  firstSentence,
  isOpenTask,
  KEEP_GOING,
  needsYou,
  openQuestion,
  type ProviderKind,
  type RoutineProjection,
  type RuntimeProjection,
  spentThisWeek,
  stricterAccess,
  type TaskProjection,
  taskLine,
  workProjects,
} from "@zli-v2/contracts";
import { type CSSProperties, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSavedAccounts } from "../accounts/accounts.js";
import { pickableDiscoveries, useOffList } from "../agent/agentsOff.js";
import { listedDiscoveries, providerDisplayName } from "../agent/providers.js";
import { PasteGuard } from "../chat/PastedSecrets.js";
import { makeCommandId } from "../runtime/commandId.js";
import { type AvatarMood, BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { BUDDY_COLOR_NAMES, buddyHex } from "../teammates/buddies.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { Button, IconButton } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Select } from "../ui/Field.js";
import { Icon } from "../ui/Icon.js";
import { Segmented } from "../ui/Segmented.js";
import { AccessOffer } from "./AccessOffer.js";
import { BuddyScreen } from "./BuddyAutonomy.js";
import { BuddyChat } from "./BuddyChat.js";
import { BuddyList } from "./BuddyList.js";
import { BuddyLookEditor } from "./BuddyLookEditor.js";
import { BuddyModelPicker, QUALITY_LEVELS } from "./BuddyModelPicker.js";
import { LibraryTab, SettingsTab } from "./BuddyTabs.js";
import { startTeam } from "./buddyStartup.js";
import { ChatBoard } from "./ChatBoard.js";
import { isWebTask } from "./Goals.js";
import { GroupDialog, GroupPage, groupFromPageId, groupPageId } from "./Groups.js";
import { TeamView, teamFromPageId } from "./TeamView.js";
import {
  buddyStats,
  duration,
  freeName,
  money,
  parseBuddyFile,
  SCHEDULES,
  triggerLabel,
  triggerParts,
} from "./team.js";
import { type Run, useRun } from "./useRun.js";
import "./buddies.css";

/** How a buddy looks right now, from its open jobs. */
export function buddyMood(buddy: BuddyProjection, tasks: readonly TaskProjection[]): AvatarMood {
  const own = tasks.filter((task) => task.buddyId === buddy.buddyId);
  if (own.some((task) => task.status === "needs_you")) return "waiting";
  if (own.some((task) => task.status === "working" || task.status === "preparing")) return "working";
  const latest = own.at(-1);
  if (latest?.status === "failed") return "failed";
  return "idle";
}

/** How long a finished job keeps its buddy marked Done before it reads as Idle again. */
const DONE_FOR_MS = 60 * 60_000;

export type BuddyStatus = { label: string; tone: "" | "is-working" | "is-warn" | "is-ok" | "is-bad" };

/**
 * A buddy's state as one word for its status pill. Needs you covers jobs waiting for a look, the same ones the
 * sidebar's badge counts, and what it asks in its own chat; what it asks in a group marks that group. Working
 * includes a reply in its chat.
 */
export function buddyStatus(buddy: BuddyProjection, projection: RuntimeProjection, now = Date.now()): BuddyStatus {
  const tasks = projection.tasks ?? [];
  const asks = needsYou(projection).filter((task) => task.buddyId === buddy.buddyId);
  if (asks.length > 0 || conversationRequests(projection, { buddyId: buddy.buddyId }).length > 0)
    return { label: needsYouLabel(projection, buddy, asks), tone: "is-warn" };
  if (buddy.role === "primary" && chatsWaiting(projection) > 0) return { label: "Needs you", tone: "is-warn" };
  const mood = buddyMood(buddy, tasks);
  const chatting = projection.threads.some(
    (thread) => thread.threadId === buddy.chatThreadId && (thread.status === "working" || thread.status === "starting"),
  );
  if (mood === "working" || chatting) return { label: "Working", tone: "is-working" };
  if (mood === "failed") return { label: "Failed", tone: "is-bad" };
  const latest = tasks.filter((task) => task.buddyId === buddy.buddyId).at(-1);
  const ended = latest?.endedAt ? Date.parse(latest.endedAt) : Number.NaN;
  if ((latest?.status === "shipped" || latest?.status === "closed") && !latest.undone && now - ended < DONE_FOR_MS)
    return { label: "Done", tone: "is-ok" };
  return { label: "Idle", tone: "" };
}

/** "Needs you", with the group to answer in when nothing waits in the buddy's own chat. */
function needsYouLabel(projection: RuntimeProjection, buddy: BuddyProjection, asks: readonly TaskProjection[]): string {
  const groups = asks.map((task) => jobGroup(projection, task));
  if (groups.includes(undefined) || conversationRequests(projection, { buddyId: buddy.buddyId }).length > 0)
    return "Needs you";
  const group = projection.buddyGroups?.find((entry) => entry.groupId === groups[0]);
  return `Needs you in ${group?.name}`;
}

/** How its face moves for a status: the animation says working or done; only Needs you also gets words. */
export function statusMood(status: BuddyStatus): AvatarMood {
  if (status.tone === "is-warn") return "waiting";
  if (status.tone === "is-working") return "working";
  if (status.tone === "is-bad") return "failed";
  if (status.tone === "is-ok") return "done";
  return "idle";
}

/** Its color as CSS variables, for the tinted tiles, shadows and cards around its face. */
export function buddyStyle(buddy: BuddyProjection): CSSProperties {
  return { "--buddy": buddyHex(buddy.color) } as CSSProperties;
}

export type BuddiesPaneProps = {
  projection: RuntimeProjection;
  /** The buddy, group or team page that is open; none opens the first group, or the Primary's chat. */
  selectedId: string | undefined;
  onSelect(buddyId: string | undefined): void;
  /** Opens a job's chat. */
  onOpenThread(threadId: string): void;
  /** Opens the pull request panel for a job's chat. */
  onOpenPullRequest(threadId: string): void;
  /** Opens the Changes panel beside Buddies. */
  onOpenChanges?: () => void;
  /** The project the person is looking at, for new jobs. */
  projectId: string | undefined;
};

export function BuddiesPane(props: BuddiesPaneProps) {
  const { projection } = props;
  // "group:new" opens the New group dialog over the page underneath.
  const creating = props.selectedId === groupPageId("new");
  const selectedId = creating ? undefined : props.selectedId;
  const [error, setError] = useState<string>();
  const run = useRun(setError);
  const team = buddiesInOrder(projection);
  const teamId = teamFromPageId(selectedId);
  const groups = projection.buddyGroups ?? [];
  const groupId = groupFromPageId(selectedId);
  // Nothing picked: the first group, or with none yet, the Primary's chat.
  const group = groups.find((entry) => entry.groupId === groupId) ?? (selectedId === undefined ? groups[0] : undefined);
  const selected =
    team.find((buddy) => buddy.buddyId === selectedId) ??
    (selectedId === undefined && !group ? (team.find((buddy) => buddy.role === "primary") ?? team[0]) : undefined);
  const shownId = group ? groupPageId(group.groupId) : (selected?.buddyId ?? selectedId);

  const errorLine = error ? (
    <p className="inline-error buddies-error" role="alert">
      {error}
    </p>
  ) : null;
  // No team yet: the welcome takes the whole page.
  if (team.length === 0)
    return (
      <section className="buddies-main" aria-label="Buddies">
        <div className="buddies-home">
          {errorLine}
          <div className="buddies-body">
            <Welcome run={run} projection={projection} />
          </div>
        </div>
      </section>
    );
  // Like a messenger: groups and buddies on the left, the open chat on the right.
  return (
    <section className="buddies-main is-split" aria-label="Buddies">
      <BuddyList projection={projection} team={team} selectedId={shownId} run={run} onSelect={props.onSelect} />
      <div className="buddies-detail">
        <AccessOffer team={team} run={run} />
        {group ? (
          <GroupPage
            key={group.groupId}
            projection={projection}
            group={group}
            run={run}
            error={errorLine}
            onSelect={props.onSelect}
            renderJob={(task) => (
              <JobCard
                task={task}
                projection={projection}
                run={run}
                showBuddy
                onOpenThread={props.onOpenThread}
                onOpenPullRequest={props.onOpenPullRequest}
              />
            )}
          />
        ) : teamId ? (
          <div className="buddies-home">
            {errorLine}
            <TeamView
              key={teamId}
              projection={projection}
              goalId={teamId}
              run={run}
              onOpenThread={props.onOpenThread}
              onSelect={props.onSelect}
              {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
            />
          </div>
        ) : selected ? (
          // Keyed by buddy: what one buddy's Settings were editing never carries over to the next.
          <BuddyPage key={selected.buddyId} {...props} buddy={selected} run={run} error={errorLine} />
        ) : (
          <div className="buddies-home">
            {errorLine}
            <p className="team-empty">This page is gone. Pick a group or a buddy on the left.</p>
          </div>
        )}
      </div>
      {creating ? (
        <GroupDialog
          projection={projection}
          onClose={() => props.onSelect(undefined)}
          onSaved={(groupId) => props.onSelect(groupPageId(groupId))}
        />
      ) : null}
    </section>
  );
}

/* ---------- First run ---------- */

function Welcome({ run, projection }: { run: Run; projection: RuntimeProjection }) {
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    await startTeam(run);
    setBusy(false);
  };
  return (
    <section className="buddies-welcome">
      <div className="buddies-welcome-faces" aria-hidden="true">
        <BuddyAvatar buddy="tangerine" look="bot" size={40} mood="working" />
        <BuddyAvatar buddy="sky" look="blob" size={40} />
        <BuddyAvatar buddy="jade" look="critter" size={40} mood="thinking" />
      </div>
      <h3>A team that works for you</h3>
      <p>
        Buddies take jobs. Each job runs in its own worktree and chat, so you can watch it, step in, or ignore it until
        the result card shows up.
      </p>
      <ul className="buddies-welcome-list">
        <li>
          <strong>Primary</strong> plans bigger asks and hands out the parts.
        </li>
        <li>
          <strong>Builder</strong> builds features and fixes bugs.
        </li>
        <li>
          <strong>Tester</strong> checks every Builder job before it reaches you.
        </li>
      </ul>
      <p className="buddies-hint">
        Give a job by typing <kbd>@Builder</kbd> and what you need in any chat. ZLI picks the agent and model for each
        job, and tells you why.
      </p>
      <p className="buddies-hint">All three ask you before they edit files or run commands.</p>
      <div className="buddies-welcome-actions">
        <Button variant="primary" loading={busy} onClick={() => void start()}>
          Start with these three
        </Button>
      </div>
      <ImportBuddy run={run} projection={projection} />
    </section>
  );
}

/* ---------- The team ---------- */

const QUALITY: readonly { value: BuddyQuality; label: string; tooltip: string }[] = QUALITY_LEVELS.map((level) => ({
  value: level.value,
  label: level.label,
  tooltip: level.description,
}));

/** Below this width a buddy's details slide over its chat; matches buddyChat.css. */
const NARROW_VIEW = 700;

/** The team's settings, behind the gear on the Buddies list: pausing, how Auto picks models, and importing. */
export function TeamSettingsDialog({
  projection,
  run,
  onClose,
}: {
  projection: RuntimeProjection;
  run: Run;
  onClose(): void;
}) {
  const paused = projection.buddySettings?.paused ?? false;
  return (
    <Dialog label="Team settings" title="Team settings" size="sm" onClose={onClose}>
      <div className="dialog-body team-settings">
        <section className="buddies-section" aria-label="Pause">
          <h3 className="buddies-heading">Work</h3>
          <div className="team-settings-row">
            <p className="buddies-hint">
              {paused
                ? "Paused: no new jobs or routines start. Queued jobs wait until you resume."
                : "Pausing stops new jobs and routines from starting. Running jobs finish; nothing is cancelled."}
            </p>
            <Button
              size="sm"
              variant={paused ? "primary" : "danger"}
              icon={paused ? "play" : "pause"}
              onClick={() => void run({ type: paused ? "buddies.resume" : "buddies.pause" })}
            >
              {paused ? "Resume" : "Pause all"}
            </Button>
          </div>
        </section>
        <section className="buddies-section" aria-label="How Auto picks">
          <h3 className="buddies-heading">How Auto picks models</h3>
          <Segmented
            label="How Auto picks models"
            value={projection.buddySettings?.quality ?? "balanced"}
            options={QUALITY}
            onChange={(quality) => void run({ type: "buddies.quality", quality })}
          />
          <p className="buddies-hint">
            Auto reads each job, then picks the agent, model and effort that fit it, steering away from logins near
            their limits. It learns from how each job went. New buddies start at this level; each buddy can pick its own
            in its settings.
          </p>
        </section>
        <section className="buddies-section" aria-label="About you">
          <h3 className="buddies-heading">About you</h3>
          <AboutYou projection={projection} run={run} />
        </section>
        <section className="buddies-section" aria-label="Import">
          <h3 className="buddies-heading">Import</h3>
          <ImportBuddy run={run} projection={projection} />
        </section>
      </div>
    </Dialog>
  );
}

/**
 * What every buddy knows about the person. Buddies add to it when the person tells them something lasting; the
 * person can add their own lines and remove any.
 */
export function AboutYou({ projection, run }: { projection: RuntimeProjection; run: Run }) {
  const notes = projection.buddySettings?.aboutMe ?? [];
  const [draft, setDraft] = useState("");
  const nameOf = (buddyId: string | undefined) => projection.buddies?.find((buddy) => buddy.buddyId === buddyId)?.name;
  return (
    <>
      <p className="buddies-hint">
        Every buddy reads this. They add what you tell them about yourself; add or remove anything here.
      </p>
      {notes.length > 0 ? (
        <ul className="about-you-list">
          {notes.map((note) => (
            <li key={note.noteId} className="about-you-note">
              <span className="about-you-text">
                {note.text}
                {nameOf(note.by) ? <span className="about-you-by">learned by {nameOf(note.by)}</span> : null}
              </span>
              <IconButton
                icon="x"
                label={`Remove: ${note.text}`}
                onClick={() => void run({ type: "buddies.about.remove", noteId: note.noteId })}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <PasteGuard value={draft} onChange={setDraft}>
        <form
          className="about-you-add"
          onSubmit={(event) => {
            event.preventDefault();
            const text = draft.trim();
            if (!text) return;
            void run({ type: "buddies.about.add", note: { noteId: crypto.randomUUID(), text } }).then(() =>
              setDraft(""),
            );
          }}
        >
          <input
            className="input input-sm"
            maxLength={300}
            placeholder="Such as: I'm in Phnom Penh, reply short"
            aria-label="Add something about you"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button size="sm" type="submit" disabled={!draft.trim()}>
            Add
          </Button>
        </form>
      </PasteGuard>
    </>
  );
}

/** The buddy's name under its face. A click turns it into a box; Enter or leaving it saves, Escape keeps the old. */
function BuddyNameEdit({ buddy, run }: { buddy: BuddyProjection; run: Run }) {
  const [draft, setDraft] = useState<string>();
  const done = useRef(false);
  const save = async () => {
    if (done.current || draft === undefined) return;
    done.current = true;
    const next = draft.trim();
    if (next && next !== buddy.name)
      await run({ type: "buddy.update", buddyId: buddy.buddyId, changes: { name: next } });
    setDraft(undefined);
  };
  if (draft === undefined)
    return (
      <h2 className="buddy-info-name">
        <button
          type="button"
          className="buddy-info-rename"
          title="Rename"
          aria-label={`Rename ${buddy.name}`}
          onClick={() => {
            done.current = false;
            setDraft(buddy.name);
          }}
        >
          {buddy.name}
          <Icon name="pencil" size={12} />
        </button>
      </h2>
    );
  return (
    <input
      className="input buddy-info-name-input"
      aria-label="Name"
      value={draft}
      maxLength={24}
      // biome-ignore lint/a11y/noAutofocus: the box replaces the name the person just clicked.
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void save()}
      onKeyDown={(event) => {
        if (event.key === "Enter") void save();
        if (event.key === "Escape") {
          done.current = true;
          setDraft(undefined);
        }
      }}
    />
  );
}

function ImportBuddy({ run, projection }: { run: Run; projection: RuntimeProjection }) {
  const [note, setNote] = useState<string>();
  /** An imported buddy whose file asked for full access, until the person says yes to it. */
  const [wants, setWants] = useState<{ buddyId: string; name: string }>();
  const load = async (file: File | undefined) => {
    if (!file) return;
    const parsed = parseBuddyFile(await file.text());
    if (typeof parsed === "string") {
      setNote(parsed);
      return;
    }
    setWants(undefined);
    const buddyId = makeCommandId();
    const name = freeName(parsed.buddy.name, projection.buddies ?? []);
    const color = (BUDDY_COLOR_NAMES as readonly string[]).includes(parsed.buddy.color) ? parsed.buddy.color : "sky";
    const ok = await run({
      type: "buddy.create",
      buddy: {
        buddyId,
        name,
        color,
        ...(parsed.buddy.look ? { look: parsed.buddy.look } : {}),
        ...(parsed.buddy.title ? { title: parsed.buddy.title } : {}),
        ...(parsed.buddy.instructions ? { instructions: parsed.buddy.instructions } : {}),
        role: "buddy",
        engine: { mode: "auto" },
        // A file from someone else must not decide this: full access waits for the person's own yes below.
        permissionMode: stricterAccess(parsed.buddy.permissionMode, "supervised"),
        maxActiveJobs: parsed.buddy.maxActiveJobs,
        handoffs: [],
      },
    });
    if (!ok) return;
    for (const text of parsed.buddy.memory)
      await run({ type: "buddy.memory.add", buddyId, note: { noteId: makeCommandId(), text, source: "you" } });
    const project = workProjects(projection.projects)[0];
    if (project)
      for (const routine of parsed.routines)
        await run({
          type: "routine.create",
          routine: {
            routineId: makeCommandId(),
            buddyId,
            projectId: project.projectId,
            goal: routine.goal,
            trigger: routine.trigger,
            paused: true,
          },
        });
    setNote(
      `${name} joined the team.${parsed.routines.length > 0 ? " Its routines start paused; turn them on from its page." : ""}`,
    );
    if (parsed.buddy.permissionMode === "full-access") setWants({ buddyId, name });
  };
  const raise = async (buddyId: string) => {
    if (await run({ type: "buddy.update", buddyId, changes: { permissionMode: "full-access" } })) setWants(undefined);
  };
  return (
    <div className="buddies-import">
      <label className="btn btn-secondary btn-sm">
        <Icon name="upload" size={13} />
        Import a buddy
        <input
          type="file"
          accept=".json,.buddy.json,application/json"
          className="buddies-file"
          onChange={(event) => void load(event.target.files?.[0])}
        />
      </label>
      {note ? <span className="buddies-hint">{note}</span> : null}
      {wants ? (
        <>
          <p className="buddies-hint">
            Its file asks for full access. For now {wants.name} asks you first. {FULL_ACCESS_WARNING}
          </p>
          <Button size="sm" icon="lockOpen" onClick={() => void raise(wants.buddyId)}>
            Give {wants.name} full access
          </Button>
        </>
      ) : null}
    </div>
  );
}

/* ---------- One buddy ---------- */

type InfoTab = "chats" | "activity" | "library" | "settings";

const INFO_TABS: readonly { value: InfoTab; label: string }[] = [
  { value: "activity", label: "Activity" },
  { value: "library", label: "Library" },
  { value: "settings", label: "Settings" },
];

const PRIMARY_TABS: typeof INFO_TABS = [{ value: "chats", label: "Chats" }, ...INFO_TABS];

function BuddyPage({
  projection,
  buddy,
  run,
  error,
  onSelect,
  onOpenThread,
  onOpenPullRequest,
}: BuddiesPaneProps & { buddy: BuddyProjection; run: Run; error: ReactNode }) {
  // The details sit beside the chat from the start when there is room; the name tag folds them away and back.
  // Narrow, they would cover the chat, so they start folded and fold away when the space shrinks.
  const [info, setInfo] = useState(true);
  const viewRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return undefined;
    // A width of 0 means it has not been laid out (or cannot be measured): not narrow.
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
  const primary = buddy.role === "primary";
  const [picked, setTab] = useState<InfoTab>();
  const tab = picked && (primary || picked !== "chats") ? picked : primary ? "chats" : "activity";
  const status = buddyStatus(buddy, projection);
  const faceMood = statusMood(status);
  // Only a title of its own goes under the name; "Primary buddy" under "Primary" says nothing new.
  const focus = buddy.role !== "primary" && buddy.title && buddy.title !== buddy.name ? buddy.title : "";
  return (
    <div className="buddy-view" ref={viewRef} style={buddyStyle(buddy)}>
      <div className="buddy-view-main">
        <header className="buddy-view-top">
          {/* Floats in the chat's top-left corner, the same model picker the buddy's settings use. */}
          <div className="buddy-view-model">
            <BuddyModelPicker
              engine={buddy.engine}
              providers={listedDiscoveries(projection.providers ?? [])}
              teamQuality={projection.buddySettings?.quality ?? "balanced"}
              onChange={(engine) => void run({ type: "buddy.update", buddyId: buddy.buddyId, changes: { engine } })}
            />
          </div>
          <button
            type="button"
            className="buddy-view-tag"
            aria-expanded={info}
            aria-label={`${buddy.name}, ${info ? "hide" : "show"} details`}
            title={info ? "Hide details" : "Show details"}
            onClick={() => setInfo((open) => !open)}
          >
            <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={64} mood={faceMood} />
            <span className="buddy-view-chip">
              <h2 className="buddy-view-name">{buddy.name}</h2>
              {status.tone === "is-warn" ? <span className="buddy-needs">{status.label}</span> : null}
            </span>
          </button>
        </header>
        {error}
        <BuddyChat
          buddy={buddy}
          projection={projection}
          run={run}
          onOpenThread={onOpenThread}
          renderReply={(task) => (
            <JobCard
              task={task}
              projection={projection}
              run={run}
              inline
              onOpenThread={onOpenThread}
              onOpenPullRequest={onOpenPullRequest}
            />
          )}
        />
      </div>
      {/* Always there, so it can slide: folded, it is out of reach of the mouse, keyboard and screen readers. */}
      <aside
        className={`buddy-view-info${info ? " is-open" : ""}`}
        aria-label={`About ${buddy.name}`}
        aria-hidden={!info}
        inert={!info}
      >
        <div className="buddy-view-info-inner">
          <div className="buddy-info-hero">
            <IconButton
              className="buddy-info-close"
              label="Hide details"
              icon="x"
              size="sm"
              onClick={() => setInfo(false)}
            />
            <BuddyLookEditor buddy={buddy} mood={faceMood} run={run} />
            <BuddyNameEdit buddy={buddy} run={run} />
            {focus ? <span className="buddy-info-focus">{focus}</span> : null}
          </div>
          <Segmented<InfoTab>
            className="buddy-tabs"
            label="Details"
            value={tab}
            options={primary ? PRIMARY_TABS : INFO_TABS}
            onChange={setTab}
          />
          {tab === "chats" ? (
            <ChatBoard primary={buddy} projection={projection} run={run} onOpenChat={onOpenThread} />
          ) : tab === "activity" ? (
            <ActivityTab buddy={buddy} projection={projection} run={run} />
          ) : tab === "library" ? (
            <LibraryTab buddy={buddy} projection={projection} run={run} />
          ) : (
            <SettingsTab buddy={buddy} projection={projection} run={run} onRemoved={() => onSelect(undefined)} />
          )}
        </div>
      </aside>
    </div>
  );
}

const STATUS_LABEL: Record<TaskProjection["status"], string> = {
  queued: "Up next",
  preparing: "Getting ready",
  working: "Working",
  needs_you: "Needs you",
  ready: "Ready",
  shipped: "Shipped",
  closed: "Done",
  failed: "Stuck",
  stopped: "Stopped",
  cancelled: "Dropped",
};

export function JobCard({
  task,
  projection,
  run,
  showBuddy = false,
  inline = false,
  onOpenThread,
  onOpenPullRequest,
}: {
  task: TaskProjection;
  projection: RuntimeProjection;
  run: Run;
  showBuddy?: boolean;
  /** Inside a buddy's chat, where the transcript already says what the job is and how it is going. */
  inline?: boolean;
  onOpenThread(threadId: string): void;
  onOpenPullRequest(threadId: string): void;
}) {
  const buddy = (projection.buddies ?? []).find((candidate) => candidate.buddyId === task.buddyId);
  const question = openQuestion(task);
  const [answer, setAnswer] = useState("");
  const [revising, setRevising] = useState(false);
  const [note, setNote] = useState("");
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [changing, setChanging] = useState(false);
  const web = isWebTask(task, projection);
  const project = projection.projects.find((entry) => entry.projectId === task.projectId);
  const parent = task.parentTaskId ? projection.tasks?.find((entry) => entry.taskId === task.parentTaskId) : undefined;
  const parentBuddy = parent ? projection.buddies?.find((entry) => entry.buddyId === parent.buddyId) : undefined;
  const savedAccounts = useSavedAccounts();
  const off = useOffList();
  const providers = listedDiscoveries(pickableDiscoveries(projection.providers, off, savedAccounts)).filter(
    (entry) => entry.status === "found",
  );
  const result = task.result;
  const proof = result && proofLine(result);
  const tone =
    task.status === "needs_you"
      ? "is-waiting"
      : task.status === "ready"
        ? "is-ready"
        : task.status === "failed"
          ? "is-failed"
          : "";
  const rerun = async (provider: ProviderKind) => {
    setChanging(false);
    if (isOpenTask(task)) await run({ type: "task.cancel", taskId: task.taskId });
    await run({
      type: "task.assign",
      task: {
        taskId: makeCommandId(),
        buddyId: task.buddyId,
        projectId: task.projectId,
        kind: task.kind,
        goal: task.goal,
        origin: task.origin,
        override: { provider },
      },
    });
  };
  return (
    <article
      className={`job-card ${tone}${inline ? " is-inline" : ""}`}
      data-status={task.status}
      aria-label={`${buddy?.name ?? "Buddy"}: ${task.goal}`}
    >
      {inline ? (
        <header className="job-card-head">
          <strong className="job-card-title">{task.goal.split("\n")[0]}</strong>
          <span className="job-card-status">{STATUS_LABEL[task.status]}</span>
        </header>
      ) : (
        <>
          <header className="job-card-head">
            {showBuddy && buddy ? (
              <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={20} name={buddy.name} />
            ) : null}
            <span className="job-card-status">{STATUS_LABEL[task.status]}</span>
            {task.kind === "review" ? <span className="job-card-tag">Review</span> : null}
            {web ? <span className="job-card-tag">Web</span> : null}
            {project && projection.projects.length > 1 ? <span className="job-card-tag">{project.name}</span> : null}
            <span className="buddy-spacer" />
            {task.threadId ? (
              <IconButton
                label="Open its chat"
                icon="message"
                size="sm"
                onClick={() => onOpenThread(task.threadId as string)}
              />
            ) : null}
          </header>
          <p className="job-card-goal">
            {showBuddy && buddy ? <strong>{buddy.name}: </strong> : null}
            {task.goal}
          </p>
          {parentBuddy ? (
            <p className="job-card-meta">
              Handed on by {parentBuddy.name}
              {task.round ? ` · round ${task.round}` : ""}
            </p>
          ) : null}
          {/* In a group the status and the job are already there, and the line would only repeat them. */}
          {task.status !== "ready" &&
          task.status !== "queued" &&
          !question &&
          !(showBuddy && (task.status === "working" || task.status === "closed")) ? (
            <p className="job-card-meta">{taskLine(task)}</p>
          ) : null}
        </>
      )}
      {task.pick && !inline ? (
        <p className="job-card-pick">
          <span>
            {task.pick.model ?? providerDisplayName(task.pick.provider, projection.providers)}
            {task.pick.effort ? ` · ${task.pick.effort}` : ""} — {task.pick.reason}
          </span>
          {providers.length > 1 && task.status !== "closed" && task.status !== "shipped" ? (
            <button type="button" className="job-card-link" onClick={() => setChanging((value) => !value)}>
              Change
            </button>
          ) : null}
        </p>
      ) : null}
      {changing ? (
        <fieldset className="job-card-actions" aria-label="Run again with">
          {providers.map((entry) => (
            <Button key={entry.provider} size="xs" onClick={() => void rerun(entry.provider as ProviderKind)}>
              {entry.displayName}
            </Button>
          ))}
        </fieldset>
      ) : null}
      {question ? (
        <div className="job-card-question">
          <p>{question.text}</p>
          {question.options?.length ? (
            <div className="job-card-actions">
              {question.options.map((option) => (
                <Button
                  key={option}
                  size="sm"
                  onClick={() =>
                    void run({
                      type: "task.question.answer",
                      taskId: task.taskId,
                      questionId: question.questionId,
                      answer: option,
                    })
                  }
                >
                  {option}
                </Button>
              ))}
            </div>
          ) : null}
          <PasteGuard projectId={task.projectId} value={answer} onChange={setAnswer}>
            <form
              className="job-card-reply"
              onSubmit={(event) => {
                event.preventDefault();
                if (!answer.trim()) return;
                void run({
                  type: "task.question.answer",
                  taskId: task.taskId,
                  questionId: question.questionId,
                  answer,
                }).then((ok) => ok && setAnswer(""));
              }}
            >
              <input
                className="input input-sm"
                aria-label="Your answer"
                placeholder="Your answer"
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
              />
              <Button size="sm" variant="primary" type="submit" disabled={!answer.trim()}>
                Answer
              </Button>
            </form>
          </PasteGuard>
        </div>
      ) : !inline && task.status === "needs_you" && task.needs ? (
        <p className="job-card-needs">{task.needs.text ?? "Waiting for you in its chat."}</p>
      ) : null}
      {!inline && task.status === "failed" && task.needs?.text ? (
        <p className="job-card-needs">{task.needs.text}</p>
      ) : null}
      {result ? (
        <div className="job-card-result">
          {inline ? null : <p>{result.summary}</p>}
          {proof ? <p className={`job-card-proof is-${result.proof}`}>{proof}</p> : null}
          <p className="job-card-meta job-card-diff">
            <span>
              {result.files} file{result.files === 1 ? "" : "s"}
            </span>
            {" · "}
            <span className="is-added">+{result.insertions}</span>{" "}
            <span className="is-removed">−{result.deletions}</span>
            {result.costUsd !== undefined ? ` · ${money(result.costUsd)}` : ""} · {duration(result.durationMs)}
            {inline ? (
              <span className="zli-ticks zli-ticks-sm job-card-ticks" style={ticks(1)} aria-hidden="true" />
            ) : null}
          </p>
          {result.overlaps.length > 0 ? (
            <p className="job-card-needs">
              Touches the same files as {result.overlaps.length} other open job{result.overlaps.length === 1 ? "" : "s"}
              :{" "}
              {result.overlaps
                .flatMap((overlap) => overlap.paths)
                .slice(0, 3)
                .join(", ")}
            </p>
          ) : null}
          {result.screenshots.length > 0 ? (
            <ul className="job-card-shots" aria-label="Screenshots">
              {result.screenshots.map((path) => (
                <li key={path}>
                  <Icon name="image" size={12} /> {path.split(/[\\/]/u).at(-1)}
                </li>
              ))}
            </ul>
          ) : null}
          {result.prUrl ? (
            <a className="job-card-link" href={result.prUrl} target="_blank" rel="noreferrer">
              {result.prUrl}
            </a>
          ) : null}
        </div>
      ) : null}
      {task.reviews.map((review) => {
        const reviewer = projection.buddies?.find((entry) => entry.buddyId === review.buddyId);
        return (
          <div key={review.taskId} className={`job-card-review is-${review.verdict}`}>
            <strong>{reviewer?.name ?? "Reviewer"}</strong>
            {review.verdict === "ok" ? " checked it: looks good." : " has notes:"}
            {review.notes.length > 0 ? (
              <ul>
                {review.notes.map((reviewNote) => (
                  <li key={reviewNote}>{reviewNote}</li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      })}
      {revising ? (
        <PasteGuard projectId={task.projectId} value={note} onChange={setNote}>
          <form
            className="job-card-reply"
            onSubmit={(event) => {
              event.preventDefault();
              if (!note.trim()) return;
              void run({ type: "task.revise", taskId: task.taskId, note }).then((ok) => {
                if (ok) {
                  setNote("");
                  setRevising(false);
                }
              });
            }}
          >
            <input
              className="input input-sm"
              aria-label="What to change"
              placeholder="What should change?"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
            <Button size="sm" variant="primary" type="submit" disabled={!note.trim()}>
              Send
            </Button>
          </form>
        </PasteGuard>
      ) : null}
      {confirmUndo && task.status === "ready" ? (
        <fieldset className="job-card-confirm" aria-label="Undo job">
          <span>Delete its branch and worktree? This can't be undone.</span>
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              setConfirmUndo(false);
              void run({ type: "task.close", taskId: task.taskId, undo: true });
            }}
          >
            Undo job
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirmUndo(false)}>
            Keep it
          </Button>
        </fieldset>
      ) : null}
      <div className="job-card-actions">
        {task.status === "ready" ? (
          <>
            {task.kind === "job" && task.threadId && !web ? (
              <Button
                size="sm"
                variant="primary"
                icon="pullRequest"
                onClick={() => onOpenPullRequest(task.threadId as string)}
              >
                Open PR
              </Button>
            ) : null}
            <Button size="sm" icon="pencil" onClick={() => setRevising((value) => !value)}>
              Revise
            </Button>
            <Button size="sm" icon="check" onClick={() => void run({ type: "task.close", taskId: task.taskId })}>
              Done
            </Button>
            {task.kind === "job" && task.branch && !web ? (
              <Button size="sm" variant="ghost" icon="undo" onClick={() => setConfirmUndo(true)}>
                Undo
              </Button>
            ) : null}
          </>
        ) : null}
        {task.threadId && jobCard(task, new Date()).canContinue ? (
          <Button
            size="sm"
            variant="primary"
            aria-label={`${KEEP_GOING}: ${firstSentence(task.goal, 100)}`}
            onClick={() => void run({ type: "task.revise", taskId: task.taskId, note: KEEP_GOING })}
          >
            {KEEP_GOING}
          </Button>
        ) : null}
        {(task.status === "working" || task.status === "needs_you") && task.threadId ? (
          <Button size="sm" variant="ghost" icon="pencil" onClick={() => setRevising((value) => !value)}>
            Steer
          </Button>
        ) : null}
        {task.status === "failed" || task.status === "stopped" || task.status === "cancelled" ? (
          <Button size="sm" icon="reload" onClick={() => void run({ type: "task.retry", taskId: task.taskId })}>
            Try again
          </Button>
        ) : null}
        {isOpenTask(task) && task.status !== "ready" ? (
          <Button size="sm" variant="ghost" onClick={() => void run({ type: "task.cancel", taskId: task.taskId })}>
            Drop
          </Button>
        ) : null}
      </div>
    </article>
  );
}

/* ---------- Profile ---------- */

/** A share from 0 to 1 as a bar's fill. */
function ticks(share: number, color = "var(--zli-accent)"): CSSProperties {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(share) ? share : 0));
  return { "--p": `${Math.round(clamped * 100)}%`, "--c": color } as CSSProperties;
}

/** How its jobs went, what is coming up, and its browser. */
function ActivityTab({ buddy, projection, run }: { buddy: BuddyProjection; projection: RuntimeProjection; run: Run }) {
  const stats = useMemo(() => buddyStats(buddy.buddyId, projection.tasks ?? []), [buddy.buddyId, projection.tasks]);
  const routines = (projection.routines ?? []).filter((routine) => routine.buddyId === buddy.buddyId);
  const finished = stats.done + stats.failed;
  const budget = buddy.budgetUsd ?? 0;
  const spent = budget > 0 ? spentThisWeek(projection, buddy.buddyId, new Date()) : 0;
  const tiles: { label: string; value: string; fill: CSSProperties; title?: string }[] = [
    { label: "Jobs done", value: String(stats.done), fill: ticks(stats.done / (finished + stats.open)) },
    {
      label: "Went well",
      value: stats.successRate === undefined ? "—" : `${Math.round(stats.successRate * 100)}%`,
      fill: ticks(stats.successRate ?? 0, "var(--zli-green)"),
    },
    {
      label: "Changes asked",
      value: String(stats.revisions),
      fill: ticks(stats.done > 0 ? stats.revisions / stats.done : 0, "var(--zli-amber)"),
    },
    {
      label: "Spent",
      value: money(stats.costUsd),
      // With a weekly budget, the bar is this week's share of it.
      fill: ticks(budget > 0 ? spent / budget : 0),
      ...(budget > 0 ? { title: `${money(spent)} of ${money(budget)} this week` } : {}),
    },
  ];
  return (
    <div className="buddy-profile">
      <section className="buddies-section" aria-label="Track record">
        <h3 className="buddy-label">Track record</h3>
        {stats.done === 0 && stats.successRate === undefined ? (
          <p className="buddies-hint">No jobs yet. How its jobs go shows up here.</p>
        ) : (
          <dl className="buddy-stats">
            {tiles.map((tile) => (
              <div key={tile.label} className="buddy-stat" title={tile.title}>
                <dt className="buddy-label">{tile.label}</dt>
                <dd>{tile.value}</dd>
                <span className="zli-ticks zli-ticks-sm" style={tile.fill} aria-hidden="true" />
              </div>
            ))}
          </dl>
        )}
        {stats.models.length > 0 ? (
          <ul className="buddy-models">
            {stats.models.map((entry) => (
              <li key={entry.model}>
                <span>{entry.model}</span>
                <span>
                  {entry.ok} of {entry.jobs} went well
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="buddies-section" aria-label="Upcoming">
        <h3 className="buddy-label">Upcoming</h3>
        {routines.length > 0 ? (
          <ul className="buddy-routines">
            {routines.map((routine) => (
              <RoutineRow key={routine.routineId} routine={routine} run={run} />
            ))}
          </ul>
        ) : null}
        {workProjects(projection.projects).length > 0 ? (
          <AddRoutine buddy={buddy} projection={projection} run={run} />
        ) : null}
      </section>

      <section className="buddies-section" aria-label="Browser">
        <h3 className="buddy-label">Browser</h3>
        <BuddyScreen buddy={buddy} projection={projection} run={run} />
      </section>
    </div>
  );
}

function RoutineRow({ routine, run }: { routine: RoutineProjection; run: Run }) {
  const goal = routine.goal.split("\n")[0] ?? "";
  const { tag, time } = triggerParts(routine.trigger);
  const stalled = routine.paused && routine.failuresInRow >= 3;
  return (
    <li className={`buddy-routine${routine.paused ? " is-paused" : ""}`}>
      <span
        className={`zli-pill buddy-routine-tag${routine.paused ? "" : " is-working"}`}
        title={triggerLabel(routine.trigger)}
      >
        {tag}
      </span>
      <span className="buddy-card-text">
        <span className="buddy-card-title" title={goal}>
          {goal}
        </span>
        {stalled ? <span className="buddy-card-sub">Paused after 3 failed runs</span> : null}
      </span>
      {time ? <span className="buddy-routine-time">{time}</span> : null}
      <IconButton
        className="buddy-routine-remove"
        label="Remove routine"
        icon="x"
        size="xs"
        onClick={() => void run({ type: "routine.remove", routineId: routine.routineId })}
      />
      <input
        className="switch"
        type="checkbox"
        role="switch"
        aria-label={routine.paused ? `Turn on: ${goal}` : `Pause: ${goal}`}
        checked={!routine.paused}
        aria-checked={!routine.paused}
        onChange={(event) =>
          void run({ type: "routine.setPaused", routineId: routine.routineId, paused: !event.target.checked })
        }
      />
    </li>
  );
}

type TriggerChoice = "schedule" | "ci_failed" | "review_requested" | "issue_labeled";

function AddRoutine({ buddy, projection, run }: { buddy: BuddyProjection; projection: RuntimeProjection; run: Run }) {
  const projects = workProjects(projection.projects);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<TriggerChoice>("schedule");
  const [cron, setCron] = useState(SCHEDULES[0]?.cron ?? "0 9 * * 1-5");
  const [branch, setBranch] = useState("main");
  const [label, setLabel] = useState("bug");
  const [goal, setGoal] = useState("");
  const [project, setProject] = useState(projects[0]?.projectId ?? "");
  const effectiveProject = projects.some((entry) => entry.projectId === project)
    ? project
    : (projects[0]?.projectId ?? "");
  if (!open)
    return (
      <Button size="sm" variant="ghost" icon="plus" onClick={() => setOpen(true)}>
        Add a routine
      </Button>
    );
  const trigger =
    kind === "schedule"
      ? { kind, cron }
      : kind === "ci_failed"
        ? { kind, branch }
        : kind === "issue_labeled"
          ? { kind, label }
          : { kind };
  return (
    <form
      className="buddy-routine-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!goal.trim()) return;
        void run({
          type: "routine.create",
          routine: {
            routineId: makeCommandId(),
            buddyId: buddy.buddyId,
            projectId: effectiveProject,
            goal: goal.trim(),
            trigger,
            paused: false,
          },
        }).then((ok) => {
          if (ok) {
            setGoal("");
            setOpen(false);
          }
        });
      }}
    >
      <Select<TriggerChoice>
        label="When"
        value={kind}
        options={[
          { value: "schedule", label: "On a schedule" },
          { value: "ci_failed", label: "When CI fails" },
          { value: "review_requested", label: "When you're asked to review" },
          { value: "issue_labeled", label: "When an issue gets a label" },
        ]}
        onChange={setKind}
      />
      {kind === "schedule" ? (
        <Select
          label="Schedule"
          value={cron}
          options={SCHEDULES.map((entry) => ({ value: entry.cron, label: entry.label }))}
          onChange={setCron}
        />
      ) : kind === "ci_failed" ? (
        <input
          className="input input-sm"
          aria-label="Branch"
          value={branch}
          onChange={(event) => setBranch(event.target.value)}
        />
      ) : kind === "issue_labeled" ? (
        <input
          className="input input-sm"
          aria-label="Label"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      ) : null}
      {projects.length > 1 ? (
        <Select
          label="Project"
          value={effectiveProject}
          options={projects.map((entry) => ({ value: entry.projectId, label: entry.name }))}
          onChange={setProject}
        />
      ) : null}
      <PasteGuard projectId={effectiveProject} value={goal} onChange={setGoal}>
        <textarea
          className="input"
          aria-label="What to do each time"
          placeholder="What to do each time, such as: run the test suite and fix anything that broke"
          rows={2}
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
        />
      </PasteGuard>
      <p className="buddies-hint">
        {kind === "schedule"
          ? "Missed runs while ZLI is closed become one run when it opens."
          : "ZLI checks GitHub with gh every two minutes."}{" "}
        Routines never push, open PRs or merge.
      </p>
      <div className="job-card-actions">
        <Button size="sm" variant="primary" type="submit" disabled={!goal.trim()}>
          Add routine
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
