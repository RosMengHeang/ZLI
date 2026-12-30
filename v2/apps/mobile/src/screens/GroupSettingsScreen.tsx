import { type GroupChanges, groupHold, groupSpentThisWeek, MAX_GROUP_NOTES, teamDefaults } from "@zli-v2/contracts";
import { useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { GROUP_BUDGETS, GROUP_REVIEWS, GROUP_STANDUPS, groupRows, groupWork, money } from "../lib/buddyTeam.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { space, type, usePalette } from "../theme.js";
import { Button, EmptyState, Field, Header, Notice, Row, Section, Sheet, SheetOption } from "../ui/components.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";

type Picking = "notes" | "reviews" | "standup" | "budget";

/**
 * How a group works, as the desktop's group Settings tab: notes every member follows, reviews between members, a
 * standup, a weekly budget, and pausing or stopping all its work at once.
 */
export function GroupSettingsScreen({ groupId }: { groupId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [picking, setPicking] = useState<Picking>();
  const [notes, setNotes] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string>();
  const projection = snapshot.projection;
  const entry = groupRows(projection).find((row) => row.group.groupId === groupId);
  const draft = notes ?? entry?.group.notes ?? "";
  // Notes outlive a saved key, so there is nothing to save it for.
  const pastedSecrets = usePastedSecrets({ draft, setDraft: setNotes, projectId: undefined, online: false });

  if (!projection || !entry) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="Group settings" onBack={navigation.back} />
        <EmptyState busy={!projection} title={projection ? "This group is gone" : "Loading the group"} />
      </View>
    );
  }

  const { group } = entry;
  const now = new Date();
  const reviews = group.reviewRounds ?? teamDefaults(projection.buddySettings).reviewRounds;
  const standup = group.standup?.on ? group.standup.cron : undefined;
  const budget = group.budgetUsd ?? 0;
  const spent = groupSpentThisWeek(projection, groupId, now);
  const held = groupHold(projection, group, now);
  const work = groupWork(projection, groupId);
  const pieces = work.goals.length + work.tasks.length;

  const update = async (changes: GroupChanges) => {
    setError(undefined);
    const outcome = await sendCommand(
      link,
      { type: "buddies.group.update", groupId, changes },
      "The change was not saved.",
    );
    if (!outcome.ok) setError(outcome.error);
    return outcome.ok;
  };
  const pick = (changes: GroupChanges) => {
    setPicking(undefined);
    void update(changes);
  };

  const stopAll = async () => {
    setStopping(true);
    setError(undefined);
    for (const goal of work.goals) {
      const outcome = await sendCommand(link, { type: "goal.stop", goalId: goal.goalId }, "Some work did not stop.");
      if (!outcome.ok) setError(outcome.error);
    }
    for (const task of work.tasks) {
      const outcome = await sendCommand(link, { type: "task.cancel", taskId: task.taskId }, "Some work did not stop.");
      if (!outcome.ok) setError(outcome.error);
    }
    setStopping(false);
  };
  const confirmStop = () =>
    Alert.alert(
      "Stop all of the group's work?",
      `${pieces} piece${pieces === 1 ? "" : "s"} of work stop. Finished work and branches stay.`,
      [
        { text: "Keep going", style: "cancel" },
        { text: "Stop all", style: "destructive", onPress: () => void stopAll() },
      ],
    );

  const saveNotes = async () => {
    if (await update({ notes: draft.trim() })) {
      setPicking(undefined);
      setNotes(undefined);
    }
  };

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header title="Group settings" subtitle={group.name} onBack={navigation.back} />
      <ScrollView contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xl }]}>
        {error ? <Notice tone="error" message={error} /> : null}
        <Section
          title="Notes"
          footer="Every member reads these when it answers here and on every job the group starts."
        >
          <Row
            title={group.notes?.trim() || "Add notes"}
            subtitle={group.notes?.trim() ? undefined : "Such as: use pnpm, never push to main."}
            tone={group.notes?.trim() ? "default" : "muted"}
            chevron
            onPress={() => setPicking("notes")}
          />
        </Section>
        <Section
          {...(budget > 0
            ? {
                footer:
                  held === "budget"
                    ? `Limit reached: new work waits. ${money(spent)} spent in the last 7 days.`
                    : `${money(spent)} of ${money(budget)} spent in the last 7 days.`,
              }
            : {})}
        >
          <Row
            title="Reviews"
            detail={GROUP_REVIEWS.find((option) => option.value === reviews)?.label ?? `${reviews} rounds`}
            chevron
            onPress={() => setPicking("reviews")}
          />
          <Row
            title="Standup"
            detail={standup ? (GROUP_STANDUPS.find((option) => option.value === standup)?.label ?? standup) : "Off"}
            chevron
            onPress={() => setPicking("standup")}
          />
          <Row
            title="Weekly budget"
            detail={budget > 0 ? `${money(budget)} a week` : "No limit"}
            chevron
            onPress={() => setPicking("budget")}
          />
        </Section>
        <View style={local.actions}>
          <Button
            label={group.paused ? "Resume" : "Pause"}
            accessibilityHint={
              group.paused ? "Takes messages and starts its work again" : "Holds messages and new work"
            }
            onPress={() => void update({ paused: !group.paused })}
          />
          <Button
            label="Stop all work"
            icon="stop"
            variant="danger"
            busy={stopping}
            disabled={pieces === 0}
            onPress={confirmStop}
          />
        </View>
        {group.paused ? (
          <Text style={[local.hint, { color: palette.muted }]}>Paused: the group takes no messages or new work.</Text>
        ) : null}
      </ScrollView>

      <Sheet visible={picking === "reviews"} title="Reviews" onClose={() => setPicking(undefined)}>
        {GROUP_REVIEWS.map((option) => (
          <SheetOption
            key={option.value}
            label={option.label}
            description={option.description}
            checked={option.value === reviews}
            onPress={() => pick({ reviewRounds: option.value })}
          />
        ))}
      </Sheet>
      <Sheet visible={picking === "standup"} title="Standup" onClose={() => setPicking(undefined)}>
        <SheetOption
          label="Off"
          checked={!standup}
          onPress={() =>
            pick({
              standup: {
                cron: group.standup?.cron ?? "0 9 * * 1-5",
                on: false,
                since: group.standup?.since ?? now.toISOString(),
              },
            })
          }
        />
        {GROUP_STANDUPS.map((option) => (
          <SheetOption
            key={option.value}
            label={option.label}
            description="The lead asks everyone what they did and what is next"
            checked={option.value === standup}
            onPress={() => pick({ standup: { cron: option.value, on: true, since: now.toISOString() } })}
          />
        ))}
      </Sheet>
      <Sheet visible={picking === "budget"} title="Weekly budget" onClose={() => setPicking(undefined)}>
        {GROUP_BUDGETS.map((amount) => (
          <SheetOption
            key={amount}
            label={amount === 0 ? "No limit" : `${money(amount)} a week`}
            checked={amount === budget}
            onPress={() => pick({ budgetUsd: amount })}
          />
        ))}
      </Sheet>
      <Sheet
        visible={picking === "notes"}
        title={`${group.name} notes`}
        onClose={() => {
          setPicking(undefined);
          setNotes(undefined);
          pastedSecrets.drop();
        }}
      >
        <View style={local.sheetBody}>
          {pastedSecrets.notice}
          <Field
            label="Notes"
            value={draft}
            onChangeText={pastedSecrets.onChangeText}
            editable={!pastedSecrets.holding}
            placeholder="Such as: use pnpm, never push to main, ask before changing the API."
            multiline
            maxLength={MAX_GROUP_NOTES}
            style={local.notes}
          />
          <Button
            label="Save"
            variant="primary"
            disabled={draft.trim() === (group.notes ?? "").trim()}
            onPress={() => void saveNotes()}
          />
        </View>
      </Sheet>
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.lg },
  actions: { flexDirection: "row", gap: space.sm },
  hint: { ...type.footnote },
  sheetBody: { paddingHorizontal: space.lg, paddingBottom: space.md, gap: space.md },
  notes: { minHeight: 140, maxHeight: 260, textAlignVertical: "top" },
});
