import type { ThreadProjection } from "@zli-v2/contracts";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";

import { useLink, useLinkStatus, useQuietProjection } from "../LinkContext.js";
import type { FoundProvider } from "../lib/models.js";
import { canStartRuns, DEFAULT_RUNS, firstPick, RUN_COUNTS, type RunPick, resizePicks } from "../lib/runs.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Notice, Segmented, Sheet, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ModelPicker } from "../ui/ModelPicker.js";
import { ModelMark, ProviderMark } from "../ui/ProviderMark.js";

const COUNTS = RUN_COUNTS.map((count) => ({ value: String(count), label: String(count) }));

/** Whether to offer several runs for this chat's message. False offline and with a desktop that cannot start them. */
export function useCanStartRuns(threadId: string): boolean {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => canStartRuns(link.getSnapshot(), threadId));
}

/** Picks the agents that each answer one message in a worktree of their own, so the best answer can be kept. */
export function StartRunsSheet({
  visible,
  thread,
  prompt,
  onClose,
  onStarted,
}: {
  visible: boolean;
  thread: Pick<ThreadProjection, "threadId" | "provider" | "model">;
  prompt: string;
  onClose: () => void;
  /** The desktop took the message and the runs are on their way, so the draft can go. */
  onStarted: () => void;
}) {
  const link = useLink();
  const { state } = useLinkStatus();
  const projection = useQuietProjection();
  const palette = usePalette();
  const providers = useMemo(
    () => (projection?.providers ?? []).filter((entry): entry is FoundProvider => entry.status === "found"),
    [projection?.providers],
  );
  const fill = firstPick(thread, providers);
  const [count, setCount] = useState(DEFAULT_RUNS);
  const [picks, setPicks] = useState<readonly RunPick[]>([]);
  const [picking, setPicking] = useState<number>();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const online = state.kind === "online";
  const rows = fill ? resizePicks(picks, count, fill) : [];
  const picked = picking === undefined ? undefined : rows[picking];

  useEffect(() => {
    if (!visible) return;
    setCount(DEFAULT_RUNS);
    setPicks([]);
    setPicking(undefined);
    setError(undefined);
  }, [visible]);

  const start = async () => {
    setStarting(true);
    setError(undefined);
    const answer = await link.startRuns(
      thread.threadId,
      prompt,
      rows.map(({ provider, model }) => ({
        provider: provider as FoundProvider["provider"],
        ...(model ? { model } : {}),
      })),
    );
    setStarting(false);
    if (answer.error) setError(answer.error);
    else onStarted();
  };

  return (
    <Sheet
      visible={visible}
      title="Send to several agents"
      subtitle="Each run works in its own worktree, from the files as they are now. Keep the one you like best."
      onClose={onClose}
    >
      <View style={local.body}>
        <Segmented
          label="Number of runs"
          options={COUNTS}
          value={String(count)}
          onChange={(value) => setCount(Number(value))}
        />
        {rows.length > 0 ? (
          <ScrollView style={local.list} keyboardShouldPersistTaps="handled">
            {rows.map((pick, index) => {
              const provider = providers.find((entry) => entry.provider === pick.provider);
              const model = provider?.models?.find((entry) => entry.id === pick.model)?.label ?? pick.model ?? "Auto";
              const agent = provider?.displayName ?? pick.provider;
              return (
                <Tappable
                  // biome-ignore lint/suspicious/noArrayIndexKey: a run is its number.
                  key={index}
                  accessibilityRole="button"
                  accessibilityLabel={`Run ${index + 1}, ${agent}, ${model}`}
                  accessibilityHint="Changes the agent and model."
                  disabled={starting}
                  onPress={() => setPicking(index)}
                  focusRadius={radius.md}
                  style={({ pressed }) => [
                    local.run,
                    {
                      borderBottomColor: palette.separator,
                      backgroundColor: pressed ? palette.raised : "transparent",
                      opacity: starting ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={[local.number, { color: palette.dim }]}>{index + 1}</Text>
                  <ProviderMark provider={pick.provider} size={18} color={palette.text} />
                  <View style={local.words}>
                    <Text style={[local.agent, { color: palette.text }]} numberOfLines={1}>
                      {agent}
                    </Text>
                    <View style={local.modelLine}>
                      <ModelMark id={pick.model} label={model} size={14} color={palette.muted} />
                      <Text style={[local.model, { color: palette.muted }]} numberOfLines={1}>
                        {model}
                      </Text>
                    </View>
                  </View>
                  <Icon name="chevronRight" size={16} color={palette.dim} />
                </Tappable>
              );
            })}
          </ScrollView>
        ) : (
          <Notice tone="warning" message="No agent on the desktop is ready to start." />
        )}
        {error ? <Notice tone="error" message={error} /> : null}
        <Button
          label={`Start ${count} runs`}
          variant="primary"
          disabled={!online || rows.length === 0 || prompt.trim() === ""}
          busy={starting}
          busyLabel="Starting"
          onPress={() => void start()}
        />
      </View>
      {/* Inside the sheet, because iOS shows a second modal only from within the first. */}
      <ModelPicker
        visible={picked !== undefined}
        onClose={() => setPicking(undefined)}
        providers={providers}
        value={picked ?? { provider: "", model: undefined }}
        onModel={({ provider, model }) => {
          setPicks(rows.map((pick, index) => (index === picking ? { provider, model } : pick)));
          setPicking(undefined);
        }}
        modelOnly
        levels={[]}
        effort={undefined}
        onEffort={() => undefined}
        permission="supervised"
      />
    </Sheet>
  );
}

const local = StyleSheet.create({
  number: { ...type.footnote, width: 12, fontVariant: ["tabular-nums"] },
  body: { paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.md },
  list: { maxHeight: 280 },
  run: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: TAP + space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  words: { flex: 1, minWidth: 0 },
  agent: { ...type.body, fontWeight: "600" },
  modelLine: { flexDirection: "row", alignItems: "center", gap: space.xs },
  model: { ...type.footnote, flex: 1, minWidth: 0 },
});
