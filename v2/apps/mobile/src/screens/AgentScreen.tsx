import type { ThreadMessageProjection } from "@zli-v2/contracts";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, KeyboardAvoidingView, Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { listTime } from "../lib/buddies.js";
import { sendCommand } from "../lib/launch.js";
import {
  keepUnchanged,
  lastTurns,
  pullRequestLinks,
  type TranscriptItem,
  transcript,
  turnEnds,
  turnStarts,
} from "../lib/transcript.js";
import {
  agentTitle,
  currentActivity,
  pendingRequests,
  providerName,
  queuedMessages,
  threadMessages,
  threadStatus,
} from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, type, useChatText, usePalette } from "../theme.js";
import {
  Button,
  EmptyState,
  Header,
  IconButton,
  Notice,
  Sheet,
  SheetOption,
  ShimmerText,
  StatusDot,
  Tappable,
} from "../ui/components.js";
import { useCopy } from "../ui/copy.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { PullBadge, pullLabel, useWorktreePullRequest } from "../ui/PullBadge.js";
import { useAgentTools } from "./agentTools.js";
import { Composer } from "./Composer.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { HandChatSheet } from "./HandChatSheet.js";
import { useListActions } from "./ListActions.js";
import { RequestCard } from "./RequestCard.js";
import { UsageLimitNotice } from "./UsageLimitNotice.js";
import { elapsedLabel, WorkBlock } from "./WorkBlock.js";

/** Turns a chat shows before the older ones fold under "Show earlier messages". */
const TURNS_SHOWN = 3;

export function AgentScreen({ threadId }: { threadId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const projection = snapshot.projection;
  const thread = projection?.threads.find((candidate) => candidate.threadId === threadId);
  const [busy, setBusy] = useState<"interrupt">();
  const [error, setError] = useState<string>();
  const [everything, setEverything] = useState(false);
  const [pullsOpen, setPullsOpen] = useState(false);
  const [handing, setHanding] = useState(false);
  const tools = useAgentTools(threadId, setError);
  const actions = useListActions(setError);
  const list = useRef<FlatList<TranscriptItem>>(null);
  const [scrolledUp, setScrolledUp] = useState(false);
  const { copied, copy } = useCopy();

  const lastItems = useRef<TranscriptItem[]>([]);
  const items = useMemo(() => {
    if (!projection) return [];
    const next = transcript(
      threadMessages(projection, threadId),
      (projection.activities ?? []).filter((activity) => activity.threadId === threadId),
    );
    lastItems.current = keepUnchanged(lastItems.current, next);
    return lastItems.current;
  }, [projection, threadId]);
  useEffect(() => link.viewThread(threadId), [link, threadId]);
  const folded = useMemo(
    () => (everything ? { shown: items, hidden: 0 } : lastTurns(items, TURNS_SHOWN)),
    [items, everything],
  );
  const newestFirst = useMemo(() => [...folded.shown].reverse(), [folded]);
  const ends = useMemo(() => turnEnds(items), [items]);
  const starts = useMemo(() => turnStarts(items), [items]);
  const links = useMemo(
    () => (projection ? pullRequestLinks(threadMessages(projection, threadId)) : []),
    [projection, threadId],
  );
  const requests = useMemo(() => pendingRequests(projection, threadId), [projection, threadId]);
  const worktreeId = thread?.worktreeId;
  const pullRequest = useWorktreePullRequest(worktreeId, snapshot.state.kind === "online");

  if (!projection || !thread) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="Chat" onBack={navigation.back} />
        <EmptyState
          {...(projection ? { icon: "message" as const } : {})}
          title={projection ? "This chat is gone" : "Loading the conversation"}
          busy={!projection}
          message={projection ? "Its session was deleted on the desktop." : undefined}
          action={projection ? { label: "Back to the list", onPress: navigation.back } : undefined}
        />
      </View>
    );
  }

  const name = agentTitle(thread, projection.providers);
  const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === thread.worktreeId);
  const status = threadStatus(thread, requests.length);
  const activity = currentActivity(projection, thread);
  const queued = queuedMessages(projection, threadId);
  const online = snapshot.state.kind === "online";
  const ended = thread.status === "stopped" || thread.status === "failed";
  const running = thread.status === "working";
  // The running turn's step line carries the live status, so it is not said twice.
  const lastWork = [...items].reverse().find((item) => item.kind === "work");
  const liveKey = running && lastWork?.kind === "work" && lastWork.work.running ? lastWork.key : undefined;
  const liveLabel = activity?.title ?? "Working";
  // A reply still being written gets its Copy once the turn ends.
  const writingKey = running ? [...items].reverse().find((item) => item.kind === "message")?.key : undefined;
  const otherLinks = links.filter((url) => url !== pullRequest?.url);
  const pullCount = (pullRequest ? 1 : 0) + otherLinks.length;

  const interrupt = async () => {
    setBusy("interrupt");
    setError(undefined);
    const outcome = await sendCommand(
      link,
      { type: "thread.interrupt", threadId, ...(thread.activeTurnId ? { turnId: thread.activeTurnId } : {}) },
      "The agent could not be interrupted.",
    );
    setBusy(undefined);
    if (!outcome.ok) setError(outcome.error);
  };

  const openPulls = () => {
    if (pullCount > 1) setPullsOpen(true);
    else if (pullRequest && worktree) navigation.push({ name: "pull", worktreeId: worktree.worktreeId });
    else if (otherLinks[0]) void Linking.openURL(otherLinks[0]).catch(() => {});
  };

  const queuedLine =
    queued.length === 1
      ? "1 message waits for this turn to end"
      : queued.length > 1
        ? `${queued.length} messages wait for this turn to end`
        : undefined;

  const tail = (
    <View style={local.tail}>
      {requests.map(({ request }) => (
        <RequestCard key={request.requestId} request={request} provider={thread.provider} />
      ))}
      {thread.usageLimit && !running ? (
        <UsageLimitNotice thread={thread} limit={thread.usageLimit} online={online} onError={setError} />
      ) : null}
      {thread.errorMessage ? (
        <Notice tone="error" title="The agent reported an error" message={thread.errorMessage} />
      ) : null}
      {running && !liveKey ? <WorkingStatus key={thread.activeTurnId ?? "turn"} label={liveLabel} /> : null}
      {queuedLine ? (
        <Text style={[local.queued, { color: palette.muted }]} accessibilityLiveRegion="polite">
          {queuedLine}
        </Text>
      ) : null}
    </View>
  );

  const earlier =
    folded.hidden > 0 ? (
      <Tappable
        accessibilityRole="button"
        accessibilityLabel="Show earlier messages"
        onPress={() => setEverything(true)}
        focusRadius={radius.round}
        style={({ pressed }) => [
          local.earlier,
          { backgroundColor: pressed ? palette.overlay : palette.raised, borderColor: palette.border },
        ]}
      >
        <Icon name="chevronUp" size={14} color={palette.muted} />
        <Text style={[local.earlierText, { color: palette.muted }]}>Show earlier messages</Text>
      </Tappable>
    ) : undefined;

  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        title={name}
        leading={<ProviderMark provider={thread.provider} size={22} color={palette.text} />}
        subtitle={
          <View style={local.subtitle}>
            <View style={local.where} accessible accessibilityLabel={`${status.label}, ${worktree?.branch ?? ""}`}>
              <StatusDot tone={status.tone} />
              <Icon name="branch" size={13} color={palette.muted} />
              <Text style={[local.branch, { color: palette.muted }]} numberOfLines={1}>
                {worktree?.branch ?? "No branch"}
              </Text>
            </View>
            {pullCount > 0 ? (
              <PullBadge pullRequest={pullRequest} firstLink={otherLinks[0]} more={pullCount - 1} onPress={openPulls} />
            ) : null}
          </View>
        }
        onBack={navigation.back}
        actions={
          <IconButton
            icon="more"
            label={`More for ${name}`}
            variant="plain"
            accessibilityHint="Changes, terminal, rename, stop and remove"
            disabled={!online && tools.length === 0}
            onPress={() =>
              actions.openAgentMenu(thread, name, providerName(thread.provider, projection.providers), [
                ...tools,
                ...((projection.buddies ?? []).some((buddy) => !buddy.archived)
                  ? [
                      {
                        label: "Hand to a buddy",
                        icon: "users" as const,
                        description: "A buddy or group reads this chat and carries on",
                        onPress: () => setHanding(true),
                      },
                    ]
                  : []),
              ])
            }
          />
        }
      />
      <ConnectionBanner />
      {items.length === 0 ? (
        <ScrollView contentContainerStyle={local.transcript} keyboardShouldPersistTaps="handled">
          <EmptyState
            icon="message"
            title={`Give ${name} a task`}
            message={ended ? "This conversation has no messages." : "Write below. The agent works on the desktop."}
          />
          {tail}
        </ScrollView>
      ) : (
        <View style={local.screen}>
          <FlatList
            ref={list}
            inverted
            data={newestFirst}
            keyExtractor={(item) => item.key}
            renderItem={({ item }) =>
              item.kind === "work" ? (
                <WorkBlock
                  work={item.work}
                  worktreeId={thread.worktreeId}
                  threadId={threadId}
                  live={item.key === liveKey ? liveLabel : undefined}
                />
              ) : (
                <Message
                  message={item.message}
                  time={starts.get(item.key)}
                  copyable={ends.has(item.key) && item.key !== writingKey}
                  copied={copied === item.key}
                  onCopy={copy}
                />
              )
            }
            contentContainerStyle={local.transcript}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={tail}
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
      )}
      <View style={[local.dock, { paddingBottom: insets.bottom + space.sm }]}>
        {error ? <Notice tone="error" message={error} /> : null}
        {ended ? (
          <View style={[local.ended, { backgroundColor: palette.surface }]}>
            <Text style={[local.endedText, { color: palette.muted }]}>
              {thread.status === "failed" ? "This agent failed." : "This agent stopped."} Start a new chat to keep
              working.
            </Text>
            <Button
              label="New chat"
              icon="squarePen"
              variant="primary"
              disabled={!online}
              onPress={() =>
                navigation.replace({ name: "start", ...(worktree ? { projectId: worktree.projectId } : {}) })
              }
            />
          </View>
        ) : (
          <Composer
            thread={thread}
            name={name}
            provider={projection.providers?.find((entry) => entry.provider === thread.provider)}
            hasMessages={items.some((item) => item.kind === "message")}
            online={online}
            running={running}
            interrupting={busy === "interrupt"}
            onInterrupt={() => void interrupt()}
            onError={setError}
          />
        )}
      </View>
      <Sheet visible={pullsOpen} title="Pull requests" subtitle={name} onClose={() => setPullsOpen(false)}>
        {pullRequest && worktree ? (
          <SheetOption
            icon="pullRequest"
            label={pullRequest.title ?? `#${pullRequest.number}`}
            description={`#${pullRequest.number} · ${worktree.branch} · this chat's branch`}
            onPress={() => {
              setPullsOpen(false);
              navigation.push({ name: "pull", worktreeId: worktree.worktreeId });
            }}
          />
        ) : null}
        {otherLinks.map((url) => (
          <SheetOption
            key={url}
            icon="external"
            label={pullLabel(url)}
            description="Opened in this chat, on another branch"
            onPress={() => {
              setPullsOpen(false);
              void Linking.openURL(url).catch(() => {});
            }}
          />
        ))}
      </Sheet>
      {actions.sheets}
      <HandChatSheet
        visible={handing}
        chat={{
          id: thread.threadId,
          title: name,
          project: projection.projects.find((entry) => entry.projectId === worktree?.projectId)?.name,
        }}
        onClose={() => setHanding(false)}
      />
    </KeyboardAvoidingView>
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

const Message = memo(function Message({
  message,
  time,
  copyable,
  copied,
  onCopy,
}: {
  message: ThreadMessageProjection;
  time: string | undefined;
  copyable: boolean;
  copied: boolean;
  onCopy: (text: string, key: string) => void;
}) {
  const palette = usePalette();
  const chatText = useChatText();
  const attachments = message.attachments ?? [];
  const note =
    attachments.length === 0 ? undefined : (
      <View style={local.attachments}>
        {attachments.map((attachment, index) => (
          <View
            // biome-ignore lint/suspicious/noArrayIndexKey: two attachments can share a name, and the list never reorders.
            key={index}
            style={[local.attachment, { backgroundColor: palette.overlay }]}
          >
            <Icon name={attachment.mimeType.startsWith("image/") ? "image" : "copy"} size={14} color={palette.muted} />
            <Text style={[local.attachmentName, { color: palette.muted }]} numberOfLines={1}>
              {attachment.name}
            </Text>
          </View>
        ))}
      </View>
    );
  const text = message.text.trim() ? message.text : undefined;

  if (message.role === "user") {
    const stamp = listTime(time);
    return (
      <View style={local.asked}>
        {stamp ? (
          <Text style={[local.stamp, { color: palette.dim }]} accessibilityElementsHidden>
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
          {note}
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
        <Text style={[local.meta, local.from, { color: palette.muted }]}>From another agent</Text>
      ) : null}
      {text ? <Markdown text={text} size={chatText} /> : null}
      {note}
      {copyable && text ? (
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={copied ? "Copied" : "Copy this reply"}
          onPress={() => onCopy(message.text, message.messageId)}
          hitSlop={8}
          focusRadius={radius.sm}
          style={({ pressed }) => [local.copy, pressed ? { backgroundColor: palette.raised } : null]}
        >
          <Icon name={copied ? "check" : "copy"} size={14} color={copied ? palette.tones.green.ink : palette.dim} />
          <Text style={[local.copyText, { color: copied ? palette.tones.green.ink : palette.dim }]}>
            {copied ? "Copied" : "Copy"}
          </Text>
        </Tappable>
      ) : null}
    </View>
  );
});

const local = StyleSheet.create({
  screen: { flex: 1 },
  subtitle: { flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0, alignSelf: "stretch" },
  where: { flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 },
  branch: { flexShrink: 1, fontFamily: mono, ...type.caption },

  transcript: { paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.lg, flexGrow: 1 },
  tail: { gap: space.md },
  working: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 24 },
  workingLabel: { ...type.footnote },
  workingTime: { ...type.footnote, fontVariant: ["tabular-nums"] },
  queued: { ...type.footnote },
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
  dock: { paddingHorizontal: space.md, paddingTop: space.xs, gap: space.sm },
  ended: { borderRadius: radius.island, padding: space.lg, gap: space.md },
  endedText: { ...type.footnote },
  asked: { gap: space.sm },
  stamp: { ...type.caption, textAlign: "center", fontVariant: ["tabular-nums"] },
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "86%",
    gap: space.xs,
    paddingHorizontal: space.lg,
    paddingVertical: space.md - 2,
    borderRadius: 20,
    borderBottomRightRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  reply: { alignSelf: "stretch", gap: space.xs },
  copy: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 5,
    minHeight: 30,
    marginLeft: -space.xs,
    paddingHorizontal: space.xs,
    borderRadius: radius.sm,
  },
  copyText: { ...type.caption, fontWeight: "500" },
  from: { fontWeight: "600" },
  system: { flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingHorizontal: space.xs },
  systemText: { flex: 1 },
  meta: { ...type.meta },
  steered: { flexDirection: "row", alignItems: "center", gap: space.xs },
  steeredText: { ...type.caption },
  jump: { position: "absolute", right: space.lg, bottom: space.md },
  attachments: { flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 },
  attachment: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs + 2,
    maxWidth: "100%",
    paddingHorizontal: space.sm + 2,
    paddingVertical: space.xs + 2,
    borderRadius: radius.sm,
  },
  attachmentName: { ...type.caption, flexShrink: 1 },
});
