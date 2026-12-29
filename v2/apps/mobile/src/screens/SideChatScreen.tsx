import type { ThreadProjection } from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";
import { Alert, KeyboardAvoidingView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { chatName } from "../lib/chatName.js";
import { addToDraft, chatDraftKey } from "../lib/drafts.js";
import {
  askSideChat,
  endSideChat,
  type SideQuestion,
  sideChatBlocked,
  sideChatOf,
  startSideChat,
} from "../lib/sideChat.js";
import { pendingRequests, queuedMessages } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { space, usePalette } from "../theme.js";
import { EmptyState, Header, IconButton, Notice } from "../ui/components.js";
import { useKeyboardOpen } from "../ui/keyboard.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { ChatLog } from "./ChatLog.js";
import { Composer } from "./Composer.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { RequestCard } from "./RequestCard.js";
import { UpNext } from "./UpNext.js";
import { useInterrupt } from "./useInterrupt.js";
import { useTranscript } from "./useTranscript.js";

/**
 * A side chat: questions about a chat, answered by a copy of its agent that has read the conversation. Nothing said here
 * is added to the chat. An answer can be put in the chat's message box, to send from there.
 */
export function SideChatScreen({ mainId }: { mainId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const typing = useKeyboardOpen();
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [ending, setEnding] = useState(false);
  const { projection } = snapshot;
  const main = projection?.threads.find((thread) => thread.threadId === mainId);
  const side = sideChatOf(projection, mainId);
  const { items, liveLabel } = useTranscript(projection, side);
  const { interrupting, interrupt } = useInterrupt(side, setError);
  const sideId = side?.threadId;
  useEffect(() => {
    if (sideId) link.viewThread(sideId);
  }, [link, sideId]);
  // Until the first question starts it, the side chat stands in as the main chat's agent, reading only.
  const pending = useMemo<ThreadProjection | undefined>(
    () =>
      main && {
        ...main,
        status: "idle",
        permissionMode: "read-only",
        capabilities: { ...main.capabilities, modelSwitch: "in-session", permissionSwitch: "in-session" },
      },
    [main],
  );

  if (!projection || !main || !pending) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="Side chat" onBack={navigation.back} />
        <EmptyState
          title={projection ? "This chat is gone" : "Loading the conversation"}
          busy={!projection}
          message={projection ? "The chat it was opened from was deleted on the desktop." : undefined}
          action={projection ? { label: "Back to the list", onPress: navigation.back } : undefined}
        />
      </View>
    );
  }

  const name = chatName(projection, main);
  const online = snapshot.state.kind === "online";
  const blocked = side ? undefined : sideChatBlocked(projection, main);
  const running = side?.status === "working";

  const ask = async (question: SideQuestion) => {
    if (side) return askSideChat(link, { main, side, question }, newId);
    setStarting(true);
    const outcome = await startSideChat(link, { main, name, question }, newId);
    setStarting(false);
    return outcome;
  };

  const end = () => {
    if (!side) return;
    Alert.alert("End this side chat?", `Its questions and answers are deleted. ${name} is not affected.`, [
      { text: "Keep it", style: "cancel" },
      {
        text: "End side chat",
        style: "destructive",
        onPress: () => {
          setEnding(true);
          void endSideChat(link, side).then((outcome) => {
            setEnding(false);
            if (outcome.ok) navigation.back();
            else setError(outcome.error);
          });
        },
      },
    ]);
  };

  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        title="Side chat"
        subtitle={`Beside ${name}`}
        leading={<ProviderMark provider={main.provider} size={22} color={palette.text} />}
        onBack={navigation.back}
        actions={
          side ? (
            <IconButton
              icon="trash"
              label="End side chat"
              variant="plain"
              busy={ending}
              disabled={!online}
              onPress={end}
            />
          ) : null
        }
      />
      <ConnectionBanner />
      <ChatLog
        threadId={side?.threadId ?? mainId}
        worktreeId={main.worktreeId}
        items={items}
        running={running || starting || side?.status === "starting"}
        liveLabel={running ? liveLabel : "Reading the conversation"}
        turnId={side?.activeTurnId}
        nameOf={() => undefined}
        onEdit={(text) => addToDraft(`side:${mainId}`, text)}
        useReply={{
          label: "Use in chat",
          onPress: (text) => {
            addToDraft(chatDraftKey(main, projection.threads), text);
            navigation.back();
          },
        }}
        empty={
          starting || side ? null : (
            <EmptyState
              icon="message"
              title={`Ask about ${name}`}
              message={
                blocked ?? "It has read this conversation and answers here. The main chat does not see any of it."
              }
            />
          )
        }
        tail={
          <>
            {side
              ? pendingRequests(projection, side.threadId).map(({ request }) => (
                  <RequestCard key={request.requestId} request={request} provider={side.provider} />
                ))
              : null}
            {side?.errorMessage ? (
              <Notice tone="error" title="The side chat reported an error" message={side.errorMessage} />
            ) : null}
            {side ? (
              <UpNext queued={queuedMessages(projection, side.threadId)} online={online} onError={setError} />
            ) : null}
          </>
        }
      />
      <View style={[local.dock, { paddingBottom: (typing ? 0 : insets.bottom) + space.sm }]}>
        {error ? <Notice tone="error" message={error} /> : null}
        {blocked ? null : (
          <Composer
            draftKey={`side:${mainId}`}
            thread={side ?? pending}
            name={name}
            projectId={projection.worktrees.find((entry) => entry.worktreeId === main.worktreeId)?.projectId}
            placeholder="Ask a side question"
            provider={projection.providers?.find((entry) => entry.provider === main.provider)}
            hasMessages={items.length > 0}
            online={online && !starting}
            running={running}
            interrupting={interrupting}
            onInterrupt={interrupt}
            onError={setError}
            submit={ask}
          />
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  dock: { paddingHorizontal: space.md, paddingTop: space.xs, gap: space.sm },
});
