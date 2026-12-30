import { type ThreadQueuedMessage, withoutRoutes } from "@zli-v2/contracts";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { splitAttachedContext } from "../lib/attachedContext.js";
import { splitAttachedFiles } from "../lib/attachedFiles.js";
import { sendCommand } from "../lib/launch.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { IconButton, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

const words = (entry: ThreadQueuedMessage) =>
  withoutRoutes(splitAttachedContext(splitAttachedFiles(entry.text).text).body.trim()) || entry.text;

/**
 * Messages waiting for the agent's turn to end, in the order they go: one line with the next of them, which opens the
 * list. Each can go now instead, or be taken back.
 */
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
  const [open, setOpen] = useState(false);
  const run = async (entry: ThreadQueuedMessage, type: "thread.steer" | "thread.queue.remove", fallback: string) => {
    setBusy(entry.queueId);
    onError(undefined);
    const outcome = await sendCommand(link, { type, threadId: entry.threadId, queueId: entry.queueId }, fallback);
    setBusy(undefined);
    if (!outcome.ok) onError(outcome.error);
  };
  const next = queued[0];
  if (!next) return null;
  return (
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <Tappable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Up next, ${queued.length === 1 ? "1 message" : `${queued.length} messages`}, ${words(next)}`}
        accessibilityHint={open ? "Hides them" : "Shows them, to send now or take back"}
        onPress={() => setOpen((value) => !value)}
        focusRadius={radius.island}
        style={({ pressed }) => [local.head, pressed ? { backgroundColor: palette.raised } : null]}
      >
        <Icon name="queue" size={15} color={palette.muted} />
        <Text style={[local.headText, { color: palette.muted }]}>
          {queued.length > 1 ? `Up next · ${queued.length}` : "Up next"}
        </Text>
        <Text style={[local.preview, { color: palette.text }]} numberOfLines={1}>
          {open ? "" : words(next)}
        </Text>
        <Icon name={open ? "chevronUp" : "chevronDown"} size={15} color={palette.dim} />
      </Tappable>
      {open
        ? queued.map((entry) => (
            <View key={entry.queueId} style={[local.row, { borderTopColor: palette.separator }]}>
              <Text style={[local.text, { color: palette.text }]} numberOfLines={4}>
                {words(entry)}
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
          ))
        : null}
    </View>
  );
}

const local = StyleSheet.create({
  card: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: TAP, paddingHorizontal: space.md },
  headText: { ...type.meta, fontWeight: "500", fontVariant: ["tabular-nums"] },
  preview: { ...type.footnote, flex: 1, minWidth: 0 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: TAP + 4,
    paddingLeft: space.md,
    paddingRight: space.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  text: { ...type.footnote, flex: 1, paddingVertical: space.sm },
});
