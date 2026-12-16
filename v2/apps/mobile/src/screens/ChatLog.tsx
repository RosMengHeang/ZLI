import type { ThreadMessageProjection } from "@zli-v2/contracts";
import { memo, type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, ScrollView, StyleSheet, Text, View } from "react-native";

import { listTime } from "../lib/buddies.js";
import { lastTurns, type TranscriptItem, turnEnds, turnStarts } from "../lib/transcript.js";
import { radius, space, type, useChatText, usePalette } from "../theme.js";
import { ChatFiles } from "../ui/ChatFiles.js";
import { IconButton, ShimmerText, Tappable } from "../ui/components.js";
import { useCopy } from "../ui/copy.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { SubAgentsCard } from "./SubAgentsCard.js";
import { elapsedLabel, WorkBlock } from "./WorkBlock.js";

/** Turns a chat shows before the older ones fold under "Show earlier messages". */
const TURNS_SHOWN = 3;

/** A conversation, newest at the bottom: messages, folded work, sub-agents, and whatever `tail` puts after them. */
export function ChatLog({
  threadId,
  worktreeId,
  items,
  running,
  liveLabel,
  turnId,
  tail,
  empty,
  nameOf,
  useReply,
}: {
  threadId: string;
  worktreeId: string;
  items: readonly TranscriptItem[];
  running: boolean;
  /** What the agent is doing right now. */
  liveLabel: string;
  turnId: string | undefined;
  tail: ReactNode;
  empty: ReactNode;
  /** The name of the agent behind a thread, for a message another agent sent. */
  nameOf: (threadId: string) => string | undefined;
  /** Another thing to do with a reply, beside Copy. */
  useReply?: { label: string; onPress: (text: string) => void } | undefined;
}) {
  const palette = usePalette();
  const [everything, setEverything] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const list = useRef<FlatList<TranscriptItem>>(null);
  const { copied, copy } = useCopy();
  const folded = useMemo(
    () => (everything ? { shown: items, hidden: 0 } : lastTurns(items, TURNS_SHOWN)),
    [items, everything],
  );
  const newestFirst = useMemo(() => [...folded.shown].reverse(), [folded]);
  const ends = useMemo(() => turnEnds(items), [items]);
  const starts = useMemo(() => turnStarts(items), [items]);
  // The running turn's step line carries the live status, so it is not said twice.
  const lastWork = items.findLast((item) => item.kind === "work");
  const liveKey = running && lastWork?.kind === "work" && lastWork.work.running ? lastWork.key : undefined;
  // A reply still being written gets its Copy once the turn ends.
  const writingKey = running ? items.findLast((item) => item.kind === "message")?.key : undefined;

  const foot = (
    <View style={local.tail}>
      {tail}
      {running && !liveKey ? <WorkingStatus key={turnId ?? "turn"} label={liveLabel} /> : null}
    </View>
  );

  if (items.length === 0) {
    return (
      <ScrollView style={local.screen} contentContainerStyle={local.transcript} keyboardShouldPersistTaps="handled">
        {empty}
        {foot}
      </ScrollView>
    );
  }

  const earlier =
    folded.hidden > 0 ? (
      <Tappable
        accessibilityRole="button"
        accessibilityLabel="Show earlier messages"
        onPress={() => setEverything(true)}
        focusRadius={radius.round}
        hitSlop={4}
        style={({ pressed }) => [
          local.earlier,
          { backgroundColor: pressed ? palette.overlay : palette.raised, borderColor: palette.border },
        ]}
      >
        <Icon name="chevronUp" size={14} color={palette.muted} />
        <Text style={[local.earlierText, { color: palette.muted }]}>Show earlier messages</Text>
      </Tappable>
    ) : undefined;

  const row = (item: TranscriptItem): ReactElement => {
    switch (item.kind) {
      case "work":
        return (
          <WorkBlock
            work={item.work}
            worktreeId={worktreeId}
            threadId={threadId}
            live={item.key === liveKey ? liveLabel : undefined}
          />
        );
      case "agents":
        return <SubAgentsCard agents={item.agents} />;
      case "compacted":
        return <Compacted summary={item.summary} />;
      case "message":
        return (
          <Message
            message={item.message}
            from={item.message.sourceThreadId ? nameOf(item.message.sourceThreadId) : undefined}
            time={starts.get(item.key) ?? item.message.createdAt}
            finished={ends.has(item.key) && item.key !== writingKey}
            copied={copied === item.key}
            onCopy={copy}
            useLabel={useReply?.label}
            onUse={useReply?.onPress}
          />
        );
    }
  };

  return (
    <View style={local.screen}>
      <FlatList
        ref={list}
        inverted
        data={newestFirst}
        keyExtractor={(item) => item.key}
        renderItem={({ item }) => row(item)}
        contentContainerStyle={local.transcript}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={8}
        maxToRenderPerBatch={6}
        windowSize={7}
        ListHeaderComponent={foot}
        ListFooterComponent={earlier}
        onScroll={(event) => setScrolledUp(event.nativeEvent.contentOffset.y > 480)}
        scrollEventThrottle={100}
      />
      {scrolledUp ? (
        <View style={local.jump} pointerEvents="box-none">
          <IconButton
            icon="chevronDown"
            label="Jump to the latest message"
            variant="raised"
            onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Shown while a turn has no steps yet; the time counts from when the phone saw the turn start. */
function WorkingStatus({ label }: { label: string }) {
  const palette = usePalette();
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <View style={local.working} accessibilityLiveRegion="polite">
      <ShimmerText text={label} style={local.workingLabel} />
      <Text style={[local.workingTime, { color: palette.dim }]} accessibilityElementsHidden>
        {`· ${elapsedLabel(now - startedAt)}`}
      </Text>
    </View>
  );
}

/** Where the conversation was compacted. The summary the agent carries on from opens under it. */
const Compacted = memo(function Compacted({ summary }: { summary: string | undefined }) {
  const palette = usePalette();
  const chatText = useChatText();
  const [open, setOpen] = useState(false);
  const line = <View style={[local.line, { backgroundColor: palette.border }]} />;
  return (
    <View style={local.compacted}>
      <Tappable
        accessibilityRole={summary ? "button" : "text"}
        accessibilityLabel="Conversation compacted"
        {...(summary ? { accessibilityState: { expanded: open }, accessibilityHint: "Shows the summary" } : {})}
        disabled={!summary}
        onPress={() => setOpen((value) => !value)}
        focusRadius={radius.sm}
        style={local.divider}
      >
        {line}
        <Text style={[local.meta, { color: palette.muted }]}>Conversation compacted</Text>
        {summary ? <Icon name={open ? "chevronUp" : "chevronDown"} size={14} color={palette.muted} /> : null}
        {line}
      </Tappable>
      {open && summary ? <Markdown text={summary} size={chatText} color={palette.muted} /> : null}
    </View>
  );
});

const Message = memo(function Message({
  message,
  from,
  time,
  finished,
  copied,
  onCopy,
  useLabel,
  onUse,
}: {
  message: ThreadMessageProjection;
  from: string | undefined;
  time: string | undefined;
  /** The last reply of a turn that has ended, which is the one worth copying. */
  finished: boolean;
  copied: boolean;
  onCopy: (text: string, key: string) => void;
  useLabel: string | undefined;
  onUse: ((text: string) => void) | undefined;
}) {
  const palette = usePalette();
  const chatText = useChatText();
  const { visual } = message;
  const files =
    message.attachments && message.attachments.length > 0 ? (
      <ChatFiles threadId={message.threadId} files={message.attachments} large={visual?.kind === "image"} />
    ) : null;
  const text = message.text.trim() ? message.text : undefined;

  if (message.role === "user") {
    const stamp = listTime(time);
    return (
      <View style={local.asked}>
        {stamp ? (
          <Text style={[local.stamp, { color: palette.muted }]} accessibilityElementsHidden>
            {stamp}
          </Text>
        ) : null}
        <View style={[local.bubble, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          {message.steered ? (
            <View style={local.steered}>
              <Icon name="steer" size={12} color={palette.muted} />
              <Text style={[local.steeredText, { color: palette.muted }]}>Sent while it worked</Text>
            </View>
          ) : null}
          {text ? (
            <Text selectable style={[chatText, { color: palette.text }]}>
              {text}
            </Text>
          ) : null}
          {files}
        </View>
      </View>
    );
  }

  if (message.role === "system") {
    return (
      <View style={local.system}>
        <Icon name="alert" size={14} color={palette.muted} />
        <Text selectable style={[local.meta, local.systemText, { color: palette.muted }]}>
          {text ?? "Attached files."}
        </Text>
      </View>
    );
  }

  return (
    <View style={local.reply}>
      {message.role === "agent" ? (
        <Text style={[local.meta, local.from, { color: palette.muted }]}>{`From ${from ?? "another agent"}`}</Text>
      ) : null}
      {text ? <Markdown text={text} size={chatText} /> : null}
      {files}
      {visual?.kind === "image" && visual.caption ? (
        <Text style={[local.meta, { color: palette.muted }]}>{visual.caption}</Text>
      ) : null}
      {visual?.kind === "html" ? (
        <View style={[local.page, { backgroundColor: palette.well }]}>
          <Icon name="monitor" size={18} color={palette.muted} />
          <View style={local.pageText}>
            <Text style={[local.pageTitle, { color: palette.text }]} numberOfLines={2}>
              {visual.title}
            </Text>
            <Text style={[local.meta, { color: palette.muted }]}>
              An interactive page. See it in this chat on the desktop.
            </Text>
          </View>
        </View>
      ) : null}
      {finished && text ? (
        <View style={local.actions}>
          <ReplyAction
            icon={copied ? "check" : "copy"}
            label={copied ? "Copied" : "Copy"}
            color={copied ? palette.tones.green.ink : palette.muted}
            onPress={() => onCopy(message.text, message.messageId)}
          />
          {useLabel && onUse ? (
            <ReplyAction
              icon="arrowUp"
              label={useLabel}
              color={palette.muted}
              onPress={() => onUse(message.text.trim())}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

function ReplyAction({
  icon,
  label,
  color,
  onPress,
}: {
  icon: "check" | "copy" | "arrowUp";
  label: string;
  color: string;
  onPress: () => void;
}) {
  const palette = usePalette();
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={8}
      focusRadius={radius.sm}
      style={({ pressed }) => [local.action, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <Icon name={icon} size={14} color={color} />
      <Text style={[local.actionText, { color }]}>{label}</Text>
    </Tappable>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  transcript: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.lg, flexGrow: 1 },
  tail: { gap: space.md },
  working: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 24 },
  workingLabel: { ...type.footnote },
  workingTime: { ...type.footnote, fontVariant: ["tabular-nums"] },
  earlier: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "center",
    gap: space.xs + 2,
    minHeight: 36,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  earlierText: { ...type.footnote, fontWeight: "500" },
  jump: { position: "absolute", right: space.lg, bottom: space.md },
  compacted: { gap: space.sm },
  divider: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 },
  line: { flex: 1, height: StyleSheet.hairlineWidth },
  asked: { gap: space.sm },
  stamp: { ...type.caption, textAlign: "center", fontVariant: ["tabular-nums"] },
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "86%",
    gap: space.sm,
    paddingHorizontal: space.lg,
    paddingVertical: space.md - 2,
    borderRadius: 20,
    borderBottomRightRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  reply: { alignSelf: "stretch", gap: space.sm },
  actions: { flexDirection: "row", gap: space.md },
  action: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 30,
    marginLeft: -space.xs,
    paddingHorizontal: space.xs,
    borderRadius: radius.sm,
  },
  actionText: { ...type.caption, fontWeight: "500" },
  from: { fontWeight: "600" },
  system: { flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingHorizontal: space.xs },
  systemText: { flex: 1 },
  meta: { ...type.meta },
  steered: { flexDirection: "row", alignItems: "center", gap: space.xs },
  steeredText: { ...type.caption },
  page: { flexDirection: "row", gap: space.md, padding: space.md, borderRadius: radius.md },
  pageText: { flex: 1, gap: 2 },
  pageTitle: { ...type.footnote, fontWeight: "600" },
});
