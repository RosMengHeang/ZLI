import type { BuddyMessage, BuddyProjection } from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";
import { FlatList, KeyboardAvoidingView, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { fileName, splitAttachedFiles } from "../lib/attachedFiles.js";
import { attachmentUploads } from "../lib/attachments.js";
import { buddyChat, buddyIsAnswering, buddyRows, listTime } from "../lib/buddies.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { BuddyFace, moodFor } from "../ui/BuddyFace.js";
import { Button, EmptyState, Header, IconButton, Notice, ShimmerText, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

/** What a message with only photos says, as the desktop's buddy chat words a message with only files. */
const PHOTOS_ONLY = "Look at these photos.";

/**
 * Your one-to-one chat with a buddy, laid out as the desktop's buddy chat: your messages as soft pills on the right
 * with their files under them, the buddy's replies as plain text, the time between gaps, and a round message box
 * with a paperclip for photos.
 */
export function BuddyChatScreen({ buddyId }: { buddyId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const chatText = useChatText();
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string>();
  const drafts = usePhotoDrafts(setError);
  const clipboardImage = useClipboardImage(focused);
  const row = buddyRows(snapshot.projection).find((candidate) => candidate.buddy.buddyId === buddyId);
  const messages = useMemo(() => buddyChat(snapshot.projection, buddyId), [snapshot.projection, buddyId]);
  const newestFirst = useMemo(() => [...messages].reverse(), [messages]);
  const online = snapshot.state.kind === "online";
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
  const canSend = online && (draft.trim().length > 0 || hasPhotos) && !sending && !drafts.attaching;
  const send = async () => {
    const text = draft.trim() || (hasPhotos ? PHOTOS_ONLY : "");
    if (!text) return;
    setSending(true);
    setError(undefined);
    const outcome = await sendCommand(
      link,
      {
        type: "buddy.chat.send",
        buddyId,
        messageId: newId(),
        text,
        ...(hasPhotos ? { attachments: attachmentUploads(drafts.photos) } : {}),
      },
      "The message did not reach the desktop.",
    );
    setSending(false);
    if (outcome.ok) {
      setDraft("");
      drafts.clear();
    } else {
      setError(outcome.error);
    }
  };

  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <View style={[local.top, { paddingTop: insets.top + space.xs }]}>
        <IconButton icon="arrowLeft" label="Back" variant="plain" onPress={navigation.back} />
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`${buddy.name}, ${row.status.label}`}
          accessibilityHint="Shows its details"
          onPress={() => navigation.push({ name: "buddyProfile", buddyId: buddy.buddyId })}
          focusRadius={radius.md}
          style={({ pressed }) => [local.tag, pressed ? { opacity: 0.7 } : null]}
        >
          <BuddyFace buddy={buddy} size={52} mood={moodFor(row.status.tone)} />
          <View style={[local.chip, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Text style={[local.tagName, { color: palette.text }]} numberOfLines={1}>
              {buddy.name}
            </Text>
            {row.status.tone === "amber" || row.status.tone === "blue" ? (
              <View style={[local.tagDot, { backgroundColor: palette.tones[row.status.tone].ink }]} />
            ) : null}
            <Icon name="chevronRight" size={12} color={palette.dim} />
          </View>
        </Tappable>
        <IconButton
          icon="info"
          label={`About ${buddy.name}`}
          variant="plain"
          onPress={() => navigation.push({ name: "buddyProfile", buddyId: buddy.buddyId })}
        />
      </View>
      <ConnectionBanner />
      {messages.length === 0 ? (
        <ScrollView contentContainerStyle={local.empty} keyboardShouldPersistTaps="handled">
          <BuddyFace buddy={buddy} size={72} mood={moodFor(row.status.tone)} />
          <Text style={[local.emptyName, { color: palette.text }]}>{buddy.name}</Text>
          <Text style={[local.emptyText, { color: palette.muted }]}>
            {buddy.role === "primary"
              ? "Ask me anything, or give me a goal. I'll plan it and hand the parts to the team."
              : "Ask me anything, or have me do it: code in your projects, or anything on the web."}
          </Text>
        </ScrollView>
      ) : (
        <FlatList
          inverted
          data={newestFirst}
          keyExtractor={(message) => message.messageId}
          renderItem={({ item, index }) => <Entry message={item} older={newestFirst[index + 1]} buddy={buddy} />}
          contentContainerStyle={local.transcript}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            buddyIsAnswering(messages) ? (
              <View style={local.typing}>
                <BuddyFace buddy={buddy} size={18} mood="working" />
                <ShimmerText text={`${buddy.name} is on it`} style={local.typingText} />
              </View>
            ) : undefined
          }
        />
      )}
      {(() => {
        const waitingTasks = (snapshot.projection?.tasks ?? []).filter(
          (task) => task.buddyId === buddy.buddyId && task.status === "needs_you",
        );
        const task = waitingTasks[0];
        if (!task) return null;
        const question = task.questions.find((entry) => !entry.answer);
        const answerQuestion = async (answer: string) => {
          if (!question) return;
          const outcome = await sendCommand(
            link,
            { type: "task.question.answer", taskId: task.taskId, questionId: question.questionId, answer },
            "The answer did not reach the desktop.",
          );
          if (!outcome.ok) setError(outcome.error);
        };
        return (
          <View style={[local.dock, { paddingBottom: 0 }]}>
            <View
              style={[
                local.composer,
                {
                  backgroundColor: palette.tones.amber.soft,
                  borderColor: palette.border,
                  padding: space.md,
                  gap: space.sm,
                },
              ]}
            >
              <Text style={[type.meta, { color: palette.tones.amber.ink, fontWeight: "600" }]}>
                Needs you · {task.goal.slice(0, 60)}
              </Text>
              <Text style={[type.body, { color: palette.text }]}>
                {question ? question.text : (task.needs?.text ?? "Waiting for your input.")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {question?.options?.map((option) => (
                  <Button
                    key={option}
                    label={option}
                    variant="secondary"
                    disabled={!online}
                    onPress={() => void answerQuestion(option)}
                  />
                ))}
                {question && draft.trim() ? (
                  <Button
                    label="Send typed reply as answer"
                    variant="primary"
                    disabled={!online}
                    onPress={() => {
                      const reply = draft.trim();
                      setDraft("");
                      void answerQuestion(reply);
                    }}
                  />
                ) : null}
                {task.threadId ? (
                  <Button
                    label="Open job chat"
                    variant="secondary"
                    onPress={() => navigation.push({ name: "agent", threadId: task.threadId as string })}
                  />
                ) : null}
              </View>
            </View>
          </View>
        );
      })()}
      <View style={[local.dock, { paddingBottom: insets.bottom + space.sm }]}>
        {error ? <Notice tone="error" message={error} /> : null}
        {clipboardImage && drafts.room > 0 ? (
          <PasteImageButton onPress={drafts.paste} disabled={!online || drafts.attaching} />
        ) : null}
        <View
          style={[
            local.composer,
            { backgroundColor: palette.raised, borderColor: focused ? palette.borderStrong : palette.border },
          ]}
        >
          <PhotoStrip photos={drafts.photos} attaching={drafts.attaching} onRemove={drafts.remove} />
          <View style={local.row}>
            <IconButton
              icon="attach"
              label="Attach photos"
              variant="plain"
              busy={drafts.attaching}
              disabled={!online || drafts.room === 0}
              onPress={drafts.openSheet}
            />
            <TextInput
              accessibilityLabel={`Message to ${buddy.name}`}
              value={draft}
              onChangeText={setDraft}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder={hasPhotos ? "Say what to do with the photos" : `Message ${buddy.name}`}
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
    </KeyboardAvoidingView>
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
  const shown = body === PHOTOS_ONLY && paths.length > 0 ? "" : body;
  return (
    <View style={local.you}>
      {shown ? (
        <View style={[local.pill, { backgroundColor: palette.overlay }]}>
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
  top: { flexDirection: "row", alignItems: "flex-start", paddingHorizontal: space.xs, paddingBottom: space.xs },
  tag: { flex: 1, alignItems: "center", gap: space.xs },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: "90%",
    paddingLeft: space.md,
    paddingRight: space.sm,
    paddingVertical: 4,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tagName: { ...type.footnote, fontWeight: "700", flexShrink: 1 },
  tagDot: { width: 7, height: 7, borderRadius: 4 },
  screen: { flex: 1 },
  transcript: { paddingHorizontal: space.lg + 2, paddingVertical: space.md, gap: space.md, flexGrow: 1 },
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
  empty: { flexGrow: 1, alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.xl },
  emptyName: { ...type.headline, fontWeight: "600", marginTop: space.xs },
  emptyText: { ...type.footnote, textAlign: "center", maxWidth: 300 },
  dock: { paddingHorizontal: space.md, paddingTop: space.xs, gap: space.sm },
  composer: { borderWidth: 1, borderRadius: 24, padding: space.xs, gap: 2 },
  row: { flexDirection: "row", alignItems: "flex-end", gap: 2 },
  input: { flex: 1, minHeight: TAP, maxHeight: 160, paddingVertical: space.sm + 2, paddingHorizontal: space.xs },
});
