import type { BuddyProjection, RuntimeProjection } from "@zli-v2/contracts";
import { useMemo, useState } from "react";
import { Alert, FlatList, KeyboardAvoidingView, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { fileName, splitAttachedFiles } from "../lib/attachedFiles.js";
import { attachmentUploads } from "../lib/attachments.js";
import { listTime } from "../lib/buddies.js";
import { type GroupChatLine, groupChatLines, groupRows, groupWaiting, memberNow } from "../lib/buddyTeam.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { BuddyFace, moodFor } from "../ui/BuddyFace.js";
import { EmptyState, Header, IconButton, Notice, Sheet, SheetOption, ShimmerText, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

/** What a message with only photos says, as a buddy chat words it. */
const PHOTOS_ONLY = "Look at these photos.";

/**
 * A group's chat, laid out like a buddy's: the members' bodies in the middle of the top with the group's name under
 * them, the person's message once with who it reached, then each buddy's answer under its own body and name. A
 * message that names nobody goes to the lead; @Name reaches one buddy. Photos go with a message as in a buddy chat.
 */
export function GroupChatScreen({ groupId }: { groupId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const chatText = useChatText();
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState<string>();
  const drafts = usePhotoDrafts(setError);
  const clipboardImage = useClipboardImage(focused);
  const projection = snapshot.projection;
  const entry = groupRows(projection).find((row) => row.group.groupId === groupId);
  const lines = useMemo(() => (projection ? groupChatLines(projection, groupId) : []), [projection, groupId]);
  const newestFirst = useMemo(() => [...lines].reverse(), [lines]);
  const online = snapshot.state.kind === "online";

  if (!projection || !entry) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="Group" onBack={navigation.back} />
        <EmptyState
          busy={!projection}
          title={projection ? "This group is gone" : "Loading the group"}
          {...(projection ? { message: "It was removed on the desktop." } : {})}
        />
      </View>
    );
  }

  const { group, members } = entry;
  const lead = members.find((buddy) => buddy.buddyId === group.leadId) ?? members[0];
  const waiting = groupWaiting(projection, group, members);
  const hasPhotos = drafts.photos.length > 0;
  const paused = group.paused === true;
  const canSend = online && !paused && (draft.trim().length > 0 || hasPhotos) && !sending && !drafts.attaching;

  const send = async () => {
    const text = draft.trim() || (hasPhotos ? PHOTOS_ONLY : "");
    if (!text) return;
    setSending(true);
    setError(undefined);
    const outcome = await sendCommand(
      link,
      {
        type: "buddies.team.send",
        messageId: newId(),
        text,
        groupId,
        ...(hasPhotos ? { attachments: attachmentUploads(drafts.photos) } : {}),
      },
      "The message did not reach the group.",
    );
    setSending(false);
    if (outcome.ok) {
      setDraft("");
      drafts.clear();
    } else {
      setError(outcome.error);
    }
  };

  const remove = () =>
    Alert.alert(`Remove ${group.name}?`, "The buddies stay; only the group and its chat go.", [
      { text: "Keep", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: async () => {
          const outcome = await sendCommand(
            link,
            { type: "buddies.group.remove", groupId },
            "The group was not removed.",
          );
          if (outcome.ok) navigation.back();
          else setError(outcome.error);
        },
      },
    ]);

  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <View style={[local.top, { paddingTop: insets.top + space.xs }]}>
        <IconButton icon="arrowLeft" label="Back" variant="plain" onPress={navigation.back} />
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={`${group.name}, ${members.map((buddy) => buddy.name).join(", ")}`}
          accessibilityHint="Shows its members"
          onPress={() => setMenu(true)}
          focusRadius={radius.md}
          style={({ pressed }) => [local.tag, pressed ? { opacity: 0.7 } : null]}
        >
          <FaceRow members={members.slice(0, 3)} />
          <View style={[local.chip, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Text style={[local.tagName, { color: palette.text }]} numberOfLines={1}>
              {group.name}
            </Text>
            <Text style={[local.tagCount, { color: palette.dim }]}>{members.length}</Text>
            <Icon name="chevronRight" size={12} color={palette.dim} />
          </View>
        </Tappable>
        <IconButton icon="more" label={`More for ${group.name}`} variant="plain" onPress={() => setMenu(true)} />
      </View>
      <ConnectionBanner />
      <Pulse
        projection={projection}
        members={members}
        onOpen={(buddyId) => navigation.push({ name: "buddy", buddyId })}
      />
      {lines.length === 0 ? (
        <ScrollView contentContainerStyle={local.empty} keyboardShouldPersistTaps="handled">
          <Text style={[local.emptyText, { color: palette.muted }]}>
            {lead
              ? `Write to the group. ${lead.name} leads and answers when you name nobody; @Name reaches one buddy, @all reaches everyone.`
              : "Write to the group."}
          </Text>
        </ScrollView>
      ) : (
        <FlatList
          inverted
          data={newestFirst}
          keyExtractor={(line) => line.key}
          renderItem={({ item, index }) => <Line line={item} older={newestFirst[index + 1]} />}
          contentContainerStyle={local.transcript}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            waiting.length > 0 ? (
              <View style={local.typing}>
                {waiting.slice(0, 3).map((buddy) => (
                  <BuddyFace key={buddy.buddyId} buddy={buddy} size={18} body mood="working" />
                ))}
                <ShimmerText
                  text={`${waiting.map((buddy) => buddy.name).join(", ")} ${waiting.length === 1 ? "is" : "are"} on it`}
                  style={local.typingText}
                />
              </View>
            ) : undefined
          }
        />
      )}
      <View style={[local.dock, { paddingBottom: insets.bottom + space.sm }]}>
        {error ? <Notice tone="error" message={error} /> : null}
        {paused ? (
          <Notice
            tone="warning"
            message="The group is paused. Resume it in its settings to send messages and start work."
          />
        ) : null}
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
              accessibilityLabel={`Message to ${group.name}`}
              value={draft}
              onChangeText={setDraft}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              editable={!paused}
              placeholder={
                paused
                  ? `${group.name} is paused`
                  : hasPhotos
                    ? "Say what to do with the photos"
                    : members.length > 1
                      ? `Message ${group.name}, @ a member, or @all`
                      : `Message ${group.name}`
              }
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
      <Sheet visible={menu} title={group.name} subtitle={`${members.length} members`} onClose={() => setMenu(false)}>
        {members.map((buddy) => (
          <SheetOption
            key={buddy.buddyId}
            leading={<BuddyFace buddy={buddy} size={28} body />}
            label={buddy.name}
            description={buddy.buddyId === group.leadId ? "Leads the group" : (buddy.title ?? "Member")}
            onPress={() => {
              setMenu(false);
              navigation.push({ name: "buddyProfile", buddyId: buddy.buddyId });
            }}
          />
        ))}
        <SheetOption
          icon="settings"
          label="Group settings"
          description="Notes, reviews, standup, budget, pause"
          onPress={() => {
            setMenu(false);
            navigation.push({ name: "groupSettings", groupId });
          }}
        />
        <SheetOption
          icon="trash"
          label="Remove group"
          tone="danger"
          onPress={() => {
            setMenu(false);
            setTimeout(remove, 350);
          }}
        />
      </Sheet>
      {drafts.sheet}
    </KeyboardAvoidingView>
  );
}

/** The members stacked top to bottom in the middle of the top, each body tucked half under the one above. */
function FaceRow({ members }: { members: readonly BuddyProjection[] }) {
  return (
    <View style={local.faces}>
      {members.map((buddy, index) => (
        <View key={buddy.buddyId} style={[index > 0 ? local.faceTucked : null, { zIndex: members.length - index }]}>
          <BuddyFace buddy={buddy} size={FACE} body />
        </View>
      ))}
    </View>
  );
}

/** One line per member under the top: who is on what right now. A tap opens that member's chat. */
function Pulse({
  projection,
  members,
  onOpen,
}: {
  projection: RuntimeProjection;
  members: readonly BuddyProjection[];
  onOpen: (buddyId: string) => void;
}) {
  const palette = usePalette();
  if (members.length === 0) return null;
  return (
    <View style={[local.pulse, { borderColor: palette.border }]}>
      {members.map((buddy) => {
        const now = memberNow(projection, buddy);
        const ink = now.tone === "amber" ? palette.tones.amber.ink : now.tone === "green" ? palette.dim : palette.muted;
        return (
          <Tappable
            key={buddy.buddyId}
            accessibilityRole="button"
            accessibilityLabel={`${buddy.name}: ${now.line}`}
            onPress={() => onOpen(buddy.buddyId)}
            focusRadius={radius.md}
            style={({ pressed }) => [local.pulseRow, pressed ? { opacity: 0.6 } : null]}
          >
            <BuddyFace buddy={buddy} size={18} body mood={moodFor(now.tone)} />
            <Text style={[local.pulseName, { color: palette.text }]} numberOfLines={1}>
              {buddy.name}
            </Text>
            {now.tone === "blue" ? (
              <ShimmerText text={now.line} style={[local.pulseLine, { color: ink }]} />
            ) : (
              <Text style={[local.pulseLine, { color: ink }]} numberOfLines={1}>
                {now.line}
              </Text>
            )}
          </Tappable>
        );
      })}
    </View>
  );
}

/** How big each member's body is in the top. */
const FACE = 44;

/** Lines further apart than this get their time above them. */
const TIME_GAP = 15 * 60_000;

function Line({ line, older }: { line: GroupChatLine; older: GroupChatLine | undefined }) {
  const palette = usePalette();
  const chatText = useChatText();
  const stamp = !older || Date.parse(line.at) - Date.parse(older.at) > TIME_GAP ? listTime(line.at) : undefined;
  if (line.kind === "you") {
    const { text, paths } = splitAttachedFiles(line.text);
    const shown = text === PHOTOS_ONLY && paths.length > 0 ? "" : text;
    return (
      <View style={local.entry}>
        {stamp ? <Text style={[local.stamp, { color: palette.muted }]}>{stamp}</Text> : null}
        <View style={local.you}>
          {shown ? (
            <View style={[local.pill, { backgroundColor: palette.overlay }]}>
              <Text selectable style={[chatText, { color: palette.text }]}>
                {shown}
              </Text>
            </View>
          ) : null}
          {paths.length > 0 ? (
            <View style={local.files}>
              {paths.map((path) => (
                <View key={path} style={[local.file, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <Icon name="image" size={13} color={palette.muted} />
                  <Text style={[local.fileName, { color: palette.text }]} numberOfLines={1}>
                    {fileName(path)}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
          {line.to.length > 0 ? (
            <Text
              style={[local.to, { color: palette.dim }]}
            >{`To ${line.to.map((buddy) => buddy.name).join(", ")}`}</Text>
          ) : null}
        </View>
      </View>
    );
  }
  return (
    <View style={local.entry}>
      {stamp ? <Text style={[local.stamp, { color: palette.muted }]}>{stamp}</Text> : null}
      <View style={local.say}>
        <View style={local.sayHead}>
          {line.buddy ? <BuddyFace buddy={line.buddy} size={22} body /> : null}
          <Text style={[local.sayName, { color: palette.text }]}>{line.buddy?.name ?? "A buddy"}</Text>
          {line.buddy?.title ? <Text style={[local.sayTitle, { color: palette.dim }]}>{line.buddy.title}</Text> : null}
        </View>
        {line.unanswered ? (
          <Text style={[local.quiet, { color: palette.muted }]}>{line.text}</Text>
        ) : (
          <Markdown text={line.text} size={chatText} />
        )}
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  top: { flexDirection: "row", alignItems: "flex-start", paddingHorizontal: space.xs, paddingBottom: space.sm },
  tag: { flex: 1, alignItems: "center", gap: space.xs + 2 },
  faces: { alignItems: "center" },
  faceTucked: { marginTop: -FACE / 2 },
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
  tagCount: { ...type.caption, fontVariant: ["tabular-nums"] },
  transcript: { paddingHorizontal: space.lg + 2, paddingVertical: space.md, gap: space.lg, flexGrow: 1 },
  entry: { gap: space.sm },
  stamp: { ...type.caption, textAlign: "center", fontVariant: ["tabular-nums"] },
  you: { alignSelf: "flex-end", maxWidth: "82%", alignItems: "flex-end", gap: 4 },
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
  to: { ...type.caption },
  say: { gap: space.xs + 2 },
  sayHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  sayName: { ...type.footnote, fontWeight: "600" },
  sayTitle: { ...type.caption },
  quiet: { ...type.footnote },
  pulse: {
    marginHorizontal: space.lg,
    paddingVertical: space.xs,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pulseRow: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 3 },
  pulseName: { ...type.footnote, fontWeight: "600", maxWidth: 96 },
  pulseLine: { ...type.footnote, flex: 1 },
  typing: { flexDirection: "row", alignItems: "center", gap: space.xs + 2 },
  typingText: { ...type.footnote },
  empty: { flexGrow: 1, alignItems: "center", justifyContent: "center", padding: space.xl },
  emptyText: { ...type.footnote, textAlign: "center", maxWidth: 300 },
  dock: { paddingHorizontal: space.md, paddingTop: space.xs, gap: space.sm },
  composer: { borderWidth: 1, borderRadius: 24, padding: space.xs, gap: 2 },
  row: { flexDirection: "row", alignItems: "flex-end", gap: 2 },
  input: { flex: 1, minHeight: TAP, maxHeight: 160, paddingVertical: space.sm + 2, paddingHorizontal: space.xs },
});
