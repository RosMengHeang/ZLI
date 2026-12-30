import { clipQuoteText, conversationThreads, latestThread, movedText, quoteKey } from "@zli-v2/client-runtime";
import { savedPermission, startingPermission } from "@zli-v2/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Linking, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLink, useLinkSnapshot, useMachine } from "../LinkContext.js";
import { manageAction } from "../lib/board.js";
import { chatName } from "../lib/chatName.js";
import { chatStatusLine } from "../lib/chatStatus.js";
import { compactView } from "../lib/compact.js";
import { addChip } from "../lib/composerChips.js";
import { addToDraft, changeChips, chatDraftKey, readDraft, setDraft, startEdit, takeFailure } from "../lib/drafts.js";
import { editPlan, replacedKeys } from "../lib/editMessage.js";
import { sendCommand } from "../lib/launch.js";
import { APPROVE_TEXT, approveNote, CHANGE_TEXT, planToApprove } from "../lib/planApproval.js";
import { regenerable, regenerateCommand } from "../lib/regenerate.js";
import { sideChatOf } from "../lib/sideChat.js";
import { pullRequestLinks } from "../lib/transcript.js";
import {
  conversationMessages,
  limitState,
  pendingRequests,
  providerName,
  queuedMessages,
  threadStatus,
} from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { NextFrame } from "../ui/Ask.js";
import {
  AboveKeyboard,
  Button,
  EmptyState,
  Header,
  IconButton,
  Notice,
  Sheet,
  SheetOption,
  StatusDot,
} from "../ui/components.js";
import { useKeyboardOpen } from "../ui/keyboard.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { PullBadge, pullLabel, useProjectPullRequests, useWorktreePullRequest } from "../ui/PullBadge.js";
import { useAgentTools } from "./agentTools.js";
import { ChatLog } from "./ChatLog.js";
import { ChatStatus } from "./ChatStatus.js";
import { Composer } from "./Composer.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { Devices } from "./Devices.js";
import { HandChatSheet } from "./HandChatSheet.js";
import { useListActions } from "./ListActions.js";
import { NextRequest } from "./NextStep.js";
import { PlanAnswer } from "./PlanAnswer.js";
import { ProposalCard } from "./ProposalCard.js";
import { useRunning } from "./Running.js";
import { SideChatScreen } from "./SideChatScreen.js";
import { UpNext } from "./UpNext.js";
import { UsageLimitNotice } from "./UsageLimitNotice.js";
import { useInterrupt } from "./useInterrupt.js";
import { useOlderMessages } from "./useOlderMessages.js";
import { markReplaced, useReplaced } from "./useReplaced.js";
import { useTranscript } from "./useTranscript.js";

/** A chat. One that was opened beside another chat shows as that chat's side chat. */
export function AgentScreen({ threadId, messageId }: { threadId: string; messageId?: string }) {
  const main = useLinkSnapshot().projection?.threads.find((thread) => thread.threadId === threadId)?.forkOf;
  const machine = useMachine();
  // Side chats ask the desktop to open one, which a machine connection does not allow.
  return main && !machine ? <SideChatScreen mainId={main} /> : <ChatScreen threadId={threadId} messageId={messageId} />;
}

function ChatScreen({ threadId: openedId, messageId }: { threadId: string; messageId: string | undefined }) {
  const navigation = useNavigation();
  const link = useLink();
  const machine = useMachine();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const typing = useKeyboardOpen();
  const projection = snapshot.projection;
  // The chat may have moved to another agent since, here or on the desktop, so the screen follows it.
  const thread = projection && latestThread(projection.threads, openedId);
  const threadId = thread?.threadId ?? openedId;
  // A new chat whose first message did not go out opens with the reason, and the message back in the box.
  const [error, setError] = useState<string | undefined>(() => takeFailure(openedId));
  const [focusAt, setFocusAt] = useState(0);
  const [approved, setApproved] = useState<string>();
  const [approving, setApproving] = useState(false);
  const [pullsOpen, setPullsOpen] = useState(false);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const closeDevices = useCallback(() => setDevicesOpen(false), []);
  const [handing, setHanding] = useState(false);
  const [answering, setAnswering] = useState(false);
  const regenerating = useRef(false);
  const tools = useAgentTools(threadId, setError);
  const actions = useListActions(setError);
  const { interrupting, interrupt } = useInterrupt(thread, setError);
  // The agents before it first, so the one that has the chat now is the one a new connection asks for again.
  const chain =
    projection && thread
      ? conversationThreads(thread, projection.threads)
          .map((entry) => entry.threadId)
          .join(" ")
      : threadId;
  const older = useOlderMessages(projection, chain);
  const { items, liveLabel, plan } = useTranscript(projection, thread, older.pages);
  const ranges = useReplaced();
  const replaced = useMemo(() => replacedKeys(items, ranges), [items, ranges]);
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
  const chatPulls = useProjectPullRequests(worktreeId, links, snapshot.state.kind === "online");
  const running = useRunning(projection, thread, chain, snapshot.state.kind === "online");

  if (!projection || !thread) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="Chat" onBack={navigation.back} />
        <EmptyState
          {...(projection ? { icon: "message" as const } : {})}
          title={projection ? "This chat is gone" : "Loading the conversation"}
          busy={!projection}
          message={projection ? `Its session was deleted on ${machine?.name ?? "the desktop"}.` : undefined}
          action={projection ? { label: "Back to the list", onPress: navigation.back } : undefined}
        />
      </View>
    );
  }

  const name = chatName(projection, thread);
  const agentName = thread.name?.trim() || providerName(thread.provider, projection.providers);
  const held = limitState(thread);
  const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === thread.worktreeId);
  const status = threadStatus(thread, requests.length);
  const queued = queuedMessages(projection, threadId);
  const online = snapshot.state.kind === "online";
  const ended = thread.status === "stopped" || thread.status === "failed";
  const manage = machine ? undefined : manageAction(projection, thread);
  const moveChat = async (command: { type: string } & Record<string, unknown>) => {
    const outcome = await sendCommand(link, command, "That did not reach the desktop.");
    setError(outcome.ok ? undefined : outcome.error);
  };
  const working = thread.status === "working";
  const otherPulls = chatPulls.filter(({ url }) => url !== pullRequest?.url);
  const pullCount = (pullRequest ? 1 : 0) + otherPulls.length;

  const runs = (snapshot.runs ?? [])
    .filter(
      ({ sourceThreadId, sourceSessionId }) =>
        (sourceThreadId !== undefined && chain.split(" ").includes(sourceThreadId)) ||
        sourceSessionId === thread.sessionId,
    )
    .map((group) => ({
      group,
      asking: group.runs
        .filter((run) => (projection.requests ?? []).some((request) => request.threadId === run.threadId))
        .map((run) => run.number),
    }));

  const openPulls = () => {
    if (pullCount > 1) setPullsOpen(true);
    else if (pullRequest && worktree && !machine) navigation.push({ name: "pull", worktreeId: worktree.worktreeId });
    else if (otherPulls[0]) void Linking.openURL(otherPulls[0].url).catch(() => {});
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
  const settled = !working && thread.status !== "waiting" && requests.length === 0 && queued.length === 0 && said;
  const again = settled && online && !over && !waiting ? regenerable(items, threadId) : undefined;
  const regenerate = async () => {
    if (!again || regenerating.current) return;
    regenerating.current = true;
    setError(undefined);
    const outcome = await sendCommand(
      link,
      regenerateCommand(threadId, again, newId()),
      "The message did not reach the desktop.",
    );
    regenerating.current = false;
    if (!outcome.ok) setError(outcome.error);
  };
  const draftKey = chatDraftKey(thread, projection.threads);
  const movesChats = !machine && snapshot.switches !== undefined;
  const compact = machine
    ? undefined
    : compactView(projection, thread, conversationMessages(projection, thread), {
        movesChats,
        ended: over,
        openRequests: requests.length,
      });
  const planId = over || waiting || compact?.compacting ? undefined : planToApprove(thread, items, settled);
  const planWaits = planId !== undefined && planId !== approved;
  const approvePlan = async () => {
    setApproving(true);
    setError(undefined);
    const outcome = await sendCommand(
      link,
      {
        type: "thread.queue",
        threadId,
        queueId: newId(),
        text: APPROVE_TEXT,
        ...(thread.capabilities.permissionSwitch === "in-session" ? { permissionMode: "full-access" } : {}),
      },
      "The answer did not reach the desktop.",
    );
    setApproving(false);
    if (outcome.ok) setApproved(planId);
    else setError(outcome.error);
  };
  const asked = over ? undefined : requests[0]?.request;
  const proposals = snapshot.proposals.filter((proposal) => proposal.worktreeId === thread.worktreeId);
  const proposal = asked || typing ? undefined : proposals[0];
  const inAnswer = asked !== undefined && answering && typing;
  // What waits on the person goes on the message box; progress sits there only when nothing does.
  const joined = !asked && !over && chatStatusLine(plan, running, runs) !== undefined;
  const progress = (
    <ChatStatus
      plan={plan}
      running={running}
      runs={runs}
      thread={thread}
      online={online}
      joined={joined}
      asking={asked !== undefined}
    />
  );
  const askAside = (question = "") => {
    if (question) addToDraft(`side:${threadId}`, question);
    navigation.push({ name: "side", mainId: threadId });
  };
  const canSide = said && !ended && !machine;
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

  const openMenu = () =>
    actions.openAgentMenu(thread, name, providerName(thread.provider, projection.providers), [
      ...tools,
      ...(online && !machine
        ? [{ label: "Devices", icon: "smartphone" as const, tile: true, onPress: () => setDevicesOpen(true) }]
        : []),
      ...(canSide
        ? [
            {
              label: "Side chat",
              icon: "message" as const,
              description: hasSide ? "Return to the side chat" : "Ask an aside without interrupting",
              onPress: () => askAside(),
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
      ...(!machine && (projection.buddies ?? []).some((buddy) => !buddy.archived)
        ? [
            {
              label: "Hand to a buddy",
              icon: "users" as const,
              description: "A buddy or group reads this chat and carries on",
              onPress: () => setHanding(true),
            },
          ]
        : []),
    ]);

  return (
    <AboveKeyboard>
      <View style={[local.header, { borderBottomColor: palette.separator }]}>
        <Header
          title={name}
          subtitle={
            <View style={local.where}>
              <StatusDot tone={status.tone} />
              <Text style={[local.branch, { color: palette.muted }]} numberOfLines={1}>
                {worktree?.branch ?? "No branch"}
              </Text>
              {pullCount > 0 && !machine ? (
                <PullBadge
                  pullRequest={pullRequest ?? otherPulls[0]?.pullRequest}
                  firstLink={otherPulls[0]?.url}
                  more={pullCount - 1}
                  onPress={openPulls}
                />
              ) : null}
            </View>
          }
          leading={<ProviderMark provider={thread.provider} size={22} color={palette.text} />}
          onBack={navigation.back}
          actions={
            <IconButton
              icon="more"
              label={`More for ${name}`}
              accessibilityHint={
                machine ? "Stop the chat" : "Changes, terminal, devices, side chat, rename, stop and remove"
              }
              variant="plain"
              disabled={machine ? !online : !online && tools.length === 0}
              onPress={openMenu}
            />
          }
        />
      </View>
      <ChatLog
        threadId={threadId}
        worktreeId={thread.worktreeId}
        items={items}
        running={working}
        liveLabel={liveLabel}
        turnId={thread.activeTurnId}
        onRegenerate={again ? () => void regenerate() : undefined}
        onEdit={
          over
            ? undefined
            : (text, messageId) => {
                startEdit(draftKey, { messageId, text });
                setFocusAt((count) => count + 1);
              }
        }
        onQuote={
          over || machine
            ? undefined
            : (text, message) => {
                const quote = { ...message, id: quoteKey(message.messageId, text), text: clipQuoteText(text) };
                changeChips(draftKey, (chips) => addChip(chips, { kind: "quote", quote }));
                setFocusAt((count) => count + 1);
              }
        }
        replaced={replaced}
        older={older}
        showMessageId={messageId}
        nameOf={(id) => {
          const sender = projection.threads.find((candidate) => candidate.threadId === id);
          return sender && chatName(projection, sender);
        }}
        empty={
          <EmptyState
            icon="message"
            title={`Give ${agentName} a task`}
            message={
              ended
                ? "This conversation has no messages."
                : `Write below. The agent works on ${machine?.name ?? "the desktop"}.`
            }
          />
        }
        tail={
          <>
            {thread.usageLimit && held ? (
              <UsageLimitNotice thread={thread} limit={thread.usageLimit} online={online} onError={setError} />
            ) : null}
            {thread.errorMessage && !held ? (
              <Notice tone="error" title="The agent reported an error" message={thread.errorMessage} />
            ) : null}
            <UpNext queued={queued} online={online} onError={setError} />
          </>
        }
      />
      <View style={[local.dock, { paddingBottom: (typing ? 0 : insets.bottom) + space.sm }]}>
        <ConnectionBanner />
        {joined || asked ? null : progress}
        {error ? <Notice tone="error" message={error} /> : null}
        {proposal ? (
          <ProposalCard key={proposal.proposalId} proposal={proposal} more={proposals.length - 1} online={online} />
        ) : null}
        {over ? (
          <View style={[local.ended, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Text style={[local.endedText, { color: palette.muted }]}>
              {moved
                ? movedText(moved)
                : `${thread.status === "failed" ? "This agent failed." : "This agent stopped."} Start a new chat to keep working.`}
            </Text>
            {machine ? null : (
              <Button
                label="New chat"
                icon="squarePen"
                variant="primary"
                disabled={!online}
                onPress={() =>
                  navigation.replace({ name: "start", ...(worktree ? { projectId: worktree.projectId } : {}) })
                }
              />
            )}
          </View>
        ) : (
          <NextFrame tone={asked || planWaits ? "ask" : joined ? "quiet" : "none"}>
            {asked ? (
              <NextRequest
                request={asked}
                provider={thread.provider}
                more={requests.length - 1}
                folded={typing && !inAnswer}
                typing={typing}
                progress={progress}
                onAnswering={setAnswering}
              />
            ) : (
              <>
                {joined ? progress : null}
                {planWaits && !typing ? (
                  <PlanAnswer
                    note={approveNote(thread)}
                    online={online}
                    busy={approving}
                    onApprove={() => void approvePlan()}
                    onChange={() => {
                      setDraft(draftKey, `${CHANGE_TEXT}${readDraft(draftKey)}`);
                      setFocusAt((count) => count + 1);
                    }}
                  />
                ) : null}
              </>
            )}
            <View style={inAnswer ? local.hidden : null}>
              <Composer
                key={threadId}
                draftKey={draftKey}
                projectId={worktree?.projectId}
                compact={compact}
                onNew={
                  machine || !online
                    ? undefined
                    : () => navigation.push({ name: "start", ...(worktree ? { projectId: worktree.projectId } : {}) })
                }
                onAside={canSide ? askAside : undefined}
                planEdit={(edit) => editPlan(items, edit)}
                onReplaced={markReplaced}
                focusAt={focusAt}
                thread={thread}
                queued={queued}
                waiting={waiting}
                movesChats={movesChats}
                needsContext={needsContext}
                name={agentName}
                provider={projection.providers?.find((entry) => entry.provider === thread.provider)}
                allProviders={projection.providers}
                hasMessages={said}
                online={online}
                running={working}
                interrupting={interrupting}
                onInterrupt={interrupt}
                onSwitchAgent={online && worktree && !machine ? switchAgent : undefined}
                onError={setError}
                suggestion={settled ? thread.suggestion : undefined}
              />
            </View>
          </NextFrame>
        )}
      </View>
      {devicesOpen && <Devices close={closeDevices} />}
      <Sheet visible={pullsOpen} title="Pull requests" subtitle={name} onClose={() => setPullsOpen(false)}>
        {pullRequest && worktree && !machine ? (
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
        {otherPulls.map(({ url, pullRequest: other }) => (
          <SheetOption
            key={url}
            icon="external"
            label={other?.title ?? pullLabel(url)}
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
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
  where: { flexDirection: "row", alignItems: "center", gap: 6 },
  branch: { flexShrink: 1, fontFamily: mono, ...type.caption },
  dock: { flexShrink: 1, paddingHorizontal: space.md, paddingTop: space.xs, gap: space.sm },
  hidden: { display: "none" },
  ended: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, padding: space.lg, gap: space.md },
  endedText: { ...type.footnote },
});
