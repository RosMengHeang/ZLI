import type { ThreadProjection } from "@zli-v2/contracts";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink, useMachine } from "../LinkContext.js";
import { sendCommand } from "../lib/launch.js";
import { CONTINUE_MESSAGE, type UsageLimit, usageLimitCopy } from "../lib/usageLimit.js";
import { newId } from "../platform.js";
import { space, type, usePalette } from "../theme.js";
import { Button, Card } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** Ticks every half minute while a reset is ahead, so the countdown stays right. */
export function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** The desktop's usage-limit note: when the plan resets, and whether the agent carries on by itself. */
export function UsageLimitNotice({
  thread,
  limit,
  online,
  onError,
}: {
  thread: ThreadProjection;
  limit: UsageLimit;
  online: boolean;
  onError: (message: string | undefined) => void;
}) {
  const link = useLink();
  // Another machine takes messages from a phone, but not when to resume.
  const elsewhere = useMachine() !== undefined;
  const palette = usePalette();
  const [busy, setBusy] = useState(false);
  const now = useMinuteClock(Boolean(limit.resetsAt));
  const { detail, action } = usageLimitCopy(limit, now);

  const run = async (command: Record<string, unknown> & { type: string }) => {
    setBusy(true);
    onError(undefined);
    const outcome = await sendCommand(link, command, "The desktop did not get that.");
    setBusy(false);
    if (!outcome.ok) onError(outcome.error);
  };

  const button =
    elsewhere && action !== "continue"
      ? undefined
      : action === "resume"
        ? {
            label: "Resume at reset",
            command: { type: "thread.limit.resume", threadId: thread.threadId, autoResume: true },
          }
        : action === "cancel"
          ? {
              label: "Cancel auto-resume",
              command: { type: "thread.limit.resume", threadId: thread.threadId, autoResume: false },
            }
          : action === "continue"
            ? {
                label: "Continue",
                command: { type: "thread.queue", threadId: thread.threadId, queueId: newId(), text: CONTINUE_MESSAGE },
              }
            : undefined;

  return (
    <Card edge={palette.tones.amber.ink}>
      <View style={local.head} accessibilityRole="summary" accessibilityLiveRegion="polite">
        <Icon name="gauge" size={18} color={palette.tones.amber.ink} />
        <View style={local.text}>
          <Text style={[local.title, { color: palette.text }]}>Usage limit reached</Text>
          <Text style={[local.detail, { color: palette.muted }]}>{detail}</Text>
        </View>
      </View>
      {button ? (
        <View style={local.actions}>
          <Button
            label={button.label}
            variant={action === "cancel" ? "secondary" : "primary"}
            busy={busy}
            disabled={!online}
            onPress={() => void run(button.command)}
          />
        </View>
      ) : null}
    </Card>
  );
}

const local = StyleSheet.create({
  head: { flexDirection: "row", gap: space.md, alignItems: "flex-start" },
  text: { flex: 1, gap: 2 },
  title: { ...type.footnote, fontWeight: "600" },
  detail: { ...type.footnote },
  actions: { flexDirection: "row" },
});
