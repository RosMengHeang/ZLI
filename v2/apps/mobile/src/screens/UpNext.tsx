import type { ThreadQueuedMessage } from "@zli-v2/contracts";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { splitAttachedContext } from "../lib/attachedContext.js";
import { splitAttachedFiles } from "../lib/attachedFiles.js";
import { sendCommand } from "../lib/launch.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { IconButton } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** Messages waiting for the agent's turn to end, in the order they go. Each can go now instead, or be taken back. */
export function UpNext({
  queued,
  online,
  onError,
}: {
  queued: readonly ThreadQueuedMessage[];
  online: boolean;
  onError: (message: string | undefined) => void;
}) {
  const link = useLink();
  const palette = usePalette();
  const [busy, setBusy] = useState<string>();
  const run = async (entry: ThreadQueuedMessage, type: "thread.steer" | "thread.queue.remove", fallback: string) => {
    setBusy(entry.queueId);
    onError(undefined);
    const outcome = await sendCommand(link, { type, threadId: entry.threadId, queueId: entry.queueId }, fallback);
    setBusy(undefined);
    if (!outcome.ok) onError(outcome.error);
  };
  if (queued.length === 0) return null;
  return (
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <View style={local.head}>
        <Icon name="queue" size={15} color={palette.muted} />
        <Text style={[local.headText, { color: palette.muted }]} accessibilityLiveRegion="polite">
          Up next
        </Text>
      </View>
      {queued.map((entry) => (
        <View key={entry.queueId} style={[local.row, { borderTopColor: palette.separator }]}>
          <Text style={[local.text, { color: palette.text }]} numberOfLines={2}>
            {splitAttachedContext(splitAttachedFiles(entry.text).text).body.trim() || entry.text}
          </Text>
          <IconButton
            icon="steer"
            label="Send now and stop this turn"
            variant="plain"
            disabled={!online || busy !== undefined}
            onPress={() => void run(entry, "thread.steer", "The message could not be sent now.")}
          />
          <IconButton
            icon="x"
            label="Take this message back"
            variant="plain"
            disabled={!online || busy !== undefined}
            onPress={() => void run(entry, "thread.queue.remove", "The message could not be taken back.")}
          />
        </View>
      ))}
    </View>
  );
}

const local = StyleSheet.create({
  card: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
  },
  headText: { ...type.meta, fontWeight: "500" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: TAP + 4,
    paddingLeft: space.md,
    paddingRight: space.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  text: { ...type.footnote, flex: 1, paddingVertical: space.xs },
});
