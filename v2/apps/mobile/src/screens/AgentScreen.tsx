import { useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Linking, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { sideChatOf } from "../lib/sideChat.js";
import { pullRequestLinks } from "../lib/transcript.js";
import {
  agentTitle,
  pendingRequests,
  providerName,
  queuedMessages,
  threadMessages,
  threadStatus,
} from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { Button, EmptyState, Header, IconButton, Notice, Sheet, SheetOption, StatusDot } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { PullBadge, pullLabel, useWorktreePullRequest } from "../ui/PullBadge.js";
import { useAgentTools } from "./agentTools.js";
import { ChatLog } from "./ChatLog.js";
import { Composer } from "./Composer.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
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

function ChatScreen({ threadId }: { threadId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const projection = snapshot.projection;
  const thread = projection?.threads.find((candidate) => candidate.threadId === threadId);
  const [error, setError] = useState<string>();
  const [pullsOpen, setPullsOpen] = useState(false);
  const [handing, setHanding] = useState(false);
  const tools = useAgentTools(threadId, setError);
  const actions = useListActions(setError);
  const { items, liveLabel, plan } = useTranscript(projection, thread);
  const { interrupting, interrupt } = useInterrupt(thread, setError);
  useEffect(() => link.viewThread(threadId), [link, threadId]);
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
  const queued = queuedMessages(projection, threadId);
  const online = snapshot.state.kind === "online";
  const ended = thread.status === "stopped" || thread.status === "failed";
  const running = thread.status === "working";
  const otherLinks = links.filter((url) => url !== pullRequest?.url);
  const pullCount = (pullRequest ? 1 : 0) + otherLinks.length;

  const openPulls = () => {
    if (pullCount > 1) setPullsOpen(true);
    else if (pullRequest && worktree) navigation.push({ name: "pull", worktreeId: worktree.worktreeId });
    else if (otherLinks[0]) void Linking.openURL(otherLinks[0]).catch(() => {});
  };

  const said = items.some((item) => item.kind === "message");
  const askAside = () => navigation.push({ name: "side", mainId: threadId });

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
            accessibilityHint="Side chat, changes, terminal, rename, stop and remove"
            disabled={!online && tools.length === 0}
            onPress={() =>
              actions.openAgentMenu(thread, name, providerName(thread.provider, projection.providers), [
                ...(said && !ended
                  ? [
                      {
                        label: "Side chat",
                        icon: "message" as const,
                        description: sideChatOf(projection, threadId)
                          ? "Open: ask more without adding to this chat"
                          : "Ask about this chat without adding to it",
                        onPress: askAside,
                      },
                    ]
                  : []),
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
      <ChatLog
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
      <View style={[local.dock, { paddingBottom: insets.bottom + space.sm }]}>
        {plan ? <PlanCard todos={plan} /> : null}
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
            hasMessages={said}
            online={online}
            running={running}
            interrupting={interrupting}
            onInterrupt={interrupt}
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

const local = StyleSheet.create({
  screen: { flex: 1 },
  subtitle: { flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0, alignSelf: "stretch" },
  where: { flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 },
  branch: { flexShrink: 1, fontFamily: mono, ...type.caption },
  dock: { paddingHorizontal: space.md, paddingTop: space.xs, gap: space.sm },
  ended: { borderRadius: radius.island, padding: space.lg, gap: space.md },
  endedText: { ...type.footnote },
});
