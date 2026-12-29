import { conversationRequests, jobGroup } from "@zli-v2/client-runtime";
import {
  type BuddyGroup,
  type BuddyProjection,
  firstSentence,
  isAppDraft,
  MAX_TRIES,
  needsYou,
  openQuestion,
  type RuntimeProjection,
  type TaskProjection,
  type TaskResult,
  tryNumber,
} from "@zli-v2/contracts";
import { useState } from "react";

import { useClock } from "../mobile/useClock.js";
import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { Button, IconButton } from "../ui/Button.js";
import { buddyStatus, statusMood } from "./BuddiesPane.js";
import { recentSteps } from "./BuddyChat.js";
import { groupWork } from "./GroupChat.js";
import { GroupMark } from "./GroupMark.js";
import { GroupSettings } from "./GroupSettings.js";
import { friendlySteps } from "./stepLabel.js";
import { teamPageId, teamStatus } from "./TeamView.js";
import { duration } from "./team.js";
import type { Run } from "./useRun.js";

type Doing = {
  tone: "" | "is-warn" | "is-working" | "is-idle";
  /** The job, what it asks the person, or that it is free. */
  line: string;
  /** Said at the end of the name's row: how long, that it waits for the person, or that it comes next. */
  aside?: string;
  /** The step it is on. */
  step?: string;
};

/**
 * What a member is doing: what waits for the person first, then what it works on, then what comes next. Work started
 * somewhere else is not named here.
 */
function doingNow(projection: RuntimeProjection, groupId: string, buddy: BuddyProjection, now: number): Doing {
  const own = (projection.tasks ?? []).filter((task) => task.buddyId === buddy.buddyId);
  const here = (task: TaskProjection) => jobGroup(projection, task) === groupId;
  // This group's before any other, and the newest of those.
  const pick = (tasks: readonly TaskProjection[]) => tasks.filter(here).at(-1) ?? tasks.at(-1);
  const goal = (task: TaskProjection) => (here(task) ? firstSentence(task.goal) : "Other work");

  const asked = conversationRequests(projection, { groupId }).find((entry) => entry.buddy.buddyId === buddy.buddyId);
  if (asked) return { tone: "is-warn", line: requestLine(asked.request), aside: "Needs you" };
  const waiting = pick(needsYou(projection).filter((task) => task.buddyId === buddy.buddyId));
  if (waiting && here(waiting)) {
    const asks = openQuestion(waiting)?.text ?? waiting.needs?.text;
    return { tone: "is-warn", line: asks?.trim() || goal(waiting), aside: "Needs you" };
  }

  const busy = pick(own.filter((task) => task.status === "working" || task.status === "preparing"));
  if (busy && here(busy)) {
    const step =
      busy.status === "preparing"
        ? "Getting ready"
        : busy.waitsUntil
          ? "Waits for the usage limit"
          : (friendlySteps(recentSteps(projection, busy.threadId, 12)).at(-1)?.label ?? "Working");
    return {
      tone: "is-working",
      line: goal(busy),
      ...(busy.startedAt ? { aside: duration(now - Date.parse(busy.startedAt)) } : {}),
      step: busy.tries?.length ? `${step} · try ${tryNumber(busy)} of ${MAX_TRIES}` : step,
    };
  }

  const status = buddyStatus(buddy, projection, now);
  if (status.tone === "is-warn") return { tone: "is-warn", line: "Other work", aside: "Needs you" };
  if (busy) return { tone: "is-working", line: goal(busy) };
  if (status.tone === "is-working") return { tone: "is-working", line: "Answering in chat" };
  const next = pick(own.filter((task) => task.status === "queued"));
  if (next) return { tone: "", line: goal(next), aside: "Next" };
  return { tone: "is-idle", line: "Free" };
}

function requestLine(request: { requestId: string; payload: unknown }): string {
  if (isAppDraft(request.requestId)) return "Wants to act in one of your apps";
  const { questions } = (request.payload ?? {}) as { questions?: unknown };
  const question = Array.isArray(questions)
    ? (questions[0] as { question?: unknown } | undefined)?.question
    : undefined;
  return typeof question === "string" && question.trim() ? question : "Asks for your OK";
}

/** What stands behind finished work, in a word or two. */
function proofWord(result: TaskResult | undefined): string | undefined {
  switch (result?.proof) {
    case "checked":
      return "checked";
    case "shown":
      if (result.files > 0) return `${result.files} file${result.files === 1 ? "" : "s"}`;
      return result.screenshots.length > 0 ? "screenshot" : "link";
    case "unchecked":
      return result.ran?.some((entry) => !entry.passed) ? "check fails" : "not checked";
    default:
      return undefined;
  }
}

type Done = { key: string; title: string; by: string; at: string; page?: string };

/** What the group finished since midnight, newest first. A job that waits for the person is not done yet. */
function doneToday(projection: RuntimeProjection, group: BuddyGroup, now: number): Done[] {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const today = (at: string | undefined): at is string => at !== undefined && Date.parse(at) >= midnight;
  const nameOf = (buddyId: string) =>
    projection.buddies?.find((buddy) => buddy.buddyId === buddyId)?.name ?? "A former member";
  const jobs = (projection.tasks ?? []).flatMap((task): Done[] => {
    const done = task.status === "closed" || task.status === "shipped" || (task.status === "ready" && task.quiet);
    if (!done || task.undone || !today(task.endedAt) || jobGroup(projection, task) !== group.groupId) return [];
    const by = [nameOf(task.buddyId), proofWord(task.result)].filter(Boolean).join(" · ");
    return [{ key: task.taskId, title: firstSentence(task.goal), by, at: task.endedAt }];
  });
  const work = groupWork(projection, group.groupId).flatMap((goal): Done[] =>
    goal.status === "done" && today(goal.endedAt)
      ? [
          {
            key: goal.goalId,
            title: firstSentence(goal.text),
            by: "The group",
            at: goal.endedAt,
            page: teamPageId(goal.goalId),
          },
        ]
      : [],
  );
  return [...jobs, ...work].sort((left, right) => right.at.localeCompare(left.at));
}

/** The side of a group's chat: what each member is doing and what got done today, with its settings behind a gear. */
export function GroupPanel({
  projection,
  group,
  members,
  run,
  onSelect,
  onEdit,
  onDelete,
  onClose,
}: {
  projection: RuntimeProjection;
  group: BuddyGroup;
  members: readonly BuddyProjection[];
  run: Run;
  onSelect(pageId: string): void;
  onEdit(): void;
  onDelete(): void;
  onClose(): void;
}) {
  const [settings, setSettings] = useState(false);
  const now = useClock(30_000);
  const project = projection.projects.find((entry) => entry.projectId === group.projectId);
  const close = <IconButton label="Hide details" icon="x" size="sm" onClick={onClose} />;
  if (settings)
    return (
      <>
        <header className="group-panel-head">
          <IconButton label="Back" icon="arrowLeft" size="sm" onClick={() => setSettings(false)} />
          <h3 className="group-panel-name">Settings</h3>
          {close}
        </header>
        <GroupSettings projection={projection} group={group} run={run} />
        <div className="group-panel-actions">
          <Button size="sm" icon="pencil" onClick={onEdit}>
            Edit group
          </Button>
          <Button size="sm" variant="ghost" icon="trash" onClick={onDelete}>
            Delete group
          </Button>
        </div>
      </>
    );
  const work = groupWork(projection, group.groupId).filter(
    (goal) => goal.status === "working" || goal.status === "needs_you",
  );
  const done = doneToday(projection, group, now);
  return (
    <>
      <header className="group-panel-head">
        <GroupMark members={members} leadId={group.leadId} size={40} />
        <div className="group-panel-title">
          <h3 className="group-panel-name">{group.name}</h3>
          <span className="group-panel-sub">
            {members.length} {members.length === 1 ? "buddy" : "buddies"}
            {project ? ` · ${project.name}` : ""}
          </span>
        </div>
        <IconButton label="Group settings" icon="settings" size="sm" onClick={() => setSettings(true)} />
        {close}
      </header>
      {members.length > 0 ? (
        <ul className="group-doing" aria-label="What each is doing">
          {members.map((buddy) => (
            <DoingRow
              key={buddy.buddyId}
              buddy={buddy}
              lead={buddy.buddyId === group.leadId}
              doing={doingNow(projection, group.groupId, buddy, now)}
              projection={projection}
              onOpen={() => onSelect(buddy.buddyId)}
            />
          ))}
        </ul>
      ) : (
        <p className="group-panel-empty">Nobody is in this group. Add a buddy with Edit group in its settings.</p>
      )}
      {work.length > 0 ? (
        <section className="group-panel-section" aria-label="Team work">
          <h4>Team work</h4>
          <ul>
            {work.map((goal) => (
              <li key={goal.goalId}>
                <button
                  type="button"
                  className={`group-panel-line is-${goal.status}`}
                  onClick={() => onSelect(teamPageId(goal.goalId))}
                >
                  <span title={goal.text}>{firstSentence(goal.text)}</span>
                  <small>{teamStatus(goal)}</small>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {done.length > 0 ? (
        <section className="group-panel-section" aria-label="Done today">
          <h4>Done today</h4>
          <ul>
            {done.map(({ key, title, by, page }) => {
              const line = (
                <>
                  <span title={title}>{title}</span>
                  <small>{by}</small>
                </>
              );
              return (
                <li key={key}>
                  {page ? (
                    <button type="button" className="group-panel-line" onClick={() => onSelect(page)}>
                      {line}
                    </button>
                  ) : (
                    <div className="group-panel-line">{line}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/** One member. A click opens its own chat. */
function DoingRow({
  buddy,
  lead,
  doing,
  projection,
  onOpen,
}: {
  buddy: BuddyProjection;
  lead: boolean;
  doing: Doing;
  projection: RuntimeProjection;
  onOpen(): void;
}) {
  return (
    <li>
      <button
        type="button"
        className={`group-doing-row ${doing.tone}`}
        title={`Open ${buddy.name}'s chat`}
        onClick={onOpen}
      >
        <BuddyAvatar
          buddy={buddy.color}
          look={lookOf(buddy)}
          image={buddy.image}
          size={28}
          mood={statusMood(buddyStatus(buddy, projection))}
        />
        <span className="group-doing-text">
          <span className="group-doing-top">
            <span className="group-doing-name" data-part="name">
              {buddy.name}
            </span>
            {lead ? (
              <span className="group-doing-lead" data-part="lead">
                Lead
              </span>
            ) : null}
            {doing.aside ? (
              <span className="group-doing-aside" data-part="aside">
                {doing.aside}
              </span>
            ) : null}
          </span>
          <span className="group-doing-line" data-part="line">
            {doing.line}
          </span>
          {doing.step ? (
            <span className="group-doing-step" data-part="step">
              {doing.step}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}
