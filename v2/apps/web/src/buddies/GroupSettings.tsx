import {
  type BuddyGroup,
  type GroupChanges,
  groupHold,
  groupSpentThisWeek,
  isOpenTask,
  MAX_GROUP_NOTES,
  type RuntimeProjection,
  taskGroup,
  teamDefaults,
} from "@zli-v2/contracts";
import { useState } from "react";

import { ConfirmDialog } from "../review/ConfirmDialog.js";
import { Button } from "../ui/Button.js";
import type { PickerOption } from "../ui/Picker.js";
import { SettingRow, ValuePicker, WriteDialog } from "./BuddyTabs.js";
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
}: {
  projection: RuntimeProjection;
  group: BuddyGroup;
  run: Run;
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
  const stopAll = async () => {
    setBusy(true);
    for (const goal of liveGoals) await run({ type: "goal.stop", goalId: goal.goalId });
    for (const task of openJobs) await run({ type: "task.cancel", taskId: task.taskId });
    setBusy(false);
    setStopping(false);
  };
  return (
    <div className="bset">
      <button type="button" className="bset-here" onClick={() => setWritingNotes(true)}>
        <span className="bset-label">
          Notes <span className="bset-edit">Edit</span>
        </span>
        <span className={`bset-here-text${group.notes?.trim() ? "" : " is-empty"}`}>
          {group.notes?.trim() || "Rules and facts every member follows here, such as: use pnpm, never push to main."}
        </span>
      </button>

      <div className="bset-list">
        <SettingRow label="Reviews">
          <ValuePicker<string>
            label="Reviews"
            value={String(reviews)}
            options={REVIEWS}
            onChange={(value) => void update({ reviewRounds: Number(value) })}
          />
        </SettingRow>
        <SettingRow label="Standup">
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
        </SettingRow>
        <SettingRow label="Weekly budget">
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
        </SettingRow>
      </div>
      {budget > 0 ? (
        <p className={held === "budget" ? "bset-warning" : "buddies-hint"} role="status">
          {held === "budget"
            ? `Limit reached: new work waits. ${money(spent)} spent in the last 7 days.`
            : `${money(spent)} of ${money(budget)} spent in the last 7 days.`}
        </p>
      ) : null}

      <div className="bset-actions">
        <Button
          size="sm"
          icon={group.paused ? "play" : "pause"}
          tooltip={group.paused ? "Take messages and start its work again" : "Hold messages and new work"}
          onClick={() => void update({ paused: !group.paused })}
        >
          {group.paused ? "Resume" : "Pause"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="stop"
          disabled={liveGoals.length === 0 && openJobs.length === 0}
          tooltip="Stop everything the group is working on"
          onClick={() => setStopping(true)}
        >
          Stop all work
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
          busy={busy}
          onConfirm={() => void stopAll()}
          onCancel={() => setStopping(false)}
        />
      ) : null}
    </div>
  );
}
