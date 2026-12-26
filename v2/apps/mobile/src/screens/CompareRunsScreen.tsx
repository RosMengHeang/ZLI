import type { PhoneRun } from "@zli-v2/contracts";
import { type ReactNode, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkStatus, useRunGroups } from "../LinkContext.js";
import { checksLabel, costLabel, keepWarning, runStatus, timeLabel } from "../lib/runs.js";
import { useNavigation } from "../navigation.js";
import { mono, space, type, usePalette } from "../theme.js";
import { Button, Card, EmptyState, Header, Notice, Sheet, StatusText } from "../ui/components.js";
import { ModelMark, ProviderMark } from "../ui/ProviderMark.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { RunBadge } from "./RunRows.js";

/** The runs of one message, one card each, to see what each did and keep one. */
export function CompareRunsScreen({ groupId }: { groupId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const { state } = useLinkStatus();
  const groups = useRunGroups();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [asking, setAsking] = useState<PhoneRun>();
  const [keeping, setKeeping] = useState<string>();
  const [error, setError] = useState<string>();
  const group = groups?.find((entry) => entry.groupId === groupId);
  const online = state.kind === "online";

  const keep = async (run: PhoneRun) => {
    if (!run.threadId) return;
    setAsking(undefined);
    setError(undefined);
    setKeeping(run.sessionId);
    const answer = await link.keepRun(groupId, run.threadId);
    setKeeping(undefined);
    if (answer.error) setError(answer.error);
    else navigation.replace({ name: "agent", threadId: run.threadId });
  };

  const problem = error ? (
    <Notice tone="error" message={error} action={{ label: "Dismiss", onPress: () => setError(undefined) }} />
  ) : null;
  const warning = group && asking ? keepWarning(group, asking) : undefined;

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        title="Compare runs"
        {...(group ? { subtitle: group.label, subtitleMono: true } : {})}
        onBack={navigation.back}
      />
      <ConnectionBanner />
      {group ? (
        <ScrollView contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}>
          {problem}
          <Text style={[local.prompt, { color: palette.muted }]} numberOfLines={3}>
            {group.prompt}
          </Text>
          {group.runs.map((run) => (
            <RunCard
              key={run.sessionId}
              run={run}
              online={online}
              busy={keeping !== undefined}
              keeping={keeping === run.sessionId}
              onKeep={() => setAsking(run)}
            />
          ))}
        </ScrollView>
      ) : keeping ? (
        <EmptyState busy title="Deleting the other runs" />
      ) : (
        <>
          {problem ? <View style={local.content}>{problem}</View> : null}
          <EmptyState
            title="These runs are gone"
            message="One was kept, or they were deleted on the desktop."
            action={{ label: "Back", onPress: navigation.back }}
          />
        </>
      )}
      <Sheet
        visible={asking !== undefined}
        title={asking ? `Keep run ${asking.number}?` : undefined}
        onClose={() => setAsking(undefined)}
      >
        <View style={local.confirm}>
          <Text style={[local.warning, { color: palette.text }]}>{warning?.message}</Text>
          {warning?.branches.map((branch) => (
            <Text key={branch} style={[local.branch, { color: palette.muted }]}>
              {branch}
            </Text>
          ))}
          <View style={local.buttons}>
            <Button label="Cancel" variant="quiet" grow onPress={() => setAsking(undefined)} />
            <Button
              label={`Keep run ${asking?.number ?? ""}`}
              variant="primary"
              grow
              disabled={!online}
              onPress={() => (asking ? void keep(asking) : undefined)}
            />
          </View>
        </View>
      </Sheet>
    </View>
  );
}

function RunCard({
  run,
  online,
  busy,
  keeping,
  onKeep,
}: {
  run: PhoneRun;
  online: boolean;
  busy: boolean;
  keeping: boolean;
  onKeep: () => void;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const status = runStatus(run.state);
  const { threadId, worktreeId } = run;
  return (
    <Card style={local.card}>
      <View style={local.head}>
        <RunBadge number={run.number} />
        <StatusText label={status.label} tone={status.tone} />
      </View>
      <View style={local.agent}>
        {run.provider ? <ProviderMark provider={run.provider} size={18} color={palette.text} /> : null}
        <Text style={[local.agentName, { color: palette.text }]} numberOfLines={1}>
          {run.agent}
        </Text>
        <ModelMark id={run.model} label={run.modelLabel} size={16} color={palette.muted} />
        <Text style={[local.model, { color: palette.muted }]} numberOfLines={1}>
          {run.modelLabel}
        </Text>
      </View>
      <Text style={[local.branch, { color: palette.muted }]} numberOfLines={2}>
        {run.branch ?? "No branch"}
      </Text>
      <View style={[local.stats, { borderTopColor: palette.separator }]}>
        <Stat label="Files changed">
          <Text style={[local.value, { color: palette.text }]}>{run.files}</Text>
          {run.files > 0 ? (
            <>
              <Text style={[local.value, { color: palette.tones.green.ink }]}>{`+${run.additions}`}</Text>
              <Text style={[local.value, { color: palette.tones.red.ink }]}>{`−${run.deletions}`}</Text>
            </>
          ) : null}
        </Stat>
        <Stat label="Checks">
          <Text
            style={[
              local.value,
              {
                color: !run.checks
                  ? palette.dim
                  : run.checks.failed > 0
                    ? palette.tones.red.ink
                    : palette.tones.green.ink,
              },
            ]}
          >
            {checksLabel(run.checks)}
          </Text>
        </Stat>
        <Stat label="Cost">
          <Text style={[local.value, { color: run.costUsd === undefined ? palette.dim : palette.text }]}>
            {costLabel(run.costUsd)}
          </Text>
        </Stat>
        <Stat label="Time">
          <Text style={[local.value, { color: run.durationMs === undefined ? palette.dim : palette.text }]}>
            {timeLabel(run)}
          </Text>
        </Stat>
      </View>
      <View style={local.buttons}>
        <Button
          label="View diff"
          grow
          disabled={!worktreeId}
          accessibilityLabel={`View diff of run ${run.number}`}
          onPress={() =>
            worktreeId ? navigation.push({ name: "changes", worktreeId, ...(threadId ? { threadId } : {}) }) : undefined
          }
        />
        <Button
          label="Open chat"
          grow
          disabled={!threadId}
          accessibilityLabel={`Open the chat of run ${run.number}`}
          onPress={() => (threadId ? navigation.push({ name: "agent", threadId }) : undefined)}
        />
      </View>
      <Button
        label="Keep this one"
        variant="primary"
        disabled={!online || !threadId || busy || run.state === "running"}
        busy={keeping}
        busyLabel="Keeping"
        accessibilityLabel={`Keep run ${run.number}`}
        accessibilityHint="Asks first, then deletes the other runs."
        onPress={onKeep}
      />
    </Card>
  );
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  const palette = usePalette();
  return (
    <View style={local.stat} accessible>
      <Text style={[local.statLabel, { color: palette.muted }]}>{label}</Text>
      <View style={local.values}>{children}</View>
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, gap: space.md },
  prompt: { ...type.footnote },
  card: { padding: space.lg, gap: space.md },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  agent: { flexDirection: "row", alignItems: "center", gap: space.sm },
  agentName: { ...type.body, fontWeight: "600", flexShrink: 1 },
  model: { ...type.footnote, flex: 1, minWidth: 0 },
  branch: { ...type.caption, fontFamily: mono },
  stats: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: space.sm },
  stat: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md, minHeight: 28 },
  statLabel: { ...type.footnote },
  values: { flexDirection: "row", gap: space.sm, flexShrink: 1 },
  value: { ...type.footnote, fontVariant: ["tabular-nums"] },
  buttons: { flexDirection: "row", gap: space.sm },
  confirm: { paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md },
  warning: { ...type.body },
});
