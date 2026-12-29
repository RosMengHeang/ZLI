import { describeApproval, describeQuestions } from "@zli-v2/client-runtime";
import type { ThreadRequestProjection } from "@zli-v2/contracts";
import { type ReactNode, useRef } from "react";
import {
  Keyboard,
  ScrollView,
  type ScrollViewInstance,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { RequestCard } from "./RequestCard.js";

/** How far a pick may move the card to show Send. Further would push the picked answer out of view. */
const NUDGE = 120;

/**
 * What the agent asks, on top of the message box. While the person types a message it folds to one line, so the
 * conversation keeps some room; the answers picked so far stay.
 */
export function NextRequest({
  request,
  provider,
  more,
  folded,
  typing,
  progress,
  onAnswering,
}: {
  request: ThreadRequestProjection;
  provider: string;
  /** Requests that wait behind this one. */
  more: number;
  folded: boolean;
  typing: boolean;
  /** The plan the question belongs to, above it. */
  progress: ReactNode;
  onAnswering: (answering: boolean) => void;
}) {
  const palette = usePalette();
  const { height } = useWindowDimensions();
  const scroll = useRef<ScrollViewInstance>(null);
  const size = useRef({ shown: 0, full: 0 });
  const title =
    request.kind === "approval"
      ? `Needs approval: ${describeApproval(provider, request.payload).title}`
      : (describeQuestions(request.payload)[0]?.question ?? "Question");
  return (
    <>
      <View style={typing ? local.hidden : null}>{progress}</View>
      {folded ? (
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={title}
          accessibilityHint="Closes the keyboard to answer"
          onPress={Keyboard.dismiss}
          focusRadius={radius.composer}
          style={({ pressed }) => [local.row, pressed ? { opacity: 0.7 } : null]}
        >
          <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
            {title}
          </Text>
          <Icon name="chevronDown" size={16} color={palette.muted} />
        </Tappable>
      ) : null}
      <ScrollView
        ref={scroll}
        style={folded ? local.hidden : { maxHeight: height * (typing ? 0.44 : 0.5) }}
        // The answer field and Send are last in the card, so a long question scrolls to them above the keyboard.
        onLayout={({ nativeEvent }) => {
          size.current.shown = nativeEvent.layout.height;
          if (typing && !folded) scroll.current?.scrollToEnd({ animated: false });
        }}
        onContentSizeChange={(_, full) => {
          size.current.full = full;
        }}
        keyboardShouldPersistTaps="handled"
      >
        <RequestCard
          docked
          request={request}
          provider={provider}
          more={more}
          onAnswering={onAnswering}
          onPick={() => {
            if (size.current.full - size.current.shown <= NUDGE) scroll.current?.scrollToEnd({ animated: true });
          }}
        />
      </ScrollView>
    </>
  );
}

const local = StyleSheet.create({
  hidden: { display: "none" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm + 2,
    minHeight: TAP,
    paddingHorizontal: space.md + 2,
  },
  title: { ...type.footnote, fontWeight: "600", flex: 1, minWidth: 0 },
});
