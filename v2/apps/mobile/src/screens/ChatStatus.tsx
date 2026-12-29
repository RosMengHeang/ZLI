import type { RunningEntry } from "@zli-v2/client-runtime";
import type { ThreadActivityTodo, ThreadProjection } from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";
import {
  Keyboard,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";

import { chatStatusLine, type RunsShown } from "../lib/chatStatus.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { useKeyboardOpen } from "../ui/keyboard.js";
import { currentStep, PlanSteps, PlanTrack } from "./PlanCard.js";
import { RunningEntryRow } from "./Running.js";
import { ChatRuns } from "./RunRows.js";

/** A step that fits on one line. */
const STEP = 37;

/** Below this a phone needs its room for the question itself. */
const TALL = 700;

/**
 * The plan, what runs on the desktop, and the chat's best-of runs, on one line above the message box so the
 * conversation keeps the screen. A tap unfolds all of it in place.
 */
export function ChatStatus({
  plan,
  running,
  runs,
  thread,
  online,
  joined = false,
  asking = false,
}: {
  plan: readonly ThreadActivityTodo[] | undefined;
  running: readonly RunningEntry[];
  runs: readonly RunsShown[];
  thread: ThreadProjection;
  online: boolean;
  /** Sits on the frame around the message box instead of in a box of its own. */
  joined?: boolean;
  /** Heads the card of a question or approval. */
  asking?: boolean;
}) {
  const palette = usePalette();
  const { height } = useWindowDimensions();
  const typing = useKeyboardOpen();
  const [picked, setPicked] = useState<boolean>();
  const scroll = useRef<ScrollViewInstance>(null);
  const places = useRef<number[]>([]);
  const now = plan ? currentStep(plan) : -1;
  // Ends halfway through a step, so a longer list shows that it scrolls.
  const most = asking ? (height >= TALL ? 4.5 : 2.5) * STEP : height * 0.4;
  const reveal = (step: number) => {
    const y = places.current[step];
    // A list whose current step already shows starts at its top. A longer one starts at the step before it.
    if (y !== undefined && y + 2 * STEP > most) {
      scroll.current?.scrollTo({ y: places.current[step - 1] ?? y, animated: false });
    }
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new current step may move a list the person scrolled.
  useEffect(() => reveal(now), [now]);

  const line = chatStatusLine(plan, running, runs);
  if (!line) return null;
  const wanted = picked ?? (asking && line.lead === "plan" && height >= TALL);
  // The keyboard leaves no room for the list.
  const open = wanted && !typing;
  const close = () => setPicked(false);
  const heading = plan ? "Plan" : running.length > 0 ? "Running on the desktop" : "Best of N";
  const done = plan?.filter((todo) => todo.status === "completed").length ?? 0;
  // Folded, the track already says how far the plan is, and the words need the width.
  const count = plan ? (open ? `${done} of ${plan.length} done` : undefined) : open ? undefined : line.count;
  const boxed = !asking && !joined;
  return (
    <View style={boxed ? [local.box, { backgroundColor: palette.surface, borderColor: palette.border }] : null}>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={line.spoken}
        accessibilityState={{ expanded: open }}
        accessibilityHint="Shows or hides the details here"
        onPress={() => {
          if (typing) Keyboard.dismiss();
          setPicked(!open);
        }}
        focusRadius={radius.island}
        style={({ pressed }) => [local.head, pressed ? { opacity: 0.6 } : null]}
      >
        <View style={local.line}>
          <Text
            style={[
              local.text,
              !open && line.lead === "running" ? local.mono : null,
              { color: !open && line.lead === "asking" ? palette.tones.amber.ink : palette.text },
            ]}
            numberOfLines={1}
          >
            {open ? heading : line.text}
          </Text>
          {count ? <Text style={[local.count, { color: palette.muted }]}>{count}</Text> : null}
          {!open && line.running > 0 ? (
            <Text style={[local.count, { color: palette.muted }]}>{line.running} running</Text>
          ) : null}
          {!open && line.runs > 0 ? (
            <View style={local.side}>
              <Icon name="branch" size={14} color={palette.muted} />
              <Text style={[local.count, { color: palette.muted }]}>{line.runs}</Text>
            </View>
          ) : null}
          <Icon name={open ? "chevronUp" : "chevronDown"} size={16} color={palette.muted} />
        </View>
        {plan ? <PlanTrack todos={plan} /> : null}
      </Tappable>
      {open ? (
        <ScrollView ref={scroll} style={{ maxHeight: most }} contentContainerStyle={local.body}>
          {plan ? (
            <PlanSteps
              todos={plan}
              onStepLayout={(step, y) => {
                places.current[step] = y;
                if (step === now) reveal(step);
              }}
            />
          ) : null}
          {running.length > 0 ? (
            <View>
              {plan ? <Text style={[local.section, { color: palette.muted }]}>Running on the desktop</Text> : null}
              {running.map((entry) => (
                <RunningEntryRow key={entry.id} entry={entry} thread={thread} online={online} close={close} />
              ))}
            </View>
          ) : null}
          {runs.length > 0 ? (
            <View>
              {plan || running.length > 0 ? (
                <Text style={[local.section, { color: palette.muted }]}>Best of N</Text>
              ) : null}
              {runs.map(({ group, asking: waiting }) => (
                <ChatRuns key={group.groupId} group={group} asking={waiting} onOpen={close} />
              ))}
            </View>
          ) : null}
        </ScrollView>
      ) : null}
      {asking ? <View style={[local.rule, { backgroundColor: palette.separator }]} /> : null}
    </View>
  );
}

const local = StyleSheet.create({
  box: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  head: {
    justifyContent: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.md,
  },
  line: { flexDirection: "row", alignItems: "center", gap: space.sm },
  // The current step's fill reaches past the words, so its marks start where the heading does.
  body: { paddingHorizontal: space.sm - 2, paddingBottom: space.sm },
  section: { ...type.meta, paddingHorizontal: space.sm, paddingTop: space.md },
  rule: { height: StyleSheet.hairlineWidth, marginHorizontal: space.md + 2 },
  count: { ...type.meta, fontVariant: ["tabular-nums"] },
  text: { ...type.footnote, fontWeight: "600", flex: 1, minWidth: 0 },
  mono: { ...type.meta, fontFamily: mono, fontWeight: "400" },
  side: { flexDirection: "row", alignItems: "center", gap: space.xs + 1 },
});
