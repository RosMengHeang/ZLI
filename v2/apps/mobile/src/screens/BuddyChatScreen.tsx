import type { BuddyMessage, BuddyProjection } from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";
import { FlatList, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { fileName, splitAttachedFiles, withAttachedFiles } from "../lib/attachedFiles.js";
import { attachmentUploads } from "../lib/attachments.js";
import { buddyChat, buddyIsAnswering, buddyRows, listTime } from "../lib/buddies.js";
import { waitingJobs } from "../lib/buddyTeam.js";
import { FILES_ONLY, PHOTOS_ONLY, saidText } from "../lib/composerChips.js";
import { addToDraft, returnDraft, takeDraft, useDraft } from "../lib/drafts.js";
import { sendCommand } from "../lib/launch.js";
import { offersWatch } from "../lib/reports.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { BuddyFace, moodFor } from "../ui/BuddyFace.js";
import { AboveKeyboard, EmptyState, Header, IconButton, Notice, ShimmerText, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";
import { BuddyRequests } from "./BuddyRequests.js";
import { ChatRequests } from "./ChatRequests.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { JobRows } from "./JobRows.js";
import { ReportCard, WatchOffer } from "./ReportCard.js";
import { useBoardLine } from "./useChatBoard.js";
import { WaitingJob } from "./WaitingJob.js";

/**
 * Your one-to-one chat with a buddy: floating circular top bar with a centered buddy capsule,
 * your messages as soft pills on the right, the buddy's replies as Markdown, and a floating rounded composer.
 */
export function BuddyChatScreen({ buddyId }: { buddyId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const chatText = useChatText();
  const insets = useSafeAreaInsets();
  const draftKey = `buddy:${buddyId}`;
  const [draft, setDraft] = useDraft(draftKey);
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string>();
  const [topHeight, setTopHeight] = useState(0);
  const [dockHeight, setDockHeight] = useState(0);
  const drafts = usePhotoDrafts(setError, draftKey);
  const clipboardImage = useClipboardImage(focused);
  const row = buddyRows(snapshot.projection).find((candidate) => candidate.buddy.buddyId === buddyId);
  const messages = useMemo(() => buddyChat(snapshot.projection, buddyId), [snapshot.projection, buddyId]);
  const newestFirst = useMemo(() => [...messages].reverse(), [messages]);
  const online = snapshot.state.kind === "online";
  const pastedSecrets = usePastedSecrets({ draft, setDraft, projectId: undefined, online });
  const { markBuddySeen } = usePrefs();
  const newestAt = messages.at(-1)?.at;
  // An open chat has been read up to its newest message, including replies that arrive while it is open.
  useEffect(() => {
    if (newestAt) markBuddySeen(buddyId, newestAt);
  }, [buddyId, newestAt, markBuddySeen]);

  if (!row) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="Buddy" onBack={navigation.back} />
        <EmptyState
          busy={!snapshot.projection}
          title={snapshot.projection ? "This buddy is gone" : "Loading the chat"}
          {...(snapshot.projection ? { message: "It was archived on the desktop." } : {})}
        />
      </View>
    );
  }

  const { buddy } = row;
  const hasPhotos = drafts.photos.length > 0;
  const canSend =
    online && !pastedSecrets.holding && (draft.trim().length > 0 || hasPhotos) && !sending && !drafts.attaching;
  const send = async () => {
    if (!draft.trim() && !hasPhotos) return;
    setSending(true);
    setError(undefined);
    // The box empties now, so what is typed while this goes out stays for the next message.
    const taken = takeDraft(draftKey);
    const paths = taken.photos.flatMap((photo) => (photo.path ? [photo.path] : []));
    const text = withAttachedFiles(paths, saidText(taken.text, taken.photos));
    const uploads = attachmentUploads(taken.photos);
    const outcome = await sendCommand(
      link,
      {
        type: "buddy.chat.send",
        buddyId,
        messageId: newId(),
        text,
        ...(uploads.length > 0 ? { attachments: uploads } : {}),
      },
      "The message did not reach the desktop.",
    );
    setSending(false);
    if (!outcome.ok) {
      returnDraft(draftKey, taken);
      setError(outcome.error);
    }
  };

  const offer = offersWatch(snapshot.projection, buddy) && !buddyIsAnswering(messages);
  const waitingTask = waitingJobs(snapshot.projection, { buddyId })[0];

  const topPad = Math.max(topHeight, insets.top + 56) + space.sm;
  const bottomPad = Math.max(dockHeight, insets.bottom + 76) + space.sm;
  const activeDot =
    row.status.tone === "amber" || row.status.tone === "blue" ? palette.tones[row.status.tone].ink : undefined;
  const openProfile = () => navigation.push({ name: "buddyProfile", buddyId: buddy.buddyId });

  return (
    <AboveKeyboard>
      {messages.length === 0 ? (
        <ScrollView
          contentContainerStyle={[local.empty, { paddingTop: topPad, paddingBottom: bottomPad }]}
          keyboardShouldPersistTaps="handled"
        >
          <BuddyFace buddy={buddy} size={76} mood={moodFor(row.status.tone)} />
          <Text style={[local.emptyName, { color: palette.text }]}>{buddy.name}</Text>
          {buddy.title ? <Text style={[local.emptyRole, { color: palette.dim }]}>{buddy.title}</Text> : null}
          <Text style={[local.emptyText, { color: palette.muted }]}>
            {buddy.role === "primary"
              ? "Ask me anything, or give me a goal. I'll plan it and hand the parts to the team."
              : "Ask me anything, or have me do it: code in your projects, or anything on the web."}
          </Text>
          <View style={local.emptyRequests}>
            {offer ? <WatchOffer /> : null}
            <JobRows projection={snapshot.projection} where={{ buddyId }} />
            <BuddyRequests projection={snapshot.projection} where={{ buddyId }} />
            {buddy.role === "primary" ? <ChatRequests projection={snapshot.projection} /> : null}
          </View>
        </ScrollView>
      ) : (
        <FlatList
          inverted
          data={newestFirst}
          keyExtractor={(message) => message.messageId}
          renderItem={({ item, index }) => <Entry message={item} older={newestFirst[index + 1]} buddy={buddy} />}
          contentContainerStyle={[local.transcript, { paddingTop: bottomPad, paddingBottom: topPad }]}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            <>
              {offer ? <WatchOffer /> : null}
              <JobRows projection={snapshot.projection} where={{ buddyId }} />
              <BuddyRequests projection={snapshot.projection} where={{ buddyId }} />
              {buddy.role === "primary" ? <ChatRequests projection={snapshot.projection} /> : null}
              {buddyIsAnswering(messages) ? (
                <View style={local.typing}>
                  <BuddyFace buddy={buddy} size={18} mood="working" />
                  <ShimmerText text={`${buddy.name} is on it`} style={local.typingText} />
                </View>
              ) : null}
            </>
          }
        />
      )}

      {/* Floating top bar matching AgentScreen / SubAgentTaskScreen */}
      <View
        pointerEvents="box-none"
        style={[local.topBar, { paddingTop: insets.top + space.xs }]}
        onLayout={(event) => {
          const next = Math.round(event.nativeEvent.layout.height);
          if (next > 0 && next !== topHeight) setTopHeight(next);
        }}
      >
        <View pointerEvents="box-none" style={local.topRow}>
          <Tappable
            accessibilityRole="button"
            accessibilityLabel="Back"
            onPress={navigation.back}
            focusRadius={radius.round}
            style={({ pressed }) => [
              local.circleBtn,
              {
                backgroundColor: pressed ? palette.raised : palette.surface,
                borderColor: palette.border,
              },
            ]}
          >
            <Icon name="arrowLeft" size={20} color={palette.text} />
          </Tappable>

          <View pointerEvents="box-none" style={local.centerWrap}>
            <Tappable
              accessibilityRole="button"
              accessibilityLabel={[buddy.name, row.status.tone !== "green" ? row.status.label : undefined]
                .filter(Boolean)
                .join(", ")}
              accessibilityHint="Shows buddy details"
              onPress={openProfile}
              focusRadius={radius.round}
              style={({ pressed }) => [
                local.centerPill,
                {
                  backgroundColor: pressed ? palette.raised : palette.surface,
                  borderColor: palette.border,
                },
              ]}
            >
              <BuddyFace buddy={buddy} size={26} mood={moodFor(row.status.tone)} />
              <Text style={[local.pillName, { color: palette.text }]} numberOfLines={1}>
                {buddy.name}
              </Text>
              {activeDot ? <View style={[local.pillDot, { backgroundColor: activeDot }]} /> : null}
              <Icon name="chevronRight" size={13} color={palette.dim} />
            </Tappable>
          </View>

          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`About ${buddy.name}`}
            onPress={openProfile}
            focusRadius={radius.round}
            style={({ pressed }) => [
              local.circleBtn,
              {
                backgroundColor: pressed ? palette.raised : palette.surface,
                borderColor: palette.border,
              },
            ]}
          >
            <Icon name="info" size={20} color={palette.text} />
          </Tappable>
        </View>
        {buddy.role === "primary" ? <BoardLink /> : null}
        <ConnectionBanner />
      </View>

      {/* Floating bottom dock */}
      <View
        pointerEvents="box-none"
        style={[local.dock, { paddingBottom: Math.max(insets.bottom, space.sm) + space.xs }]}
        onLayout={(event) => {
          const next = Math.round(event.nativeEvent.layout.height);
          if (next > 0 && next !== dockHeight) setDockHeight(next);
        }}
      >
        {waitingTask ? (
          <WaitingJob
            key={waitingTask.taskId}
            task={waitingTask}
            draft={draft}
            online={online}
            onDraftSent={() => setDraft("")}
            onDraftBack={(text) => addToDraft(draftKey, text)}
            onError={setError}
          />
        ) : null}
        {error ? <Notice tone="error" message={error} /> : null}
        {clipboardImage && drafts.room > 0 ? (
          <PasteImageButton onPress={drafts.paste} disabled={!online || drafts.attaching} />
        ) : null}
        <View
          style={[
            local.composer,
            { backgroundColor: palette.surface, borderColor: focused ? palette.borderStrong : palette.border },
          ]}
        >
          {pastedSecrets.notice}
          <PhotoStrip photos={drafts.photos} attaching={drafts.attaching} onRemove={drafts.remove} />
          <View style={local.row}>
            <IconButton
              icon="attach"
              label="Add photos or files"
              variant="plain"
              busy={drafts.attaching}
              disabled={!online || drafts.room === 0}
              onPress={drafts.openSheet}
            />
            <TextInput
              accessibilityLabel={`Message to ${buddy.name}`}
              value={draft}
              onChangeText={pastedSecrets.onChangeText}
              editable={!pastedSecrets.holding}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder={hasPhotos ? "Say what to do with them" : `Message ${buddy.name}`}
              placeholderTextColor={palette.dim}
              selectionColor={palette.accent}
              cursorColor={palette.accent}
              multiline
              maxLength={4_000}
              style={[local.input, chatText, { color: palette.text }]}
            />
            <IconButton
              icon="arrowUp"
              label="Send"
              variant="primary"
              busy={sending}
              disabled={!canSend}
              onPress={() => void send()}
            />
          </View>
        </View>
      </View>
      {drafts.sheet}
    </AboveKeyboard>
  );
}

/** Opens the board of all chats, and says in a line how they stand. */
function BoardLink() {
  const navigation = useNavigation();
  const palette = usePalette();
  const line = useBoardLine(useLinkSnapshot().projection);
  return (
    <View pointerEvents="box-none" style={local.board}>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={line ? `Chats, ${line}` : "Chats"}
        accessibilityHint="Shows where every chat stands"
        onPress={() => navigation.push({ name: "chatBoard" })}
        focusRadius={radius.round}
        hitSlop={6}
        style={({ pressed }) => [
          local.boardPill,
          { backgroundColor: pressed ? palette.raised : palette.surface, borderColor: palette.border },
        ]}
      >
        <Text style={[local.boardText, { color: palette.text }]}>Chats</Text>
        {line ? (
          <Text style={[local.boardLine, { color: palette.muted }]} numberOfLines={1}>
            {line}
          </Text>
        ) : null}
        <Icon name="chevronRight" size={13} color={palette.dim} />
      </Tappable>
    </View>
  );
}

/** Messages further apart than this get their time above them, as the desktop's buddy chat shows. */
const TIME_GAP = 15 * 60_000;

function Entry({
  message,
  older,
  buddy,
}: {
  message: BuddyMessage;
  older: BuddyMessage | undefined;
  buddy: BuddyProjection;
}) {
  const palette = usePalette();
  const stamp = !older || Date.parse(message.at) - Date.parse(older.at) > TIME_GAP ? listTime(message.at) : undefined;
  // A turn changes hands: a little more room between your words and the buddy's.
  const turn = older !== undefined && older.role !== message.role;
  return (
    <View style={[local.entry, turn ? local.turn : null]}>
      {stamp ? (
        <Text style={[local.stamp, { color: palette.muted }]} accessibilityElementsHidden>
          {stamp}
        </Text>
      ) : null}
      {message.role === "you" ? <YouMessage text={message.text} /> : <BuddySay message={message} buddy={buddy} />}
    </View>
  );
}

/** Your words in a pill on the right, the files sent with them under it. */
function YouMessage({ text }: { text: string }) {
  const palette = usePalette();
  const chatText = useChatText();
  const { text: body, paths } = splitAttachedFiles(text);
  const shown = (body === PHOTOS_ONLY || body === FILES_ONLY) && paths.length > 0 ? "" : body;
  return (
    <View style={local.you}>
      {shown ? (
        <View style={[local.pill, { backgroundColor: palette.raised }]}>
          <Text selectable style={[chatText, { color: palette.text }]}>
            {shown}
          </Text>
        </View>
      ) : null}
      {paths.length > 0 ? (
        <View style={local.files} accessibilityLabel={`${paths.length} attached files`}>
          {paths.map((path) => (
            <View key={path} style={[local.file, { backgroundColor: palette.raised, borderColor: palette.border }]}>
              <Icon
                name={/\.(png|jpe?g|gif|webp|heic)$/iu.test(path) ? "image" : "file"}
                size={13}
                color={palette.muted}
              />
              <Text style={[local.fileName, { color: palette.text }]} numberOfLines={1}>
                {fileName(path)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** The buddy's words as plain text, a working line or an unanswered note quieter. */
function BuddySay({ message }: { message: BuddyMessage; buddy: BuddyProjection }) {
  const palette = usePalette();
  const chatText = useChatText();
  if (message.report) return <ReportCard message={message} />;
  if (message.progress || message.unanswered) {
    return (
      <Text selectable style={[local.quiet, { color: palette.muted }]}>
        {message.text}
      </Text>
    );
  }
  return (
    <View style={local.say}>
      <Markdown text={message.text} size={chatText} />
    </View>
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
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingBottom: space.xs,
  },
  circleBtn: {
    width: 44,
    height: 44,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  centerWrap: { flex: 1, minWidth: 0, alignItems: "center" },
  centerPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 44,
    maxWidth: "100%",
    paddingLeft: 10,
    paddingRight: 12,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  pillName: { ...type.body, fontWeight: "600", flexShrink: 1 },
  pillDot: { width: 7, height: 7, borderRadius: 4 },
  board: { alignItems: "center", paddingHorizontal: space.md, paddingBottom: space.xs },
  boardPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 34,
    maxWidth: "100%",
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  boardText: { ...type.footnote, fontWeight: "600" },
  boardLine: { ...type.footnote, flexShrink: 1 },
  transcript: { paddingHorizontal: space.lg + 2, gap: space.md, flexGrow: 1 },
  entry: { gap: space.sm },
  turn: { marginTop: space.sm },
  stamp: { ...type.caption, textAlign: "center", fontVariant: ["tabular-nums"], marginVertical: space.xs },
  you: { alignSelf: "flex-end", maxWidth: "82%", alignItems: "flex-end", gap: space.xs + 2 },
  pill: { paddingHorizontal: space.lg, paddingVertical: space.sm + 2, borderRadius: 20 },
  files: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6 },
  file: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: 220,
    paddingVertical: 4,
    paddingLeft: 8,
    paddingRight: 10,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fileName: { ...type.caption, flexShrink: 1 },
  say: { alignSelf: "stretch", paddingHorizontal: 2 },
  quiet: { ...type.footnote, paddingHorizontal: 2 },
  typing: { flexDirection: "row", alignItems: "center", gap: space.sm },
  typingText: { ...type.footnote },
  empty: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs + 2,
    paddingHorizontal: space.xl,
  },
  emptyName: { ...type.headline, fontWeight: "600", marginTop: space.xs },
  emptyRequests: { alignSelf: "stretch" },
  emptyRole: { ...type.caption },
  emptyText: { ...type.footnote, textAlign: "center", maxWidth: 300, marginTop: 2 },
  dock: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 10,
    paddingHorizontal: space.md,
    paddingTop: space.xs,
    gap: space.sm,
  },
  composer: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 22,
    padding: space.xs,
    gap: 2,
    shadowColor: "#000",
    shadowOpacity: 0.1,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  row: { flexDirection: "row", alignItems: "flex-end", gap: 2 },
  input: { flex: 1, minHeight: TAP, maxHeight: 160, paddingVertical: space.sm + 2, paddingHorizontal: space.xs },
});
