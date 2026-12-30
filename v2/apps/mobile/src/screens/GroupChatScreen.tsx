import type { BuddyProjection, RuntimeProjection } from "@zli-v2/contracts";
import { useMemo, useState } from "react";
import { Alert, FlatList, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { fileName, splitAttachedFiles, withAttachedFiles } from "../lib/attachedFiles.js";
import { attachmentUploads } from "../lib/attachments.js";
import { listTime } from "../lib/buddies.js";
import {
  type GroupChatLine,
  groupChatLines,
  groupRows,
  groupWaiting,
  memberNow,
  waitingJobs,
} from "../lib/buddyTeam.js";
import { FILES_ONLY, PHOTOS_ONLY, saidText } from "../lib/composerChips.js";
import { addToDraft, returnDraft, takeDraft, useDraft } from "../lib/drafts.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { BuddyFace, moodFor } from "../ui/BuddyFace.js";
import {
  AboveKeyboard,
  EmptyState,
  Header,
  IconButton,
  Notice,
  Sheet,
  SheetOption,
  ShimmerText,
  Tappable,
} from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";
import { BuddyRequests } from "./BuddyRequests.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { JobRows } from "./JobRows.js";
import { WaitingJob } from "./WaitingJob.js";

/**
 * A group's chat: floating circular top bar with horizontal overlapping member avatars in the center capsule,
 * an active pulse strip when members are working or need you (never "Free"), and a floating rounded composer.
 */
export function GroupChatScreen({ groupId }: { groupId: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const chatText = useChatText();
  const insets = useSafeAreaInsets();
  const draftKey = `group:${groupId}`;
  const [draft, setDraft] = useDraft(draftKey);
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState<string>();
  const [topHeight, setTopHeight] = useState(0);
  const [dockHeight, setDockHeight] = useState(0);
  const drafts = usePhotoDrafts(setError, draftKey);
  const clipboardImage = useClipboardImage(focused);
  const projection = snapshot.projection;
  const entry = groupRows(projection).find((row) => row.group.groupId === groupId);
  const lines = useMemo(() => (projection ? groupChatLines(projection, groupId) : []), [projection, groupId]);
  const newestFirst = useMemo(() => [...lines].reverse(), [lines]);
  const online = snapshot.state.kind === "online";
  const pastedSecrets = usePastedSecrets({ draft, setDraft, projectId: undefined, online });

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
  const waitingJob = waitingJobs(projection, { groupId })[0];
  const hasPhotos = drafts.photos.length > 0;
  const paused = group.paused === true;
  const canSend =
    online &&
    !paused &&
    !pastedSecrets.holding &&
    (draft.trim().length > 0 || hasPhotos) &&
    !sending &&
    !drafts.attaching;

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
        type: "buddies.team.send",
        messageId: newId(),
        text,
        groupId,
        ...(uploads.length > 0 ? { attachments: uploads } : {}),
      },
      "The message did not reach the group.",
    );
    setSending(false);
    if (!outcome.ok) {
      returnDraft(draftKey, taken);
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

  const topPad = Math.max(topHeight, insets.top + 56) + space.sm;
  const bottomPad = Math.max(dockHeight, insets.bottom + 76) + space.sm;
  const shownMembers = members.slice(0, 3);

  return (
    <AboveKeyboard>
      {lines.length === 0 ? (
        <ScrollView
          contentContainerStyle={[local.empty, { paddingTop: topPad, paddingBottom: bottomPad }]}
          keyboardShouldPersistTaps="handled"
        >
          <View style={local.emptyFaces}>
            {shownMembers.map((buddy) => (
              <BuddyFace key={buddy.buddyId} buddy={buddy} size={46} body />
            ))}
          </View>
          <Text style={[local.emptyName, { color: palette.text }]}>{group.name}</Text>
          <Text style={[local.emptyText, { color: palette.muted }]}>
            {lead
              ? `Write to the group. ${lead.name} leads and answers when you name nobody; @Name reaches one buddy, @all reaches everyone.`
              : "Write to the group."}
          </Text>
          <View style={local.emptyRequests}>
            <JobRows projection={projection} where={{ groupId }} />
            <BuddyRequests projection={projection} where={{ groupId }} />
          </View>
        </ScrollView>
      ) : (
        <FlatList
          inverted
          data={newestFirst}
          keyExtractor={(line) => line.key}
          renderItem={({ item, index }) => <Line line={item} older={newestFirst[index + 1]} />}
          contentContainerStyle={[local.transcript, { paddingTop: bottomPad, paddingBottom: topPad }]}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            <>
              <JobRows projection={projection} where={{ groupId }} />
              <BuddyRequests projection={projection} where={{ groupId }} />
              {waiting.length > 0 ? (
                <View style={local.typing}>
                  {waiting.slice(0, 3).map((buddy) => (
                    <BuddyFace key={buddy.buddyId} buddy={buddy} size={18} body mood="working" />
                  ))}
                  <ShimmerText
                    text={`${waiting.map((buddy) => buddy.name).join(", ")} ${waiting.length === 1 ? "is" : "are"} on it`}
                    style={local.typingText}
                  />
                </View>
              ) : null}
            </>
          }
        />
      )}

      {/* Floating top bar */}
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
              accessibilityLabel={`${group.name}, ${members.map((buddy) => buddy.name).join(", ")}`}
              accessibilityHint="Shows group members and settings"
              onPress={() => setMenu(true)}
              focusRadius={radius.round}
              style={({ pressed }) => [
                local.centerPill,
                {
                  backgroundColor: pressed ? palette.raised : palette.surface,
                  borderColor: palette.border,
                },
              ]}
            >
              <View style={local.pillFaces}>
                {shownMembers.map((buddy, index) => (
                  <View
                    key={buddy.buddyId}
                    style={[
                      local.pillFaceRing,
                      {
                        backgroundColor: palette.surface,
                        borderColor: palette.surface,
                        marginLeft: index === 0 ? 0 : -8,
                        zIndex: shownMembers.length - index,
                      },
                    ]}
                  >
                    <BuddyFace buddy={buddy} size={22} body />
                  </View>
                ))}
              </View>
              <Text style={[local.pillName, { color: palette.text }]} numberOfLines={1}>
                {group.name}
              </Text>
              <Text style={[local.pillCount, { color: palette.dim }]}>{members.length}</Text>
              <Icon name="chevronRight" size={13} color={palette.dim} />
            </Tappable>
          </View>

          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`More for ${group.name}`}
            onPress={() => setMenu(true)}
            focusRadius={radius.round}
            style={({ pressed }) => [
              local.circleBtn,
              {
                backgroundColor: pressed ? palette.raised : palette.surface,
                borderColor: palette.border,
              },
            ]}
          >
            <Icon name="more" size={20} color={palette.text} />
          </Tappable>
        </View>
        <ConnectionBanner />
        <Pulse
          projection={projection}
          groupId={groupId}
          members={members}
          onOpen={(buddyId) => navigation.push({ name: "buddy", buddyId })}
        />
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
        {waitingJob ? (
          <WaitingJob
            key={waitingJob.taskId}
            task={waitingJob}
            buddyName={projection.buddies?.find((buddy) => buddy.buddyId === waitingJob.buddyId)?.name}
            draft={draft}
            online={online}
            onDraftSent={() => setDraft("")}
            onDraftBack={(text) => addToDraft(draftKey, text)}
            onError={setError}
          />
        ) : null}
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
              accessibilityLabel={`Message to ${group.name}`}
              value={draft}
              onChangeText={pastedSecrets.onChangeText}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              editable={!paused && !pastedSecrets.holding}
              placeholder={
                paused
                  ? `${group.name} is paused`
                  : hasPhotos
                    ? "Say what to do with them"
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
    </AboveKeyboard>
  );
}

/** Shows only active members (working, waiting, or queued) under the top bar; idle members stay quiet (no "Free"). */
function Pulse({
  projection,
  groupId,
  members,
  onOpen,
}: {
  projection: RuntimeProjection;
  groupId: string;
  members: readonly BuddyProjection[];
  onOpen: (buddyId: string) => void;
}) {
  const palette = usePalette();
  const active = members
    .map((buddy) => ({ buddy, now: memberNow(projection, groupId, buddy) }))
    .filter(({ now }) => now.tone !== "green");
  if (active.length === 0) return null;
  return (
    <View style={[local.pulse, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      {active.map(({ buddy, now }) => {
        const ink = now.tone === "amber" ? palette.tones.amber.ink : palette.muted;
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

/** Lines further apart than this get their time above them. */
const TIME_GAP = 15 * 60_000;

function Line({ line, older }: { line: GroupChatLine; older: GroupChatLine | undefined }) {
  const palette = usePalette();
  const chatText = useChatText();
  const stamp = !older || Date.parse(line.at) - Date.parse(older.at) > TIME_GAP ? listTime(line.at) : undefined;
  if (line.kind === "you") {
    const { text, paths } = splitAttachedFiles(line.text);
    const shown = (text === PHOTOS_ONLY || text === FILES_ONLY) && paths.length > 0 ? "" : text;
    return (
      <View style={local.entry}>
        {stamp ? <Text style={[local.stamp, { color: palette.muted }]}>{stamp}</Text> : null}
        <View style={local.you}>
          {shown ? (
            <View style={[local.pill, { backgroundColor: palette.raised }]}>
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
    gap: 7,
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
  pillFaces: { flexDirection: "row", alignItems: "center" },
  pillFaceRing: {
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  pillName: { ...type.body, fontWeight: "600", flexShrink: 1 },
  pillCount: { ...type.caption, fontVariant: ["tabular-nums"] },
  transcript: { paddingHorizontal: space.lg + 2, gap: space.lg, flexGrow: 1 },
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
    marginHorizontal: space.md,
    marginTop: 4,
    paddingHorizontal: space.md,
    paddingVertical: space.xs,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pulseRow: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: 3 },
  pulseName: { ...type.footnote, fontWeight: "600", maxWidth: 96 },
  pulseLine: { ...type.footnote, flex: 1 },
  typing: { flexDirection: "row", alignItems: "center", gap: space.xs + 2 },
  typingText: { ...type.footnote },
  empty: { flexGrow: 1, alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.xl },
  emptyFaces: { flexDirection: "row", alignItems: "center", gap: space.md },
  emptyRequests: { alignSelf: "stretch" },
  emptyName: { ...type.headline, fontWeight: "600" },
  emptyText: { ...type.footnote, textAlign: "center", maxWidth: 300 },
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
