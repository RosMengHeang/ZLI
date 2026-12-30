import { elapsedLabel } from "@zli-v2/client-runtime";
import { type ThreadMessageProjection, withoutRoutes } from "@zli-v2/contracts";
import { memo, type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { type AttachedContext, attachedText, splitAttachedContext } from "../lib/attachedContext.js";
import { fileName, splitAttachedFiles } from "../lib/attachedFiles.js";
import { listTime } from "../lib/buddies.js";
import {
  lastTurns,
  sourcesByTurn,
  type TranscriptItem,
  type TurnSources,
  turnEnds,
  turnStarts,
} from "../lib/transcript.js";
import { isSwitchLine } from "../lib/views.js";
import { mono, radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { ChatFiles, PictureGroup } from "../ui/ChatFiles.js";
import { Sheet, SheetOption, ShimmerText, Tappable, useScreenReader } from "../ui/components.js";
import { useCopy } from "../ui/copy.js";
import { Icon } from "../ui/Icon.js";
import { CitationContext, SourcesRow } from "../ui/Links.js";
import { Markdown, SelectableContext } from "../ui/Markdown.js";
import { VisualPage } from "../ui/VisualPage.js";
import { type Quotable, QuoteSheet } from "./QuoteSheet.js";
import { SubAgentsCard } from "./SubAgentsCard.js";
import type { OlderMessages } from "./useOlderMessages.js";
import { WorkBlock } from "./WorkBlock.js";

/** Turns a chat shows before the older ones fold under "Show earlier messages". */
const TURNS_SHOWN = 3;
/** Past this, a user message clamps with "Show all" so a pasted log does not flood the chat. */
const LONG_MESSAGE_LINES = 14;
const LONG_MESSAGE_CHARS = 1_400;
/** How far up the newest message counts as out of sight. */
const FAR_UP = 480;
/** Movement smaller than this does not say which way the person is going. */
const SCROLL_NOISE = 6;

type Held = { text: string; key: string };

/** The way to messages from before the ones the phone has. */
export type Older = Pick<OlderMessages, "more" | "lost" | "loading" | "error" | "load">;

/** Rows after a found message that the chat opens with, and how many more each "Show newer messages" adds. */
const AFTER_FOUND = 8;
const NEWER_STEP = 40;
const KEEP_PLACE = { minIndexForVisible: 0 };
const FOUND_MS = 2_500;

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
  onRegenerate,
  onEdit,
  onQuote,
  replaced,
  older,
  showMessageId,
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
  /** Asks for the last message's answer again. Left out while that cannot be done. */
  onRegenerate?: (() => void) | undefined;
  /** Puts a sent message's words back in the message box. */
  onEdit?: ((text: string, messageId: string) => void) | undefined;
  /** Adds part of a message to the next one. */
  onQuote?: ((text: string, message: Quotable) => void) | undefined;
  /** Rows that a new version of an older message replaced. */
  replaced?: ReadonlySet<string> | undefined;
  older?: Older | undefined;
  /** Opens the chat at this message, for one found by a search. */
  showMessageId?: string | undefined;
}) {
  const palette = usePalette();
  const [everything, setEverything] = useState(showMessageId !== undefined);
  const [quoting, setQuoting] = useState<Quotable>();
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [found, setFound] = useState(showMessageId);
  // A list can only jump to rows it has drawn, so a chat opened at a message far back ends a little after it.
  const [until, setUntil] = useState(() => {
    const at = showMessageId === undefined ? -1 : items.findIndex((item) => item.key === showMessageId);
    return at < 0 ? undefined : items[at + AFTER_FOUND]?.key;
  });
  const touched = useRef(false);
  // Until the end has been reached, newer rows must not move what is being read.
  const [openedBack] = useState(until !== undefined);
  const [atEnd, setAtEnd] = useState(!openedBack);
  // Going back down offers the way to the end. While reading upward it would only cover the text.
  const [jump, setJump] = useState(false);
  const lastY = useRef(0);
  const [held, setHeld] = useState<Held>();
  const [holding, setHolding] = useState(false);
  const readsAloud = useScreenReader();
  const list = useRef<FlatList<TranscriptItem>>(null);
  const { copied, copy } = useCopy();
  const untilAt = until === undefined ? -1 : items.findIndex((item) => item.key === until);
  const cut = untilAt >= 0 && untilAt < items.length - 1;
  const folded = useMemo(
    () =>
      everything ? { shown: cut ? items.slice(0, untilAt + 1) : items, hidden: 0 } : lastTurns(items, TURNS_SHOWN),
    [items, everything, cut, untilAt],
  );
  const lastSent = items.findLast((item) => item.kind === "message" && item.message.role === "user")?.key;
  const [firstSent] = useState(lastSent);
  const [sentBefore, setSentBefore] = useState(lastSent);
  if (lastSent !== sentBefore) {
    setSentBefore(lastSent);
    setUntil(undefined);
    setAtEnd(true);
  }
  // What the person sends is at the end, so the chat goes there. Rows that just came in are drawn first.
  useEffect(() => {
    if (!atEnd || (!openedBack && lastSent === firstSent)) return undefined;
    const go = setTimeout(() => {
      list.current?.scrollToOffset({ offset: 0, animated: false });
      // An instant jump may send no scroll event for where it landed.
      lastY.current = 0;
      setJump(false);
    }, 60);
    return () => clearTimeout(go);
  }, [atEnd, openedBack, lastSent, firstSent]);
  const newestFirst = useMemo(() => [...folded.shown].reverse(), [folded]);
  const ends = useMemo(() => turnEnds(items), [items]);
  const starts = useMemo(() => turnStarts(items), [items]);
  const sources = useMemo(() => sourcesByTurn(items), [items]);
  const lastSaid = items.findLast((item) => item.kind === "message")?.key;
  // Rows are memoized, so what they call must stay the same function.
  const quote = (message: Quotable) => {
    setQuoting(message);
    setQuoteOpen(true);
  };
  const handlers = useRef({ onRegenerate, onEdit, onUse: useReply?.onPress });
  handlers.current = { onRegenerate, onEdit, onUse: useReply?.onPress };
  const [stable] = useState(() => ({
    regenerate: () => handlers.current.onRegenerate?.(),
    edit: (text: string, messageId: string) => handlers.current.onEdit?.(text, messageId),
    quote,
    use: (text: string) => handlers.current.onUse?.(text),
    hold: (message: Held) => {
      setHeld(message);
      setHolding(true);
    },
  }));
  // The running turn's step line carries the live status, so it is not said twice.
  const lastWork = items.findLast((item) => item.kind === "work");
  const liveKey = running && lastWork?.kind === "work" && lastWork.work.running ? lastWork.key : undefined;
  // A reply still being written gets its Copy once the turn ends.
  const writingKey = running ? items.findLast((item) => item.kind === "message")?.key : undefined;

  // The list is upside down, so the end of a row is its first line.
  const seek = () => {
    const index = newestFirst.findIndex((item) => item.key === found);
    if (index >= 0) list.current?.scrollToIndex({ index, viewPosition: 1, animated: false });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the chat opens.
  useEffect(() => {
    if (!found) return undefined;
    // Rows above and below take their real heights as they draw, so the place is found again, unless the person moved.
    const tries = [0, 250, 700].map((wait) =>
      setTimeout(() => {
        if (!touched.current) seek();
      }, wait),
    );
    const done = setTimeout(() => setFound(undefined), FOUND_MS);
    return () => {
      for (const attempt of tries) clearTimeout(attempt);
      clearTimeout(done);
    };
  }, []);

  const foot = cut ? (
    <View style={local.newer}>
      <Tappable
        accessibilityRole="button"
        onPress={() => setUntil(items[untilAt + NEWER_STEP]?.key)}
        focusRadius={radius.round}
        hitSlop={4}
        style={({ pressed }) => [
          local.earlier,
          { backgroundColor: pressed ? palette.overlay : palette.raised, borderColor: palette.border },
        ]}
      >
        <Icon name="chevronDown" size={14} color={palette.muted} />
        <Text style={[local.earlierText, { color: palette.muted }]}>Show newer messages</Text>
      </Tappable>
    </View>
  ) : (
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
    ) : older && (older.more || older.lost) ? (
      <View style={local.older}>
        {older.error ? <Text style={[local.meta, { color: palette.muted }]}>{older.error}</Text> : null}
        {older.more ? (
          <Tappable
            accessibilityRole="button"
            accessibilityState={{ busy: older.loading }}
            disabled={older.loading}
            onPress={older.load}
            focusRadius={radius.round}
            hitSlop={4}
            style={({ pressed }) => [
              local.earlier,
              { backgroundColor: pressed ? palette.overlay : palette.raised, borderColor: palette.border },
            ]}
          >
            {older.loading ? (
              <ActivityIndicator size="small" color={palette.muted} />
            ) : (
              <Icon name="chevronUp" size={14} color={palette.muted} />
            )}
            <Text style={[local.earlierText, { color: palette.muted }]}>
              {older.loading ? "Loading older messages" : older.error ? "Try again" : "Load older messages"}
            </Text>
          </Tappable>
        ) : (
          <Text style={[local.meta, { color: palette.muted }]}>Older messages are no longer stored.</Text>
        )}
      </View>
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
        return <SubAgentsCard agents={item.agents} worktreeId={worktreeId} />;
      case "compacted":
        return <Compacted summary={item.summary} running={running && item.key === items.at(-1)?.key} />;
      case "message":
        return (
          <Message
            message={item.message}
            worktreeId={worktreeId}
            from={item.message.sourceThreadId ? nameOf(item.message.sourceThreadId) : undefined}
            time={starts.get(item.key) ?? item.message.createdAt}
            finished={ends.has(item.key) && item.key !== writingKey}
            copied={copied === item.key}
            onCopy={copy}
            useLabel={useReply?.label}
            onUse={stable.use}
            sources={item.message.turnId ? sources.get(item.message.turnId) : undefined}
            onRegenerate={onRegenerate && item.key === lastSaid ? stable.regenerate : undefined}
            onEdit={onEdit ? stable.edit : undefined}
            onQuote={onQuote ? stable.quote : undefined}
            onHold={stable.hold}
            buttons={readsAloud}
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
        renderItem={({ item }) =>
          replaced?.has(item.key) ? (
            <View style={local.replaced}>
              {item.kind === "message" && item.message.role === "user" ? (
                <Text style={[local.stamp, { color: palette.muted }]}>Replaced by your edit</Text>
              ) : null}
              <View style={local.faded}>{row(item)}</View>
            </View>
          ) : item.key === found ? (
            <View style={[local.found, { backgroundColor: palette.well }]}>{row(item)}</View>
          ) : (
            row(item)
          )
        }
        onScrollBeginDrag={() => {
          touched.current = true;
        }}
        // Before the first rows have their heights. The next try finds them.
        onScrollToIndexFailed={() => {}}
        // Newer rows go in below what is being read, which must not move.
        maintainVisibleContentPosition={!atEnd ? KEEP_PLACE : undefined}
        contentContainerStyle={local.transcript}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={showMessageId ? AFTER_FOUND + 4 : 8}
        maxToRenderPerBatch={6}
        windowSize={7}
        ListHeaderComponent={foot}
        ListFooterComponent={earlier}
        onScroll={({ nativeEvent: { contentOffset } }) => {
          const moved = contentOffset.y - lastY.current;
          if (contentOffset.y <= 1 && !cut && touched.current) setAtEnd(true);
          if (contentOffset.y <= FAR_UP) setJump(false);
          else if (Math.abs(moved) > SCROLL_NOISE) setJump(moved < 0);
          lastY.current = contentOffset.y;
        }}
        scrollEventThrottle={100}
      />
      {jump || cut || (readsAloud && lastY.current > FAR_UP) ? (
        <View style={local.jump} pointerEvents="box-none">
          <Tappable
            accessibilityRole="button"
            accessibilityLabel="Jump to the latest message"
            onPress={() => {
              setUntil(undefined);
              setAtEnd(true);
              if (atEnd) list.current?.scrollToOffset({ offset: 0, animated: true });
            }}
            hitSlop={8}
            focusRadius={radius.round}
            style={({ pressed }) => [
              local.jumpButton,
              { borderColor: palette.border, backgroundColor: pressed ? palette.overlay : palette.surface },
            ]}
          >
            <Icon name="arrowDown" size={15} color={palette.text} />
            <Text style={[local.jumpText, { color: palette.text }]}>Latest</Text>
          </Tappable>
        </View>
      ) : null}
      <Sheet visible={holding} title="Your message" subtitle={held?.text} onClose={() => setHolding(false)}>
        <SheetOption
          icon={copied === held?.key ? "check" : "copy"}
          label={copied === held?.key ? "Copied" : "Copy"}
          onPress={() => {
            if (held) copy(held.text, held.key);
            setTimeout(() => setHolding(false), 450);
          }}
        />
        {onEdit ? (
          <SheetOption
            icon="pencil"
            label="Edit and send again"
            description="Puts the words back in the message box"
            onPress={() => {
              setHolding(false);
              if (held) onEdit(held.text, held.key);
            }}
          />
        ) : null}
        {onQuote ? (
          <SheetOption
            icon="message"
            label="Quote"
            description="Adds part of it to your next message"
            onPress={() => {
              setHolding(false);
              if (held) quote({ messageId: held.key, role: "user", text: held.text });
            }}
          />
        ) : null}
      </Sheet>
      <QuoteSheet
        message={quoting}
        visible={quoteOpen}
        onClose={() => setQuoteOpen(false)}
        onQuote={(text, message) => {
          setQuoteOpen(false);
          onQuote?.(text, message);
        }}
      />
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
      <ActivityIndicator size="small" color={palette.accent} style={local.workingSpinner} />
      <ShimmerText text={label} style={local.workingLabel} />
      <Text style={[local.workingTime, { color: palette.dim }]} accessibilityElementsHidden>
        {`· ${elapsedLabel(now - startedAt)}`}
      </Text>
    </View>
  );
}

/** Where the conversation was compacted. The summary the agent carries on from opens under it. */
const Compacted = memo(function Compacted({ summary, running }: { summary: string | undefined; running: boolean }) {
  const palette = usePalette();
  const chatText = useChatText();
  const [open, setOpen] = useState(false);
  const line = <View style={[local.line, { backgroundColor: palette.border }]} />;
  const label = running ? "Compacting the conversation" : "Conversation compacted";
  return (
    <View style={local.compacted}>
      <Tappable
        accessibilityRole={summary ? "button" : "text"}
        accessibilityLabel={label}
        {...(summary ? { accessibilityState: { expanded: open }, accessibilityHint: "Shows the summary" } : {})}
        disabled={!summary}
        onPress={() => setOpen((value) => !value)}
        focusRadius={radius.sm}
        style={local.divider}
      >
        {line}
        <Text style={[local.meta, { color: palette.muted }]}>{label}</Text>
        {summary ? <Icon name={open ? "chevronUp" : "chevronDown"} size={14} color={palette.muted} /> : null}
        {line}
      </Tappable>
      {open && summary ? <Markdown text={summary} size={chatText} color={palette.muted} /> : null}
    </View>
  );
});

function ContextTag({ section }: { section: AttachedContext }) {
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const label = section.label || section.kind;
  const preview = attachedText(section).trim();
  return (
    <View style={local.contextWrap}>
      <Tappable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${label} context`}
        onPress={() => setOpen((value) => !value)}
        focusRadius={radius.sm}
        style={({ pressed }) => [
          local.contextChip,
          {
            backgroundColor: pressed ? palette.overlay : palette.surface,
            borderColor: palette.border,
          },
        ]}
      >
        <Icon name={section.kind === "quote" ? "message" : "file"} size={12} color={palette.muted} />
        <Text style={[local.contextLabel, { color: palette.text }]} numberOfLines={1}>
          {label}
        </Text>
        <Icon name={open ? "chevronUp" : "chevronDown"} size={12} color={palette.dim} />
      </Tappable>
      {open && preview ? (
        <ScrollView
          nestedScrollEnabled
          style={[local.contextPreview, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          <Text selectable style={[local.contextPreviewText, { color: palette.muted }]}>
            {preview}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  );
}

const UserBubble = memo(function UserBubble({
  message,
  worktreeId,
  time,
  copied,
  onCopy,
  onEdit,
  onHold,
  buttons,
}: {
  message: ThreadMessageProjection;
  worktreeId: string;
  time: string | undefined;
  copied: boolean;
  onCopy: (text: string, key: string) => void;
  onEdit: ((text: string, messageId: string) => void) | undefined;
  onHold: (message: Held) => void;
  /** Shows Copy and Edit under the message, for people who cannot see that it can be held. */
  buttons: boolean;
}) {
  const palette = usePalette();
  const chatText = useChatText();
  const [expanded, setExpanded] = useState(false);
  const stamp = listTime(time);
  const typed = useMemo(() => splitAttachedFiles(message.text), [message.text]);
  const attached = useMemo(() => splitAttachedContext(typed.text), [typed.text]);
  const said = withoutRoutes(attached.body.trim());
  const long = said.length > LONG_MESSAGE_CHARS || said.split("\n").length > LONG_MESSAGE_LINES;
  const extraFiles = useMemo(() => [...new Set([...typed.paths, ...attached.files])], [typed.paths, attached.files]);
  const files =
    message.attachments && message.attachments.length > 0 ? (
      <ChatFiles threadId={message.threadId} files={message.attachments} />
    ) : null;

  return (
    <View style={local.asked}>
      {stamp ? (
        <Text style={[local.stamp, { color: palette.dim }]} accessibilityElementsHidden>
          {stamp}
        </Text>
      ) : null}
      <Pressable
        accessible={false}
        disabled={!said}
        delayLongPress={300}
        onLongPress={() => onHold({ text: said, key: message.messageId })}
        style={({ pressed }) => [local.bubble, { backgroundColor: pressed ? palette.overlay : palette.raised }]}
      >
        {message.steered ? (
          <View style={local.steered}>
            <Icon name="steer" size={12} color={palette.muted} />
            <Text style={[local.steeredText, { color: palette.muted }]}>Sent while it worked</Text>
          </View>
        ) : null}
        {files}
        {extraFiles.length > 0 || attached.skills.length > 0 ? (
          <View style={local.tagRow}>
            {extraFiles.map((path) => (
              <View
                key={path}
                style={[local.smallChip, { backgroundColor: palette.surface, borderColor: palette.border }]}
              >
                <Icon name="file" size={12} color={palette.muted} />
                <Text style={[local.smallChipText, { color: palette.text }]} numberOfLines={1}>
                  {fileName(path)}
                </Text>
              </View>
            ))}
            {attached.skills.map((skill) => (
              <View
                key={skill}
                style={[local.smallChip, { backgroundColor: palette.surface, borderColor: palette.border }]}
              >
                <Text style={[local.smallChipText, { color: palette.muted }]} numberOfLines={1}>
                  {`$${skill}`}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {said ? (
          <View style={long && !expanded ? local.clamped : null}>
            <SelectableContext.Provider value={false}>
              <Markdown text={said} size={chatText} threadId={message.threadId} worktreeId={worktreeId} compactImages />
            </SelectableContext.Provider>
          </View>
        ) : null}
        {long ? (
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "Show less" : "Show all"}
            onPress={() => setExpanded((value) => !value)}
            focusRadius={radius.sm}
            style={local.moreBtn}
          >
            <Text style={[local.moreText, { color: palette.link }]}>{expanded ? "Show less" : "Show all"}</Text>
          </Tappable>
        ) : null}
        {attached.attachments.length > 0 ? (
          <View style={local.contextList}>
            {attached.attachments.map((section, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: attached sections never reorder.
              <ContextTag key={`${section.kind}-${index}`} section={section} />
            ))}
          </View>
        ) : null}
      </Pressable>
      {said && buttons ? (
        <View style={[local.actions, local.askedActions]}>
          <ReplyAction
            icon={copied ? "check" : "copy"}
            label={copied ? "Copied" : "Copy your message"}
            bare
            color={copied ? palette.tones.green.ink : palette.dim}
            onPress={() => onCopy(said, message.messageId)}
          />
          {onEdit ? (
            <ReplyAction
              icon="pencil"
              label="Edit and send again"
              bare
              color={palette.dim}
              onPress={() => onEdit(said, message.messageId)}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const Message = memo(function Message({
  message,
  worktreeId,
  from,
  time,
  finished,
  copied,
  onCopy,
  useLabel,
  onUse,
  sources,
  onRegenerate,
  onEdit,
  onQuote,
  onHold,
  buttons,
}: {
  message: ThreadMessageProjection;
  worktreeId: string;
  from: string | undefined;
  time: string | undefined;
  /** The last reply of a turn that has ended, which is the one worth copying. */
  finished: boolean;
  copied: boolean;
  onCopy: (text: string, key: string) => void;
  useLabel: string | undefined;
  onUse: (text: string) => void;
  /** The pages the message's turn looked at. */
  sources: TurnSources | undefined;
  onRegenerate: (() => void) | undefined;
  onEdit: ((text: string, messageId: string) => void) | undefined;
  onQuote: ((message: Quotable) => void) | undefined;
  onHold: (message: Held) => void;
  buttons: boolean;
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
    return (
      <PictureGroup>
        <UserBubble
          message={message}
          worktreeId={worktreeId}
          time={time}
          copied={copied}
          onCopy={onCopy}
          onEdit={onEdit}
          onHold={onHold}
          buttons={buttons}
        />
      </PictureGroup>
    );
  }

  if (message.role === "system") {
    return (
      <View style={[local.system, { backgroundColor: palette.well, borderColor: palette.border }]}>
        {isSwitchLine(message) ? null : <Icon name="alert" size={14} color={palette.muted} />}
        <Text selectable style={[local.meta, local.systemText, { color: palette.muted }]}>
          {text ?? "Attached files."}
        </Text>
      </View>
    );
  }

  const fromAgent = message.role === "agent";

  return (
    <CitationContext.Provider value={sources?.citations}>
      <PictureGroup>
        <View style={[local.reply, fromAgent ? [local.agentQuote, { borderLeftColor: palette.borderStrong }] : null]}>
          {fromAgent ? (
            <Text style={[local.meta, local.from, { color: palette.muted }]}>{`From ${from ?? "another agent"}`}</Text>
          ) : null}
          {text ? (
            <Markdown text={text} size={chatText} threadId={message.threadId} worktreeId={worktreeId} showImages />
          ) : null}
          {files}
          {visual?.kind === "image" && visual.caption ? (
            <Text style={[local.meta, { color: palette.muted }]}>{visual.caption}</Text>
          ) : null}
          {visual?.kind === "html" ? <VisualPage message={message} visual={visual} /> : null}
          {finished && sources ? <SourcesRow sources={sources.sources} /> : null}
          {finished && text ? (
            <View style={local.actions}>
              <ReplyAction
                icon={copied ? "check" : "copy"}
                label={copied ? "Copied" : "Copy"}
                color={copied ? palette.tones.green.ink : palette.muted}
                onPress={() => onCopy(message.text, message.messageId)}
              />
              {onQuote && message.role === "assistant" ? (
                <ReplyAction
                  icon="message"
                  label="Quote"
                  color={palette.muted}
                  onPress={() => onQuote({ messageId: message.messageId, role: "assistant", text })}
                />
              ) : null}
              {onRegenerate ? (
                <ReplyAction icon="reload" label="Regenerate" color={palette.muted} onPress={onRegenerate} />
              ) : null}
              {useLabel ? (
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
      </PictureGroup>
    </CitationContext.Provider>
  );
});

function ReplyAction({
  icon,
  label,
  bare = false,
  color,
  onPress,
}: {
  icon: "check" | "copy" | "arrowUp" | "reload" | "pencil" | "message";
  label: string;
  /** The icon alone. The label is still read aloud. */
  bare?: boolean;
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
      {bare ? null : <Text style={[local.actionText, { color }]}>{label}</Text>}
    </Tappable>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  transcript: { paddingHorizontal: space.lg + 2, paddingVertical: space.md, gap: 18, flexGrow: 1 },
  tail: { gap: space.md },
  working: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: space.sm,
    minHeight: 32,
  },
  workingSpinner: { transform: [{ scale: 0.78 }] },
  workingLabel: { ...type.footnote, fontWeight: "500" },
  workingTime: { ...type.meta, fontVariant: ["tabular-nums"] },
  // Clear of the Latest button, which floats over the end of the list.
  newer: { paddingBottom: TAP + space.sm },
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
  older: { alignItems: "center", gap: space.sm },
  replaced: { gap: space.xs },
  faded: { opacity: 0.55 },
  found: { borderRadius: radius.md, marginHorizontal: -space.sm, padding: space.sm },
  jump: { position: "absolute", left: 0, right: 0, bottom: space.sm, alignItems: "center" },
  jumpButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs + 1,
    minHeight: 34,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000",
    shadowOpacity: 0.16,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  jumpText: { ...type.meta, fontWeight: "600" },
  compacted: { gap: space.sm },
  divider: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 },
  line: { flex: 1, height: StyleSheet.hairlineWidth },
  asked: { gap: space.sm },
  stamp: { ...type.caption, textAlign: "center", fontVariant: ["tabular-nums"] },
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "85%",
    gap: space.sm,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.sm + 2,
    borderRadius: radius.composer,
  },
  tagRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  smallChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: "100%",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  smallChipText: { ...type.caption, fontFamily: mono, flexShrink: 1 },
  moreBtn: { alignSelf: "flex-start", paddingVertical: 2 },
  moreText: { ...type.caption, fontWeight: "600" },
  contextList: { gap: 6 },
  contextWrap: { gap: 6 },
  contextChip: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 6,
    maxWidth: "100%",
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  contextLabel: { ...type.caption, fontWeight: "500", flexShrink: 1 },
  clamped: { maxHeight: 280, overflow: "hidden" },
  contextPreview: {
    maxHeight: 240,
    paddingHorizontal: space.sm + 2,
    paddingVertical: space.sm,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  contextPreviewText: { ...type.caption, fontFamily: mono },
  reply: { alignSelf: "stretch", gap: space.sm },
  agentQuote: {
    borderLeftWidth: 2.5,
    paddingLeft: space.md,
  },
  actions: { flexDirection: "row", gap: space.md },
  askedActions: { alignSelf: "flex-end", marginTop: -space.xs, marginRight: space.xs },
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
  system: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  systemText: { flex: 1 },
  meta: { ...type.meta },
  steered: { flexDirection: "row", alignItems: "center", gap: space.xs },
  steeredText: { ...type.caption },
});
