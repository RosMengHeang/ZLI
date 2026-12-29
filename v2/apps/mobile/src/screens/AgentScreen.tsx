import { conversationThreads, latestThread, movedText } from "@zli-v2/client-runtime";
import { savedPermission, startingPermission } from "@zli-v2/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Linking, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { manageAction } from "../lib/board.js";
import { chatDraftKey } from "../lib/drafts.js";
import { sendCommand } from "../lib/launch.js";
import { sideChatOf } from "../lib/sideChat.js";
import { pullRequestLinks } from "../lib/transcript.js";
import {
  agentTitle,
  chatProviders,
  conversationMessages,
  pendingRequests,
  providerName,
  queuedMessages,
  threadStatus,
} from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import {
  AboveKeyboard,
  Button,
  EmptyState,
  Header,
  Notice,
  Sheet,
  SheetOption,
  StatusDot,
  Tappable,
} from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { AgentStack } from "../ui/ProviderMark.js";
import { PullBadge, pullLabel, useWorktreePullRequest } from "../ui/PullBadge.js";
import { useAgentTools } from "./agentTools.js";
import { ChatLog } from "./ChatLog.js";
import { Composer } from "./Composer.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { Devices } from "./Devices.js";
import { HandChatSheet } from "./HandChatSheet.js";
import { useListActions } from "./ListActions.js";
import { PlanCard } from "./PlanCard.js";
import { RequestCard } from "./RequestCard.js";
import { SideChatScreen } from "./SideChatScreen.js";
import { UpNext } from "./UpNext.js";
import { UsageLimitNotice } from "./UsageLimitNotice.js";
import { useInterrupt } from "./useInterrupt.js";
import { useTranscript } from "./useTranscript.js";

/** A chat. One that was opened beside another chat shows as that chat's side chat. */
export function AgentScreen({ threadId }: { threadId: string }) {
  const main = useLinkSnapshot().projection?.threads.find((thread) => thread.threadId === threadId)?.forkOf;
  return main ? <SideChatScreen mainId={main} /> : <ChatScreen threadId={threadId} />;
}

function ChatScreen({ threadId: openedId }: { threadId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const projection = snapshot.projection;
  // The chat may have moved to another agent since, here or on the desktop, so the screen follows it.
  const thread = projection && latestThread(projection.threads, openedId);
  const threadId = thread?.threadId ?? openedId;
  const [error, setError] = useState<string>();
  const [pullsOpen, setPullsOpen] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const closeDevices = useCallback(() => setDevicesOpen(false), []);
  const [handing, setHanding] = useState(false);
  const [topBarHeight, setTopBarHeight] = useState(insets.top + 62);
  const [dockHeight, setDockHeight] = useState(insets.bottom + 124);
  const tools = useAgentTools(threadId, setError);
  const actions = useListActions(setError);
  const { items, liveLabel, plan } = useTranscript(projection, thread);
  const { interrupting, interrupt } = useInterrupt(thread, setError);
  // The agents before it first, so the one that has the chat now is the one a new connection asks for again.
  const chain =
    projection && thread
      ? conversationThreads(thread, projection.threads)
          .map((entry) => entry.threadId)
          .join(" ")
      : threadId;
  useEffect(() => {
    for (const id of chain.split(" ")) link.viewThread(id);
  }, [link, chain]);
  const links = useMemo(
    () => (projection && thread ? pullRequestLinks(conversationMessages(projection, thread)) : []),
    [projection, thread],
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
  const queued = queuedMessages(projection, threadId);
  const online = snapshot.state.kind === "online";
  const ended = thread.status === "stopped" || thread.status === "failed";
  const running = thread.status === "working";
  const manage = manageAction(projection, thread);
  const moveChat = async (command: { type: string } & Record<string, unknown>) => {
    const outcome = await sendCommand(link, command, "That did not reach the desktop.");
    setError(outcome.ok ? undefined : outcome.error);
  };
  const otherLinks = links.filter((url) => url !== pullRequest?.url);
  const pullCount = (pullRequest ? 1 : 0) + otherLinks.length;

  const openPulls = () => {
    if (pullCount > 1) setPullsOpen(true);
    else if (pullRequest && worktree) navigation.push({ name: "pull", worktreeId: worktree.worktreeId });
    else if (otherLinks[0]) void Linking.openURL(otherLinks[0]).catch(() => {});
  };

  const said = items.some(
    (item) => item.kind === "message" && item.message.threadId === threadId && item.message.role !== "system",
  );
  const waiting = snapshot.switches?.find(
    (change) => change.threadId === threadId || change.startedThreadId === threadId,
  );
  // The desktop starts a stopped agent again when a message arrives, if the agent kept its conversation.
  const moved = thread.move && thread.move.state !== "waiting" ? thread.move : undefined;
  const over = moved !== undefined || (ended && thread.providerSessionId === undefined && !waiting);
  // An agent that took the chat over reads the conversation so far with its first message.
  const needsContext = thread.continues !== undefined && !said && queued.length === 0;
  const hasSide = sideChatOf(projection, threadId) !== undefined;
  const askAside = () => navigation.push({ name: "side", mainId: threadId });
  const canSide = said && !ended;
  /** For a desktop too old to move a chat itself: the new agent starts without the conversation. */
  const switchAgent = async (nextProvider: string, nextModel: string | undefined, nextAccountId?: string) => {
    if (!worktree) return;
    setError(undefined);
    const nextThreadId = newId();
    const outcome = await sendCommand(
      link,
      {
        type: "thread.start",
        threadId: nextThreadId,
        worktreeId: worktree.worktreeId,
        provider: nextProvider,
        cwd: worktree.path,
        sessionId: thread.sessionId ?? newId(),
        permissionMode:
          nextProvider === thread.provider
            ? savedPermission(thread.provider, thread.permissionMode)
            : startingPermission(nextProvider, savedPermission(thread.provider, thread.permissionMode)),
        shareWorktree: true,
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextAccountId && nextAccountId !== "usual" ? { accountId: nextAccountId } : {}),
      },
      "Could not switch agent on the desktop.",
    );
    if (outcome.ok) {
      navigation.replace({ name: "agent", threadId: nextThreadId });
    } else {
      setError(outcome.error);
    }
  };

  return (
    <AboveKeyboard>
      <View
        pointerEvents="box-none"
        onLayout={(event) => setTopBarHeight(event.nativeEvent.layout.height)}
        style={[local.topBar, { paddingTop: insets.top + 8 }]}
      >
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={navigation.back}
          focusRadius={radius.round}
          style={({ pressed }) => [
            local.topBtn,
            {
              backgroundColor: pressed ? palette.overlay : palette.surface,
              borderColor: palette.border,
            },
          ]}
        >
          <Icon name="arrowLeft" size={18} color={palette.text} />
        </Tappable>
        <View style={local.topCenterWrap}>
          <View style={[local.topCenter, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <View style={local.topTitleRow}>
              <AgentStack
                providers={chatProviders(projection, thread)}
                size={14}
                color={palette.text}
                ringColor={palette.surface}
              />
              <Text accessibilityRole="header" style={[local.topTitle, { color: palette.text }]} numberOfLines={1}>
                {name}
              </Text>
            </View>
            <View style={local.where}>
              <StatusDot tone={status.tone} />
              <Text style={[local.branch, { color: palette.dim }]} numberOfLines={1}>
                {worktree?.branch ?? "No branch"}
              </Text>
              {pullCount > 0 ? (
                <PullBadge
                  pullRequest={pullRequest}
                  firstLink={otherLinks[0]}
                  more={pullCount - 1}
                  onPress={openPulls}
                />
              ) : null}
            </View>
          </View>
        </View>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`More for ${name}`}
          accessibilityHint="Changes, terminal, devices, side chat, rename, stop and remove"
          disabled={!online && tools.length === 0}
          onPress={() =>
            actions.openAgentMenu(thread, name, providerName(thread.provider, projection.providers), [
              ...tools,
              ...(online
                ? [{ label: "Devices", icon: "smartphone" as const, onPress: () => setDevicesOpen(true) }]
                : []),
              ...(canSide
                ? [
                    {
                      label: "Side chat",
                      icon: "message" as const,
                      description: hasSide ? "Return to the side chat" : "Ask an aside without interrupting",
                      onPress: askAside,
                    },
                  ]
                : []),
              ...(manage && online
                ? [
                    {
                      label: manage.label,
                      icon: "users" as const,
                      description: manage.description,
                      onPress: () => void moveChat(manage.command),
                    },
                  ]
                : []),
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
          focusRadius={radius.round}
          style={({ pressed }) => [
            local.topBtn,
            {
              backgroundColor: pressed ? palette.overlay : palette.surface,
              borderColor: palette.border,
              opacity: !online && tools.length === 0 ? 0.4 : 1,
            },
          ]}
        >
          <Icon name="more" size={18} color={palette.text} />
        </Tappable>
      </View>
      <ChatLog
        topInset={topBarHeight}
        bottomInset={dockHeight}
        threadId={threadId}
        worktreeId={thread.worktreeId}
        items={items}
        running={running}
        liveLabel={liveLabel}
        turnId={thread.activeTurnId}
        nameOf={(id) => {
          const sender = projection.threads.find((candidate) => candidate.threadId === id);
          return sender && agentTitle(sender, projection.providers);
        }}
        empty={
          <EmptyState
            icon="message"
            title={`Give ${name} a task`}
            message={ended ? "This conversation has no messages." : "Write below. The agent works on the desktop."}
          />
        }
        tail={
          <>
            {requests.map(({ request }) => (
              <RequestCard key={request.requestId} request={request} provider={thread.provider} />
            ))}
            {thread.usageLimit && !running ? (
              <UsageLimitNotice thread={thread} limit={thread.usageLimit} online={online} onError={setError} />
            ) : null}
            {thread.errorMessage ? (
              <Notice tone="error" title="The agent reported an error" message={thread.errorMessage} />
            ) : null}
            <UpNext queued={queued} online={online} onError={setError} />
          </>
        }
      />
      <View
        pointerEvents="box-none"
        onLayout={(event) => setDockHeight(event.nativeEvent.layout.height)}
        style={[local.dock, { paddingBottom: insets.bottom + space.sm }]}
      >
        <ConnectionBanner />
        {plan ? <PlanCard todos={plan} /> : null}
        {error ? <Notice tone="error" message={error} /> : null}
        {over ? (
          <View style={[local.ended, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Text style={[local.endedText, { color: palette.muted }]}>
              {moved
                ? movedText(moved)
                : `${thread.status === "failed" ? "This agent failed." : "This agent stopped."} Start a new chat to keep working.`}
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
            key={threadId}
            draftKey={chatDraftKey(thread, projection.threads)}
            thread={thread}
            queued={queued}
            waiting={waiting}
            movesChats={snapshot.switches !== undefined}
            needsContext={needsContext}
            name={name}
            provider={projection.providers?.find((entry) => entry.provider === thread.provider)}
            allProviders={projection.providers}
            hasMessages={said}
            online={online}
            running={running}
            interrupting={interrupting}
            onInterrupt={interrupt}
            onSwitchAgent={online && worktree ? switchAgent : undefined}
            onError={setError}
          />
        )}
      </View>
      {devicesOpen && <Devices close={closeDevices} />}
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
    </AboveKeyboard>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  topBar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingBottom: 10,
  },
  topBtn: {
    width: 44,
    height: 44,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  topCenterWrap: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
  },
  topCenter: {
    minHeight: 44,
    maxWidth: "100%",
    alignItems: "center",
    justifyContent: "center",
    gap: 1,
    paddingHorizontal: 16,
    paddingVertical: 5,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000",
    shadowOpacity: 0.06,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  topTitleRow: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, maxWidth: "100%" },
  topTitle: { fontSize: 14.5, lineHeight: 18, fontWeight: "600", letterSpacing: -0.2, flexShrink: 1 },
  where: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, maxWidth: "100%" },
  branch: { flexShrink: 1, fontFamily: mono, ...type.caption },
  dock: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    paddingHorizontal: space.md,
    paddingTop: space.xs,
    gap: space.sm,
  },
  ended: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, padding: space.lg, gap: space.md },
  endedText: { ...type.footnote },
});
