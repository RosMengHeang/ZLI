import {
  type BuddyGroup,
  type GroupChanges,
  groupHold,
  groupMembers,
  groupSpentThisWeek,
  isOpenTask,
  MAX_GROUP_NOTES,
  type RuntimeProjection,
  taskGroup,
  teamDefaults,
} from "@zli-v2/contracts";
import { type ReactNode, useState } from "react";

import { ConfirmDialog } from "../review/ConfirmDialog.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import type { PickerOption } from "../ui/Picker.js";
import { Switch } from "../ui/Switch.js";
import { ValuePicker, WriteDialog } from "./BuddyTabs.js";
import { money } from "./team.js";
import type { Run } from "./useRun.js";

const OFF = "off";

/** Standup times offered, as cron lines in local time. */
const STANDUPS: readonly PickerOption<string>[] = [
  { value: OFF, label: "Off" },
  { value: "0 9 * * 1-5", label: "Weekdays at 9:00" },
  { value: "0 10 * * 1-5", label: "Weekdays at 10:00" },
  { value: "0 17 * * 1-5", label: "Weekdays at 17:00" },
  { value: "0 9 * * *", label: "Every day at 9:00" },
];

const REVIEWS: readonly PickerOption<string>[] = [
  { value: "0", label: "Off", description: "Work comes straight to you" },
  { value: "1", label: "1 round", description: "Another member checks it once" },
  { value: "2", label: "2 rounds" },
  { value: "3", label: "3 rounds" },
];

/** Weekly limits offered, in US dollars. 0 is no limit. */
const BUDGETS = [0, 5, 10, 25, 50, 100] as const;

/**
 * How the group works: notes every member follows, reviews between members, a standup, a weekly budget, and
 * pausing or stopping all its work at once.
 */
export function GroupSettings({
  projection,
  group,
  run,
  onEdit,
  onDelete,
}: {
  projection: RuntimeProjection;
  group: BuddyGroup;
  run: Run;
  onEdit(): void;
  onDelete(): void;
}) {
  const [writingNotes, setWritingNotes] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState(false);
  const update = (changes: GroupChanges) => run({ type: "buddies.group.update", groupId: group.groupId, changes });
  const now = new Date();
  const reviews = group.reviewRounds ?? teamDefaults(projection.buddySettings).reviewRounds;
  const standup = group.standup?.on ? group.standup.cron : OFF;
  const standupOptions = STANDUPS.some((option) => option.value === standup)
    ? STANDUPS
    : [...STANDUPS, { value: standup, label: standup }];
  const budget = group.budgetUsd ?? 0;
  const spent = groupSpentThisWeek(projection, group.groupId, now);
  const held = groupHold(projection, group, now);
  const liveGoals = (projection.goals ?? []).filter(
    (goal) => goal.groupId === group.groupId && (goal.status === "working" || goal.status === "needs_you"),
  );
  const openJobs = (projection.tasks ?? []).filter(
    (task) => isOpenTask(task) && !task.origin.goalId && taskGroup(projection, task)?.groupId === group.groupId,
  );
  const members = groupMembers(projection, group).length;
  const project = projection.projects.find((entry) => entry.projectId === group.projectId);
  const about = [`${members} ${members === 1 ? "buddy" : "buddies"}`, project?.name].filter(Boolean).join(" · ");
  const notes = group.notes?.trim().split("\n")[0];
  const stopAll = async () => {
    setBusy(true);
    for (const goal of liveGoals) await run({ type: "goal.stop", goalId: goal.goalId });
    for (const task of openJobs) await run({ type: "task.cancel", taskId: task.taskId });
    setBusy(false);
    setStopping(false);
  };
  return (
    <div className="gset">
      <GroupRow label="Group" value={about} onOpen={onEdit} />
      <GroupRow
        label="Notes"
        value={notes || "None"}
        hint="Every member follows these"
        onOpen={() => setWritingNotes(true)}
      />
      <GroupRow label="Reviews" hint="Another member checks finished work">
        <ValuePicker<string>
          label="Reviews"
          value={String(reviews)}
          options={REVIEWS}
          onChange={(value) => void update({ reviewRounds: Number(value) })}
        />
      </GroupRow>
      <GroupRow label="Standup" hint="The group says where its work stands">
        <ValuePicker<string>
          label="Standup"
          value={standup}
          options={standupOptions}
          onChange={(value) =>
            void update({
              standup:
                value === OFF
                  ? {
                      cron: group.standup?.cron ?? "0 9 * * 1-5",
                      on: false,
                      since: group.standup?.since ?? now.toISOString(),
                    }
                  : { cron: value, on: true, since: now.toISOString() },
            })
          }
        />
      </GroupRow>
      <GroupRow
        label="Weekly budget"
        hint={
          held === "budget"
            ? `Reached: new work waits. ${money(spent)} spent`
            : budget > 0
              ? `${money(spent)} spent in the last 7 days`
              : "New work waits once it is reached"
        }
        warn={held === "budget"}
      >
        <ValuePicker<string>
          label="Weekly budget"
          value={String(budget)}
          options={[
            ...BUDGETS.map((amount) => ({
              value: String(amount),
              label: amount === 0 ? "No limit" : `${money(amount)} a week`,
            })),
            ...((BUDGETS as readonly number[]).includes(budget)
              ? []
              : [{ value: String(budget), label: `${money(budget)} a week` }]),
          ]}
          onChange={(value) => void update({ budgetUsd: Number(value) })}
        />
      </GroupRow>
      <GroupRow label="Pause" hint="Holds messages and new work">
        <Switch compact label="Pause" checked={group.paused === true} onChange={(paused) => void update({ paused })} />
      </GroupRow>
      <div className="gset-end">
        {liveGoals.length + openJobs.length > 0 ? (
          <Button size="sm" variant="ghost" onClick={() => setStopping(true)}>
            Stop all work
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" className="gset-delete" onClick={onDelete}>
          Delete group
        </Button>
      </div>

      {writingNotes ? (
        <WriteDialog
          title={`${group.name} notes`}
          subtitle="Every member reads these when it answers in the group and on every job the group starts."
          label="Notes"
          initial={group.notes ?? ""}
          placeholder="Such as: use pnpm, never push to main, ask before changing the API."
          rows={8}
          maxLength={MAX_GROUP_NOTES}
          allowEmpty
          onSave={(notes) => update({ notes })}
          onClose={() => setWritingNotes(false)}
        />
      ) : null}
      {stopping ? (
        <ConfirmDialog
          label={`Stop ${group.name}'s work`}
          title="Stop all of the group's work?"
          detail={`${liveGoals.length + openJobs.length} piece${liveGoals.length + openJobs.length === 1 ? "" : "s"} of work stop. Finished work and branches stay.`}
          confirmLabel="Stop all"
          tone="caution"
          busy={busy}
          onConfirm={() => void stopAll()}
          onCancel={() => setStopping(false)}
        />
      ) : null}
    </div>
  );
}

/** One setting: what it is and does on the left, its value on the right. With `onOpen` the whole row is a button. */
function GroupRow({
  label,
  hint,
  warn = false,
  value,
  onOpen,
  children,
}: {
  label: string;
  hint?: string;
  warn?: boolean;
  value?: string;
  onOpen?(): void;
  children?: ReactNode;
}) {
  const inner = (
    <>
      <span className="gset-text">
        <span className="gset-label">{label}</span>
        {hint ? <span className={`gset-hint${warn ? " is-warn" : ""}`}>{hint}</span> : null}
      </span>
      {onOpen ? (
        <>
          <span className="gset-value">{value}</span>
          <Icon name="chevronRight" size={14} className="gset-go" />
        </>
      ) : (
        <span className="bset-value">{children}</span>
      )}
    </>
  );
  return onOpen ? (
    <button type="button" className="gset-row" aria-label={`${label}, ${value}`} onClick={onOpen}>
      {inner}
    </button>
  ) : (
    <div className="gset-row">{inner}</div>
  );
}
