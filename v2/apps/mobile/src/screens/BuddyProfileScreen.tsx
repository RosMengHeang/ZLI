import { scheduleLabel } from "@zli-v2/client-runtime";
import {
  BUDDY_COLORS,
  BUDDY_LOOKS,
  type BuddyEngine,
  BuddyName,
  type BuddyProjection,
  type BuddyQuality,
  FULL_ACCESS_WARNING,
  isOpenTask,
  type PermissionMode,
  permissionProblem,
  type RoutineProjection,
  type RuntimeProjection,
} from "@zli-v2/contracts";
import { type ReactNode, useMemo, useState } from "react";
import { Alert, KeyboardAvoidingView, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { BUDDY_HEX, buddyRows } from "../lib/buddies.js";
import { accessLabel, BUDDY_ACCESS, buddyStats, engineLabel, money, QUALITY_LEVELS, VOICES } from "../lib/buddyTeam.js";
import { sendCommand } from "../lib/launch.js";
import { watchRows } from "../lib/reports.js";
import { installedProviders } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { BuddyFace, moodFor } from "../ui/BuddyFace.js";
import {
  Button,
  EmptyState,
  Field,
  Header,
  Notice,
  Section,
  Segmented,
  Sheet,
  StatusText,
  Tappable,
} from "../ui/components.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";
import { Icon } from "../ui/Icon.js";
import { lookOf, PixelBuddy } from "../ui/PixelBuddy.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { ToggleRow } from "./SettingsPages.js";

type Tab = "activity" | "library" | "settings";
type Run = (command: Record<string, unknown> & { type: string }, fallback: string) => Promise<boolean>;

/**
 * Everything about one buddy, as the desktop's details panel beside its chat: its face, name and focus, the model
 * and how much it may do, then Activity (its track record and what is coming up), Library (what it knows and the
 * lessons waiting for a yes), and Settings.
 */
export function BuddyProfileScreen({ buddyId }: { buddyId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<Tab>("activity");
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState<"look" | "name">();
  const projection = snapshot.projection;
  const row = buddyRows(projection).find((candidate) => candidate.buddy.buddyId === buddyId);

  if (!projection || !row) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="Buddy" onBack={navigation.back} />
        <EmptyState busy={!projection} title={projection ? "This buddy is gone" : "Loading"} />
      </View>
    );
  }

  const { buddy, status } = row;
  const run: Run = async (command, fallback) => {
    setError(undefined);
    const outcome = await sendCommand(link, command, fallback);
    if (!outcome.ok) setError(outcome.error);
    return outcome.ok;
  };
  const focus = buddy.role === "primary" ? `Primary${buddy.title ? ` · ${buddy.title}` : ""}` : buddy.title;

  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header title={buddy.name} onBack={navigation.back} />
      <ScrollView
        contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={local.hero}>
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`Change how ${buddy.name} looks`}
            onPress={() => setEditing("look")}
            focusRadius={radius.round}
            style={({ pressed }) => [local.face, pressed ? { opacity: 0.7 } : null]}
          >
            <BuddyFace buddy={buddy} size={104} mood={moodFor(status.tone)} />
            <View style={[local.faceEdit, { backgroundColor: palette.primary, borderColor: palette.canvas }]}>
              <Icon name="pencil" size={13} color={palette.primaryInk} />
            </View>
          </Tappable>
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`${buddy.name}, rename`}
            onPress={() => setEditing("name")}
            focusRadius={radius.sm}
            style={({ pressed }) => [local.nameRow, pressed ? { opacity: 0.6 } : null]}
          >
            <Text style={[local.name, { color: palette.text }]}>{buddy.name}</Text>
            <Icon name="pencil" size={15} color={palette.dim} />
          </Tappable>
          {focus ? <Text style={[local.focus, { color: palette.muted }]}>{focus}</Text> : null}
          <View style={local.pills}>
            {status.tone === "green" || status.tone === "neutral" ? null : (
              <StatusText label={status.label} tone={status.tone} />
            )}
            <View style={[local.pill, { backgroundColor: palette.surface, borderColor: palette.border }]}>
              <Icon name="cpu" size={12} color={palette.muted} />
              <Text style={[local.pillText, { color: palette.text }]} numberOfLines={1}>
                {engineLabel(buddy.engine, projection)}
              </Text>
            </View>
            <View style={[local.pill, { backgroundColor: palette.surface, borderColor: palette.border }]}>
              <Icon name="shieldCheck" size={12} color={palette.muted} />
              <Text style={[local.pillText, { color: palette.text }]}>{accessLabel(buddy.permissionMode)}</Text>
            </View>
          </View>
          <Button
            label={`Message ${buddy.name}`}
            icon="message"
            onPress={() => navigation.push({ name: "buddy", buddyId: buddy.buddyId })}
          />
        </View>

        <Segmented<Tab>
          label="Details"
          value={tab}
          onChange={setTab}
          options={[
            { value: "activity", label: "Activity" },
            { value: "library", label: "Library" },
            { value: "settings", label: "Settings" },
          ]}
        />
        {error ? <Notice tone="error" message={error} /> : null}
        {tab === "activity" ? (
          <ActivityTab buddy={buddy} projection={projection} />
        ) : tab === "library" ? (
          <LibraryTab buddy={buddy} projection={projection} run={run} />
        ) : (
          <SettingsTab buddy={buddy} projection={projection} run={run} onRemoved={() => navigation.tab("buddies")} />
        )}
      </ScrollView>
      <LookSheet buddy={buddy} visible={editing === "look"} onClose={() => setEditing(undefined)} run={run} />
      <NameSheet
        key={editing === "name" ? "open" : "closed"}
        buddy={buddy}
        visible={editing === "name"}
        onClose={() => setEditing(undefined)}
        run={run}
        taken={(name) => buddyRows(projection).some((entry) => entry.buddy.name.toLowerCase() === name.toLowerCase())}
      />
    </KeyboardAvoidingView>
  );
}

/** Its body and color, as the desktop's look editor: each pick shows at once. */
function LookSheet({
  buddy,
  visible,
  onClose,
  run,
}: {
  buddy: BuddyProjection;
  visible: boolean;
  onClose: () => void;
  run: Run;
}) {
  const palette = usePalette();
  const color = BUDDY_HEX[buddy.color];
  const look = lookOf(buddy);
  const update = (changes: Record<string, unknown>) =>
    void run({ type: "buddy.update", buddyId: buddy.buddyId, changes }, "The look was not saved.");
  return (
    <Sheet visible={visible} title={`How ${buddy.name} looks`} onClose={onClose}>
      <View style={local.sheetBody}>
        <View style={local.lookPreview}>
          <View style={[local.lookStage, { backgroundColor: `${color}26` }]}>
            <PixelBuddy look={look} color={color} mood="idle" size={88} />
          </View>
        </View>
        <Text style={[local.heading, { color: palette.muted }]}>Body</Text>
        <View style={local.looks}>
          {BUDDY_LOOKS.map((option) => {
            const on = option === look;
            return (
              <Tappable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                accessibilityLabel={option}
                onPress={() => update({ look: option })}
                focusRadius={radius.md}
                style={[
                  local.lookTile,
                  {
                    backgroundColor: on ? palette.surface : palette.well,
                    borderColor: on ? palette.accent : "transparent",
                  },
                ]}
              >
                <PixelBuddy look={option} color={color} mood="idle" size={40} />
              </Tappable>
            );
          })}
        </View>
        <Text style={[local.heading, { color: palette.muted }]}>Color</Text>
        <View style={local.colors}>
          {BUDDY_COLORS.map((option) => {
            const on = option === buddy.color;
            return (
              <Tappable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                accessibilityLabel={option}
                onPress={() => update({ color: option })}
                focusRadius={radius.round}
                style={[local.swatchRing, { borderColor: on ? palette.text : "transparent" }]}
              >
                <View style={[local.swatch, { backgroundColor: BUDDY_HEX[option] }]}>
                  {on ? <Icon name="check" size={14} color="#16151a" strokeWidth={2.5} /> : null}
                </View>
              </Tappable>
            );
          })}
        </View>
        <Button label="Done" variant="primary" onPress={onClose} />
      </View>
    </Sheet>
  );
}

/** Renaming, from a tap on the name, as the desktop edits it in place. */
function NameSheet({
  buddy,
  visible,
  onClose,
  run,
  taken,
}: {
  buddy: BuddyProjection;
  visible: boolean;
  onClose: () => void;
  run: Run;
  taken: (name: string) => boolean;
}) {
  const [name, setName] = useState(buddy.name);
  const trimmed = name.trim();
  const validName = trimmed ? BuddyName.safeParse(trimmed).success : false;
  const problem = !trimmed
    ? "Give it a name."
    : !validName
      ? "Use up to 24 letters, numbers, spaces, - or _."
      : trimmed.toLowerCase() !== buddy.name.toLowerCase() && taken(trimmed)
        ? `Another buddy is already called ${trimmed}.`
        : undefined;
  const save = async () => {
    if (problem) return;
    if (trimmed === buddy.name) {
      onClose();
      return;
    }
    if (
      await run({ type: "buddy.update", buddyId: buddy.buddyId, changes: { name: trimmed } }, "The name was not saved.")
    )
      onClose();
  };
  return (
    <Sheet visible={visible} title="Rename" onClose={onClose}>
      <View style={local.sheetBody}>
        <Field
          label="Name"
          value={name}
          onChangeText={setName}
          maxLength={24}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={() => void save()}
          error={problem && trimmed !== buddy.name ? problem : undefined}
        />
        <Button label="Save" variant="primary" disabled={Boolean(problem)} onPress={() => void save()} />
      </View>
    </Sheet>
  );
}

/** Ticks filled to a share, as the desktop's small tick bars. */
function Ticks({ share, color }: { share: number; color: string }) {
  const palette = usePalette();
  const count = 12;
  const filled = Math.round(Math.max(0, Math.min(1, share)) * count);
  return (
    <View style={local.ticks} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {Array.from({ length: count }, (_, index) => (
        <View
          // biome-ignore lint/suspicious/noArrayIndexKey: ticks are identical and never reorder.
          key={index}
          style={[local.tick, { backgroundColor: index < filled ? color : palette.borderStrong }]}
        />
      ))}
    </View>
  );
}

function ActivityTab({ buddy, projection }: { buddy: BuddyProjection; projection: RuntimeProjection }) {
  const palette = usePalette();
  const navigation = useNavigation();
  const stats = useMemo(() => buddyStats(buddy.buddyId, projection.tasks ?? []), [buddy.buddyId, projection.tasks]);
  const routines = (projection.routines ?? []).filter((routine) => routine.buddyId === buddy.buddyId);
  // Job chats are not under Chats, so this is the way to one that does not ask anything.
  const jobs = (projection.tasks ?? []).flatMap((task) =>
    task.buddyId === buddy.buddyId && isOpenTask(task) && task.threadId ? [{ task, threadId: task.threadId }] : [],
  );
  const finished = stats.done + stats.failed;
  const tiles = [
    {
      label: "Jobs done",
      value: String(stats.done),
      share: stats.done / Math.max(1, finished + stats.open),
      color: palette.accent,
    },
    {
      label: "Went well",
      value: stats.successRate === undefined ? "None yet" : `${Math.round(stats.successRate * 100)}%`,
      share: stats.successRate ?? 0,
      color: palette.tones.green.ink,
    },
    {
      label: "Changes asked",
      value: String(stats.revisions),
      share: stats.done > 0 ? stats.revisions / stats.done : 0,
      color: palette.tones.amber.ink,
    },
    {
      label: "Spent",
      value: money(stats.costUsd),
      share: buddy.budgetUsd ? stats.costUsd / buddy.budgetUsd : 0,
      color: palette.accent,
    },
  ];
  return (
    <View style={local.tab}>
      <Text style={[local.heading, { color: palette.muted }]}>Track record</Text>
      {stats.done === 0 && stats.successRate === undefined ? (
        <Text style={[local.empty, { color: palette.muted }]}>No jobs yet. How its jobs go shows up here.</Text>
      ) : (
        <View style={local.tiles}>
          {tiles.map((tile) => (
            <View key={tile.label} style={local.tile} accessible accessibilityLabel={`${tile.label}, ${tile.value}`}>
              <Text style={[local.tileLabel, { color: palette.muted }]}>{tile.label}</Text>
              <Text style={[local.tileValue, { color: palette.text }]}>{tile.value}</Text>
              <Ticks share={tile.share} color={tile.color} />
            </View>
          ))}
        </View>
      )}
      {stats.models.length > 0 ? (
        <Section title="By model">
          {stats.models.map((entry) => (
            <View key={entry.model} style={local.line}>
              <Text style={[local.lineMain, local.mono, { color: palette.text }]} numberOfLines={1}>
                {entry.model}
              </Text>
              <Text style={[local.lineSide, { color: palette.muted }]}>{`${entry.ok} of ${entry.jobs} went well`}</Text>
            </View>
          ))}
        </Section>
      ) : null}
      {jobs.length > 0 ? (
        <Section title="On now">
          {jobs.map(({ task, threadId }) => (
            <Tappable
              key={task.taskId}
              accessibilityRole="button"
              accessibilityLabel={task.goal}
              accessibilityHint="Opens the job's chat"
              onPress={() => navigation.push({ name: "agent", threadId })}
              focusRadius={radius.md}
              style={({ pressed }) => [local.line, pressed ? { opacity: 0.6 } : null]}
            >
              <Text style={[local.lineMain, local.jobGoal, { color: palette.text }]} numberOfLines={2}>
                {task.goal}
              </Text>
              <Icon name="chevronRight" size={14} color={palette.dim} />
            </Tappable>
          ))}
        </Section>
      ) : null}
      <Text style={[local.heading, { color: palette.muted }]}>Upcoming</Text>
      {routines.length === 0 ? (
        <Text style={[local.empty, { color: palette.muted }]}>
          Nothing on a schedule. Set routines up on the desktop.
        </Text>
      ) : (
        <Section>
          {routines.map((routine) => (
            <View key={routine.routineId} style={local.line}>
              <Icon name="clock" size={16} color={palette.muted} />
              <View style={local.lineText}>
                <Text style={[local.lineMain, { color: palette.text }]} numberOfLines={2}>
                  {routine.goal}
                </Text>
                <Text style={[local.lineSide, { color: palette.muted }]}>{triggerLabel(routine)}</Text>
              </View>
              {routine.paused ? <StatusText label="Paused" tone="neutral" /> : null}
            </View>
          ))}
        </Section>
      )}
    </View>
  );
}

function triggerLabel(routine: RoutineProjection): string {
  switch (routine.trigger.kind) {
    case "schedule":
      return scheduleLabel(routine.trigger.cron);
    case "ci_failed":
      return `When CI fails on ${routine.trigger.branch}`;
    case "review_requested":
      return "When you're asked to review";
    case "issue_labeled":
      return `When an issue gets "${routine.trigger.label}"`;
  }
}

function LibraryTab({ buddy, projection, run }: { buddy: BuddyProjection; projection: RuntimeProjection; run: Run }) {
  const palette = usePalette();
  const [note, setNote] = useState("");
  // A note outlives a saved key, so there is nothing to save it for.
  const pastedSecrets = usePastedSecrets({ draft: note, setDraft: setNote, projectId: undefined, online: false });
  const projectName = (id: string | undefined) =>
    id ? projection.projects.find((project) => project.projectId === id)?.name : undefined;
  const add = async () => {
    const text = note.trim();
    if (!text) return;
    const ok = await run(
      { type: "buddy.memory.add", buddyId: buddy.buddyId, note: { noteId: newId(), text, source: "you" } },
      "The note was not kept.",
    );
    if (ok) setNote("");
  };
  return (
    <View style={local.tab}>
      {buddy.pendingMemory.length > 0 ? (
        <>
          <Text style={[local.heading, { color: palette.muted }]}>New lessons</Text>
          {buddy.pendingMemory.map((lesson) => (
            <View
              key={lesson.noteId}
              style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
            >
              <Text style={[local.cardText, { color: palette.text }]}>{lesson.text}</Text>
              <View style={local.cardActions}>
                <Button
                  label="Keep"
                  variant="primary"
                  onPress={() =>
                    void run(
                      { type: "buddy.memory.accept", buddyId: buddy.buddyId, noteId: lesson.noteId },
                      "The lesson was not kept.",
                    )
                  }
                />
                <Button
                  label="Skip"
                  variant="quiet"
                  onPress={() =>
                    void run(
                      { type: "buddy.memory.remove", buddyId: buddy.buddyId, noteId: lesson.noteId },
                      "The lesson was not skipped.",
                    )
                  }
                />
              </View>
            </View>
          ))}
        </>
      ) : null}

      <Text style={[local.heading, { color: palette.muted }]}>What it knows</Text>
      <Section footer="It reads these before every chat and job.">
        {buddy.memory.length === 0 ? (
          <View style={local.line}>
            <Text style={[local.lineMain, { color: palette.muted }]}>Nothing yet.</Text>
          </View>
        ) : (
          buddy.memory.map((entry) => (
            <View key={entry.noteId} style={local.line}>
              <View style={local.lineText}>
                <Text style={[local.lineMain, { color: palette.text }]}>{entry.text}</Text>
                {projectName(entry.projectId) ? (
                  <Text style={[local.lineSide, { color: palette.muted }]}>{projectName(entry.projectId)}</Text>
                ) : null}
              </View>
              <Tappable
                accessibilityRole="button"
                accessibilityLabel={`Forget: ${entry.text}`}
                onPress={() =>
                  void run(
                    { type: "buddy.memory.remove", buddyId: buddy.buddyId, noteId: entry.noteId },
                    "It could not forget that.",
                  )
                }
                hitSlop={8}
                focusRadius={radius.sm}
                style={local.forget}
              >
                <Icon name="x" size={16} color={palette.dim} />
              </Tappable>
            </View>
          ))
        )}
      </Section>
      {pastedSecrets.notice}
      <View style={local.addNote}>
        <View style={local.grow}>
          <Field
            value={note}
            onChangeText={pastedSecrets.onChangeText}
            editable={!pastedSecrets.holding}
            placeholder="Tell it something to remember"
            maxLength={400}
          />
        </View>
        <Button label="Add" disabled={!note.trim()} onPress={() => void add()} />
      </View>

      <Text style={[local.heading, { color: palette.muted }]}>Playbooks</Text>
      {(buddy.playbooks ?? []).length === 0 ? (
        <Text style={[local.empty, { color: palette.muted }]}>
          Steps that worked for a kind of job show up here after it finishes one.
        </Text>
      ) : (
        <Section>
          {(buddy.playbooks ?? []).map((playbook) => (
            <View key={playbook.playbookId} style={local.line}>
              <Icon name="file" size={16} color={palette.muted} />
              <View style={local.lineText}>
                <Text style={[local.lineMain, { color: palette.text }]}>{playbook.title}</Text>
                <Text style={[local.lineSide, { color: palette.muted }]}>
                  {`${playbook.steps.length} ${playbook.steps.length === 1 ? "step" : "steps"}${projectName(playbook.projectId) ? ` · ${projectName(playbook.projectId)}` : ""}`}
                </Text>
              </View>
            </View>
          ))}
        </Section>
      )}
    </View>
  );
}

function SettingsTab({
  buddy,
  projection,
  run,
  onRemoved,
}: {
  buddy: BuddyProjection;
  projection: RuntimeProjection;
  run: Run;
  onRemoved: () => void;
}) {
  const palette = usePalette();
  const [budget, setBudget] = useState(buddy.budgetUsd ? String(buddy.budgetUsd) : "");
  const providers = installedProviders(projection);
  const update = (changes: Record<string, unknown>) =>
    run({ type: "buddy.update", buddyId: buddy.buddyId, changes }, "The change was not saved.");
  const engine = buddy.engine;
  const engineKey = engine.mode === "auto" ? "auto" : engine.provider;
  const agent = engine.mode === "auto" ? undefined : engine.provider;
  const budgetNumber = Number(budget.replace(",", "."));
  const budgetValid =
    budget.trim() === "" || (Number.isFinite(budgetNumber) && budgetNumber >= 0 && budgetNumber <= 100_000);

  const remove = () =>
    Alert.alert(`Remove ${buddy.name}?`, "Its chat and what it knows go too. Jobs it already did stay.", [
      { text: "Keep", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: async () => {
          if (await run({ type: "buddy.archive", buddyId: buddy.buddyId }, "The buddy was not removed.")) onRemoved();
        },
      },
    ]);

  return (
    <View style={local.tab}>
      <Text style={[local.heading, { color: palette.muted }]}>Model</Text>
      <Section>
        <ChoiceLine
          label="Auto"
          description="ZLI picks the agent and model for each job"
          checked={engineKey === "auto"}
          onPress={() => void update({ engine: { mode: "auto" } satisfies BuddyEngine })}
        />
        {providers.map((provider) => (
          <ChoiceLine
            key={provider.provider}
            leading={<ProviderMark provider={provider.provider} size={18} color={palette.text} />}
            label={provider.displayName}
            description={
              engine.mode === "locked" && engine.provider === provider.provider
                ? "Locked to one model"
                : "ZLI picks the model on this agent"
            }
            checked={engineKey === provider.provider}
            onPress={() =>
              void update({
                engine:
                  engine.mode === "locked" && engine.provider === provider.provider
                    ? engine
                    : ({ mode: "prefer", provider: provider.provider } satisfies BuddyEngine),
              })
            }
          />
        ))}
      </Section>
      {engine.mode === "locked"
        ? (() => {
            const discovery = providers.find((entry) => entry.provider === engine.provider);
            const model = discovery?.models?.find((entry) => entry.id === engine.model);
            const levels = model?.reasoningEfforts ?? discovery?.reasoningEfforts ?? [];
            return levels.length > 0 ? (
              <Segmented<string>
                label="Thinking effort"
                value={engine.effort ?? ""}
                onChange={(effort) =>
                  void update({
                    engine: {
                      mode: "locked",
                      provider: engine.provider,
                      ...(engine.model ? { model: engine.model } : {}),
                      ...(effort ? { effort } : {}),
                    } satisfies BuddyEngine,
                  })
                }
                options={[
                  { value: "", label: "Auto" },
                  ...levels.map((level) => ({
                    value: level as string,
                    label: level.slice(0, 1).toUpperCase() + level.slice(1),
                  })),
                ]}
              />
            ) : null;
          })()
        : null}
      {engine.mode === "auto" ? (
        <Segmented<BuddyQuality>
          label="How Auto picks"
          value={engine.quality ?? projection.buddySettings?.quality ?? "balanced"}
          onChange={(quality) => void update({ engine: { mode: "auto", quality } satisfies BuddyEngine })}
          options={QUALITY_LEVELS.map((level) => ({ value: level.value, label: level.label }))}
        />
      ) : null}

      <Text style={[local.heading, { color: palette.muted }]}>Most it may do</Text>
      <Segmented<PermissionMode>
        label="Most it may do"
        value={buddy.permissionMode}
        onChange={(permissionMode) => void update({ permissionMode })}
        options={BUDDY_ACCESS.map((entry) => ({
          value: entry.value,
          label: entry.label,
          disabled: permissionProblem(agent, entry.value) !== undefined,
        }))}
      />
      <Text style={[local.empty, { color: palette.muted }]}>
        {BUDDY_ACCESS.find((entry) => entry.value === buddy.permissionMode)?.description}
      </Text>
      {buddy.permissionMode === "full-access" ? (
        <Text style={[local.empty, { color: palette.tones.amber.ink }]}>{FULL_ACCESS_WARNING}</Text>
      ) : null}
      {permissionProblem(agent, "supervised") ? (
        <Text style={[local.empty, { color: palette.muted }]}>
          {permissionProblem(agent, "supervised")} Choose Read only or Full access.
        </Text>
      ) : null}

      <Text style={[local.heading, { color: palette.muted }]}>Personality</Text>
      <View style={local.voices}>
        {VOICES.map((voice) => {
          const on = (buddy.personality ?? undefined) === voice.value;
          return (
            <Tappable
              key={voice.label}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={`${voice.label}, ${voice.description}`}
              onPress={() => void update({ personality: voice.value ?? "" })}
              focusRadius={radius.round}
              style={[
                local.voice,
                {
                  backgroundColor: on ? palette.primary : palette.surface,
                  borderColor: on ? palette.primary : palette.border,
                },
              ]}
            >
              <Text style={[local.voiceText, { color: on ? palette.primaryInk : palette.text }]}>{voice.label}</Text>
            </Tappable>
          );
        })}
      </View>
      {buddy.personality && !VOICES.some((voice) => voice.value === buddy.personality) ? (
        <Text style={[local.empty, { color: palette.muted }]}>{`In your words: ${buddy.personality}`}</Text>
      ) : null}

      <Text style={[local.heading, { color: palette.muted }]}>Weekly budget</Text>
      <View style={local.addNote}>
        <View style={local.grow}>
          <Field
            value={budget}
            onChangeText={setBudget}
            placeholder="No limit"
            keyboardType="decimal-pad"
            error={budgetValid ? undefined : "Write an amount in dollars, like 20."}
          />
        </View>
        <Button
          label="Save"
          disabled={!budgetValid || (budget.trim() === "" ? !buddy.budgetUsd : budgetNumber === buddy.budgetUsd)}
          onPress={() => void update({ budgetUsd: budget.trim() === "" ? 0 : budgetNumber })}
        />
      </View>

      {buddy.role === "primary" ? (
        <>
          <Text style={[local.heading, { color: palette.muted }]}>Your chats</Text>
          <Section>
            <ToggleRow
              title="Watch my chats"
              subtitle="Reports in its chat when one finishes, fails or needs you"
              value={projection.buddySettings?.watch?.on ?? false}
              onChange={(on) => void run({ type: "buddies.watch.set", on }, "The change was not saved.")}
            />
            {watchRows(projection).map((row) => (
              <View key={row.key} style={local.watchRow}>
                <Text style={[type.footnote, local.grow, { color: palette.muted }]}>{row.title}</Text>
                <Button label={row.action} onPress={() => void run(row.command, "The change was not saved.")} />
              </View>
            ))}
          </Section>
        </>
      ) : null}

      <View style={local.danger}>
        {buddy.role !== "primary" ? (
          <Button
            label="Make Primary"
            icon="star"
            onPress={() =>
              Alert.alert(
                `Make ${buddy.name} the Primary?`,
                "The Primary plans goals and hands the parts to the team.",
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Make Primary",
                    onPress: () =>
                      void run({ type: "buddy.setPrimary", buddyId: buddy.buddyId }, "It was not made Primary."),
                  },
                ],
              )
            }
          />
        ) : null}
        {buddy.role !== "primary" ? <Button label={`Remove ${buddy.name}`} variant="danger" onPress={remove} /> : null}
      </View>
    </View>
  );
}

function ChoiceLine({
  label,
  description,
  leading,
  checked,
  onPress,
}: {
  label: string;
  description: string;
  leading?: ReactNode;
  checked: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  return (
    <Tappable
      accessibilityRole="radio"
      accessibilityState={{ checked }}
      accessibilityLabel={`${label}, ${description}`}
      onPress={onPress}
      focusRadius={0}
      style={({ pressed }) => [local.line, pressed ? { backgroundColor: palette.raised } : null]}
    >
      {leading ?? <Icon name="gauge" size={18} color={palette.text} />}
      <View style={local.lineText}>
        <Text style={[local.lineMain, { color: palette.text }]}>{label}</Text>
        <Text style={[local.lineSide, { color: palette.muted }]}>{description}</Text>
      </View>
      {checked ? <Icon name="check" size={18} color={palette.accent} strokeWidth={2.5} /> : null}
    </Tappable>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.lg },
  hero: { alignItems: "center", gap: space.sm, paddingVertical: space.md },
  name: { ...type.title, fontWeight: "600" },
  nameRow: { flexDirection: "row", alignItems: "center", gap: space.xs + 2, marginTop: space.xs, padding: space.xs },
  face: { borderRadius: 60 },
  faceEdit: {
    position: "absolute",
    right: 0,
    bottom: 4,
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2.5,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetBody: { paddingHorizontal: space.md, gap: space.md },
  lookPreview: { alignItems: "center" },
  lookStage: { width: 120, height: 120, borderRadius: 60, alignItems: "center", justifyContent: "center" },
  looks: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  lookTile: {
    width: 54,
    height: 54,
    borderRadius: radius.md,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  colors: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
  swatchRing: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  swatch: { width: 30, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center" },
  focus: { ...type.footnote, textAlign: "center" },
  pills: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, marginVertical: space.xs },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: space.sm + 2,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 200,
  },
  pillText: { ...type.caption, fontWeight: "500", flexShrink: 1 },
  tab: { gap: space.md },
  heading: { ...type.meta, fontWeight: "600", marginTop: space.xs },
  empty: { ...type.meta },
  tiles: { flexDirection: "row", flexWrap: "wrap", columnGap: space.xl, rowGap: space.lg },
  tile: { flexBasis: "40%", flexGrow: 1, gap: space.xxs },
  tileLabel: { ...type.caption },
  tileValue: { ...type.title, fontWeight: "600", fontVariant: ["tabular-nums"] },
  ticks: { flexDirection: "row", gap: 2, height: 8, marginTop: space.xs },
  tick: { flex: 1, borderRadius: 1.5 },
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 52,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
  },
  lineText: { flex: 1, minWidth: 0, gap: 1 },
  lineMain: { ...type.footnote, flexShrink: 1 },
  jobGoal: { flex: 1 },
  lineSide: { ...type.caption },
  mono: { fontFamily: mono },
  card: { padding: space.lg, gap: space.md, borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth },
  cardText: { ...type.body },
  cardActions: { flexDirection: "row", gap: space.sm },
  forget: { padding: space.xs, borderRadius: radius.sm },
  addNote: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  grow: { flex: 1 },
  multiline: { minHeight: 96, textAlignVertical: "top" },
  voices: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  voice: {
    minHeight: 36,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  voiceText: { ...type.footnote, fontWeight: "500" },
  watchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
  },
  danger: { gap: space.sm, marginTop: space.md },
});
