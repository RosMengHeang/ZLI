import { latestThoughtLine } from "@zli-v2/client-runtime";
import { memo, useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";

import { useMachine } from "../LinkContext.js";
import { type WorkSummary, workLabel } from "../lib/transcript.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { ShimmerText, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** Steps past this many are summed up rather than listed, so one long turn does not fill the screen. */
const MAX_LISTED = 40;

/**
 * One turn's tool steps as a single quiet, borderless inline line between messages: a tick when every step worked,
 * the count, and the lines the edits changed. While the turn runs, the same line says what the agent is doing and
 * for how long. Tapping expands the steps along a hairline rail.
 */
export const WorkBlock = memo(function WorkBlock({
  work,
  worktreeId,
  threadId,
  live,
}: {
  work: WorkSummary;
  worktreeId?: string | undefined;
  threadId?: string | undefined;
  /** What the agent is doing right now, when this is the running turn. */
  live?: string | undefined;
}) {
  const palette = usePalette();
  const navigation = useNavigation();
  const machine = useMachine();
  const [open, setOpen] = useState(usePrefs().prefs.steps === "open");
  const label = workLabel(work);
  const tone = work.failed > 0 ? palette.tones.red.ink : palette.tones.green.ink;
  const listed = work.steps.slice(-MAX_LISTED);
  return (
    <View style={local.block}>
      <Tappable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${live ? `Working, ${live}` : "Work done"}, ${label}`}
        accessibilityHint={open ? "Hides the steps" : "Lists the steps"}
        onPress={() => setOpen((value) => !value)}
        hitSlop={{ top: 4, bottom: 4 }}
        focusRadius={radius.sm}
        style={({ pressed }) => [local.head, pressed ? { opacity: 0.65 } : null]}
      >
        {live || work.running ? (
          <ActivityIndicator size="small" color={palette.accent} style={local.spinner} />
        ) : (
          <Icon name={work.failed > 0 ? "alert" : "check"} size={14} color={tone} strokeWidth={2.25} />
        )}
        {live ? (
          <View style={local.liveLine}>
            <ShimmerText text={live} style={local.liveText} />
            <Elapsed />
          </View>
        ) : (
          <Text style={[local.label, { color: palette.muted }]} numberOfLines={1}>
            {label}
          </Text>
        )}
        <Icon name={open ? "chevronUp" : "chevronDown"} size={13} color={palette.dim} />
      </Tappable>
      {open ? (
        <View style={[local.steps, { borderColor: palette.border }]}>
          {live ? <Text style={[local.more, { color: palette.dim }]}>{label}</Text> : null}
          {work.steps.length > listed.length ? (
            <Text style={[local.more, { color: palette.dim }]}>
              {`${work.steps.length - listed.length} earlier steps are on the desktop.`}
            </Text>
          ) : null}
          {listed.map((step) => (
            <View key={step.activityId} style={local.step}>
              <View
                style={[
                  local.dot,
                  {
                    backgroundColor:
                      step.status === "failed"
                        ? palette.tones.red.ink
                        : step.status === "running"
                          ? palette.accent
                          : palette.tones.green.ink,
                  },
                ]}
              />
              <Text style={[local.stepText, { color: palette.muted }]} numberOfLines={2}>
                {step.command ??
                  (step.kind === "reasoning" ? (latestThoughtLine(step.text) ?? "Thinking") : step.title)}
              </Text>
              {step.lines ? (
                <Text style={[local.lines, { color: palette.muted }]}>
                  <Text style={{ color: palette.tones.green.ink }}>{`+${step.lines.added}`}</Text>
                  <Text style={{ color: palette.tones.red.ink }}>{` −${step.lines.removed}`}</Text>
                </Text>
              ) : null}
            </View>
          ))}
          {worktreeId && !machine && work.files.length > 0 ? (
            <Tappable
              accessibilityRole="button"
              accessibilityLabel={`Review changes, ${work.files.length} ${work.files.length === 1 ? "file" : "files"}`}
              onPress={() => navigation.push({ name: "changes", worktreeId, ...(threadId ? { threadId } : {}) })}
              focusRadius={radius.sm}
              style={({ pressed }) => [local.review, { backgroundColor: pressed ? palette.overlay : palette.surface }]}
            >
              <Icon name="diff" size={14} color={palette.text} />
              <Text style={[local.reviewText, { color: palette.text }]} numberOfLines={1}>
                {work.files.map((file) => file.split(/[\\/]/u).at(-1)).join(", ")}
              </Text>
              <Icon name="chevronRight" size={14} color={palette.dim} />
            </Tappable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

/** Seconds since this line started showing the turn, as the desktop counts it. */
function Elapsed() {
  const palette = usePalette();
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Text style={[local.elapsed, { color: palette.dim }]} accessibilityElementsHidden>
      {`· ${elapsedLabel(now - startedAt)}`}
    </Text>
  );
}

export function elapsedLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

const local = StyleSheet.create({
  block: { gap: space.xs },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 32,
    paddingVertical: 2,
  },
  spinner: { transform: [{ scale: 0.78 }] },
  label: { ...type.meta, flexShrink: 1, fontFamily: mono },
  liveLine: { flex: 1, flexDirection: "row", alignItems: "center", gap: space.xs + 2, minWidth: 0 },
  liveText: { ...type.footnote, fontWeight: "500", flexShrink: 1 },
  elapsed: { ...type.meta, fontVariant: ["tabular-nums"] },
  steps: {
    borderLeftWidth: 1.5,
    marginLeft: 6,
    paddingLeft: space.md,
    paddingVertical: space.xs,
    gap: 6,
  },
  step: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  dot: { width: 5, height: 5, borderRadius: 2.5, marginTop: 7 },
  stepText: { ...type.meta, fontFamily: mono, flex: 1 },
  lines: { ...type.caption, fontFamily: mono },
  more: { ...type.caption },
  review: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 36,
    marginTop: space.xs,
    paddingHorizontal: space.sm + 2,
    borderRadius: radius.sm,
  },
  reviewText: { ...type.meta, fontFamily: mono, flex: 1 },
});
