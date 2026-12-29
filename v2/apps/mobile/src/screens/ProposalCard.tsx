import { type MobileProposal, proposalCommandLine } from "@zli-v2/contracts";
import { type ComponentRef, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";

import { useLink } from "../LinkContext.js";
import { storedOrder } from "../lib/bidi.js";
import { useNavigation } from "../navigation.js";
import { mono, space, type, usePalette } from "../theme.js";
import { SETTLE_MS, useSettled } from "../ui/Ask.js";
import { Button, Notice } from "../ui/components.js";

/** This close to the end counts as the end. */
const END_SLOP = 8;

/** A command or file change an agent asks for, answered from the phone. Running one opens its terminal. */
export function ProposalCard({
  proposal,
  branch,
  project,
  more = 0,
  online,
}: {
  proposal: MobileProposal;
  /** Where it runs, for a card outside the chat that asked. */
  branch?: string | undefined;
  /** Its project, since two projects can have a branch of the same name. */
  project?: string | undefined;
  /** Proposals that wait behind this one. */
  more?: number;
  online: boolean;
}) {
  const link = useLink();
  const navigation = useNavigation();
  const palette = usePalette();
  const settled = useSettled();
  const [busy, setBusy] = useState<"run" | "dismiss">();
  const [error, setError] = useState<string>();
  const { action, reason, title } = proposal;
  const folder = action.kind === "command" && action.cwd !== "." ? action.cwd : undefined;
  const place = [project, branch, folder && `in ${folder}`].filter(Boolean).join(" \u00b7 ");

  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const seen = useRef({ room: -1, content: -1, offset: 0, wholeAt: Number.POSITIVE_INFINITY });
  /** Part of what would run is still out of sight, and has to be seen first. */
  const [unseen, setUnseen] = useState(false);
  const look = (change: { room?: number; content?: number; offset?: number }) => {
    const now = Object.assign(seen.current, change);
    if (now.wholeAt !== Number.POSITIVE_INFINITY || now.room < 0 || now.content < 0) return;
    const rest = now.content - now.room - now.offset > END_SLOP;
    if (!rest) now.wholeAt = Date.now();
    setUnseen(rest);
  };
  const showMore = () => scroll.current?.scrollTo({ y: seen.current.offset + seen.current.room * 0.85 });

  const answer = async (choice: "run" | "dismiss") => {
    if (!settled()) return;
    // The button said Show more a moment ago, so a second tap on it is not a yes.
    if (choice === "run" && Date.now() - seen.current.wholeAt < SETTLE_MS) return;
    setBusy(choice);
    setError(undefined);
    const result = await link.answerProposal(proposal.proposalId, choice);
    setBusy(undefined);
    if ("error" in result) setError(result.error);
    else if (result.proposal.terminalId) navigation.push({ name: "terminal", terminalId: result.proposal.terminalId });
  };
  const failed = error ?? (proposal.state === "failed" ? (proposal.error ?? "It did not start.") : undefined);

  return (
    <View style={[local.card, { backgroundColor: palette.attention, borderColor: palette.border }]}>
      <View style={local.ask}>
        <View style={local.head}>
          <Text accessibilityRole="header" style={[local.title, { color: palette.text }]}>
            {title}
          </Text>
          {more > 0 ? <Text style={[local.count, { color: palette.muted }]}>{more} more after this</Text> : null}
        </View>
        {place ? <Text style={[local.meta, { color: palette.muted }]}>{place}</Text> : null}
      </View>
      {reason ? <Text style={[local.body, { color: palette.muted }]}>{reason}</Text> : null}
      {action.kind === "file-block" ? (
        <Text style={[local.meta, { color: palette.muted }]}>{`Adds these lines to ${action.file}:`}</Text>
      ) : null}
      <ScrollView
        ref={scroll}
        nestedScrollEnabled
        persistentScrollbar
        style={local.content}
        scrollEventThrottle={50}
        onLayout={({ nativeEvent }) => look({ room: nativeEvent.layout.height })}
        onContentSizeChange={(_width, height) => look({ content: height })}
        onScroll={({ nativeEvent }) => look({ offset: nativeEvent.contentOffset.y })}
      >
        <Text selectable style={[local.code, { color: palette.text }]}>
          {storedOrder(action.kind === "command" ? proposalCommandLine(action) : action.content.trimEnd())}
        </Text>
      </ScrollView>
      {failed ? <Notice tone="error" message={failed} /> : null}
      <View style={local.choices}>
        <View style={local.choice}>
          <Button
            raised
            label="Dismiss"
            busy={busy === "dismiss"}
            disabled={!online || busy === "run"}
            onPress={() => void answer("dismiss")}
          />
        </View>
        <View style={local.choice}>
          {unseen ? (
            <Button raised label="Show more" onPress={showMore} />
          ) : (
            <Button
              label={proposal.state === "failed" ? "Try again" : action.kind === "command" ? "Run" : "Write"}
              variant="primary"
              busy={busy === "run"}
              disabled={!online || busy === "dismiss"}
              onPress={() => void answer("run")}
            />
          )}
        </View>
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  card: { borderRadius: 22, borderWidth: StyleSheet.hairlineWidth, padding: space.lg, gap: space.md },
  ask: { gap: space.xxs },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { ...type.body, fontWeight: "600", lineHeight: 22, flex: 1, minWidth: 0 },
  count: { ...type.meta, fontVariant: ["tabular-nums"] },
  meta: { ...type.meta },
  body: { ...type.footnote, lineHeight: 20 },
  // A file change can be long, and the buttons have to stay on screen.
  content: { maxHeight: 180, flexGrow: 0 },
  code: { fontFamily: mono, ...type.footnote },
  choices: { flexDirection: "row", gap: space.sm },
  choice: { flex: 1 },
});
