import { useMemo, useState } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLinkSnapshot } from "../LinkContext.js";
import { type BuddyInboxRow, buddyInbox, inboxPreview, isUnread, listTime } from "../lib/buddies.js";
import { groupRows } from "../lib/buddyTeam.js";
import { previewText } from "../lib/markdown.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { radius, space, type, usePalette } from "../theme.js";
import { BuddyFace, moodFor } from "../ui/BuddyFace.js";
import { EmptyState, Header, IconButton, Segmented, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { useBoardLine } from "./useChatBoard.js";

/**
 * Your buddies as a clean card-based team inbox: the Primary in a spotlight card at the top, then
 * each teammate or group in its own surface card with role, live status (only when active), open
 * jobs, and latest message preview.
 */
export function BuddiesScreen() {
  const snapshot = useLinkSnapshot();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const palette = usePalette();
  const { buddySeen } = usePrefs();
  const [view, setView] = useState<"buddies" | "groups">("buddies");
  const rows = useMemo(() => buddyInbox(snapshot.projection), [snapshot.projection]);
  const groups = useMemo(() => groupRows(snapshot.projection), [snapshot.projection]);
  const primary = rows.find((row) => row.buddy.role === "primary");
  const team = rows.filter((row) => row !== primary);
  const online = snapshot.state.kind === "online";

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        large
        title="Buddies"
        actions={
          <View style={local.headerActions}>
            <IconButton
              icon="users"
              label="New group"
              variant="plain"
              disabled={!online || rows.length === 0}
              onPress={() => navigation.push({ name: "groupNew" })}
            />
            <IconButton
              icon="plus"
              label="New buddy"
              variant="primary"
              disabled={!online}
              onPress={() => navigation.push({ name: "buddyNew" })}
            />
          </View>
        }
      />
      <ConnectionBanner />
      {!snapshot.projection ? (
        <EmptyState busy title="Loading your buddies" />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="users"
          title="No buddies yet"
          message="A buddy is a teammate with its own chat, memory and jobs. Make one to start."
          action={{ label: "New buddy", variant: "primary", onPress: () => navigation.push({ name: "buddyNew" }) }}
        />
      ) : (
        <FlatList
          data={view === "buddies" ? team : []}
          keyExtractor={(row) => row.buddy.buddyId}
          renderItem={({ item }) => <BuddyCard row={item} unread={isUnread(item, buddySeen[item.buddy.buddyId])} />}
          ItemSeparatorComponent={() => <View style={local.cardGap} />}
          ListHeaderComponent={
            <View style={local.headerBlock}>
              <Segmented<"buddies" | "groups">
                label="Show"
                value={view}
                onChange={setView}
                options={[
                  { value: "buddies", label: "Buddies" },
                  { value: "groups", label: groups.length > 0 ? `Groups (${groups.length})` : "Groups" },
                ]}
              />
              {view === "buddies" && primary ? (
                <PrimaryHero row={primary} unread={isUnread(primary, buddySeen[primary.buddy.buddyId])} />
              ) : null}
              {view === "buddies" && team.length > 0 ? (
                <View style={local.sectionHead}>
                  <Text accessibilityRole="header" style={[local.sectionTitle, { color: palette.muted }]}>
                    Team
                  </Text>
                  <Text style={[local.sectionCount, { color: palette.dim }]}>{team.length}</Text>
                </View>
              ) : null}
              {view === "groups" ? (
                groups.length === 0 ? (
                  <EmptyState
                    icon="users"
                    title="No groups yet"
                    message="A group is buddies who work together. Its chat reaches its lead, or whoever you @mention."
                    action={{ label: "New group", onPress: () => navigation.push({ name: "groupNew" }) }}
                  />
                ) : (
                  <View style={local.groupList}>
                    {groups.map((entry) => (
                      <GroupCard key={entry.group.groupId} entry={entry} />
                    ))}
                  </View>
                )
              ) : null}
            </View>
          }
          contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
        />
      )}
    </View>
  );
}

/** Status chip shown only when a buddy is actively working, waiting, or queued (never "Free"). */
function ActiveStatusBadge({ row }: { row: BuddyInboxRow }) {
  const palette = usePalette();
  if (row.status.tone === "green") return null;
  const tone = palette.tones[row.status.tone];
  return (
    <View style={[local.statusPill, { backgroundColor: tone.soft }]}>
      <View style={[local.statusDot, { backgroundColor: tone.ink }]} />
      <Text style={[local.statusText, { color: tone.ink }]} numberOfLines={1}>
        {row.status.label}
      </Text>
    </View>
  );
}

function PrimaryHero({ row, unread }: { row: BuddyInboxRow; unread: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { buddy } = row;
  const line = useBoardLine(useLinkSnapshot().projection);
  const waiting = row.status.tone === "amber";
  const working = row.status.tone === "blue";
  const openProfile = () => navigation.push({ name: "buddyProfile", buddyId: buddy.buddyId });
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        buddy.name,
        "Primary",
        line,
        buddy.title,
        waiting ? row.status.label : working ? "working" : undefined,
        unread ? "new reply" : undefined,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens your chat with this buddy. Hold for profile."
      onPress={() => navigation.push({ name: "buddy", buddyId: buddy.buddyId })}
      onLongPress={openProfile}
      delayLongPress={400}
      focusRadius={radius.island}
      style={({ pressed }) => [local.hero, pressed ? { opacity: 0.7 } : null]}
    >
      <View>
        <BuddyFace buddy={buddy} size={104} mood={moodFor(row.status.tone)} />
        <View style={[local.starBadge, { backgroundColor: palette.tones.amber.ink, borderColor: palette.canvas }]}>
          <Icon name="star" size={13} color={palette.canvas} strokeWidth={2.25} />
        </View>
      </View>
      <View style={local.heroName}>
        {unread || waiting ? (
          <View style={[local.dot, { backgroundColor: waiting ? palette.tones.amber.ink : palette.accent }]} />
        ) : null}
        <Text style={[local.heroText, { color: palette.text }]} numberOfLines={1}>
          {buddy.name}
        </Text>
      </View>
      <Text style={[local.heroRole, { color: working ? palette.tones.blue.ink : palette.muted }]} numberOfLines={1}>
        {line ?? (working ? "Working" : waiting ? row.status.label : (buddy.title ?? "Primary"))}
      </Text>
    </Tappable>
  );
}
const AVATAR = 46;

/** One teammate as a crisp surface card with face, name, role, live status/jobs, and latest message preview. */
function BuddyCard({ row, unread }: { row: BuddyInboxRow; unread: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { buddy } = row;
  const waiting = row.status.tone === "amber";
  const working = row.status.tone === "blue";
  const preview = inboxPreview(row);
  const line = preview ?? `Say hi to ${buddy.name}`;
  const time = listTime(row.last?.at);
  const dot = waiting ? palette.tones.amber.ink : unread ? palette.accent : undefined;
  const openProfile = () => navigation.push({ name: "buddyProfile", buddyId: buddy.buddyId });

  return (
    <View style={[local.cardShell, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={[
          buddy.name,
          buddy.title,
          waiting ? row.status.label : working ? "working" : undefined,
          unread ? "new reply" : undefined,
          line,
          time,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityHint="Opens your chat with this buddy. Hold for profile."
        onPress={() => navigation.push({ name: "buddy", buddyId: buddy.buddyId })}
        onLongPress={openProfile}
        delayLongPress={400}
        focusRadius={16}
        style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
      >
        <BuddyFace buddy={buddy} size={AVATAR} mood={moodFor(row.status.tone)} />
        <View style={local.text}>
          <View style={local.nameRow}>
            <Text
              style={[local.name, { color: palette.text }, unread || waiting ? local.nameStrong : null]}
              numberOfLines={1}
            >
              {buddy.name}
            </Text>
            {buddy.title ? (
              <Text style={[local.inlineRole, { color: palette.dim }]} numberOfLines={1}>
                {buddy.title}
              </Text>
            ) : null}
            <View style={local.spacer} />
            {time ? <Text style={[local.time, { color: dot ?? palette.dim }]}>{time}</Text> : null}
            <Tappable
              accessibilityRole="button"
              accessibilityLabel={`Profile for ${buddy.name}`}
              onPress={openProfile}
              hitSlop={10}
              focusRadius={14}
              style={({ pressed }) => [local.moreBtn, pressed ? { backgroundColor: palette.well } : null]}
            >
              <Icon name="more" size={16} color={palette.dim} />
            </Tappable>
          </View>
          <View style={local.previewRow}>
            <Text
              style={[
                local.preview,
                { color: working ? palette.tones.blue.ink : preview ? palette.muted : palette.dim },
                unread ? { color: palette.text, fontWeight: "500" } : null,
              ]}
              numberOfLines={1}
            >
              {line}
            </Text>
            <ActiveStatusBadge row={row} />
            {row.openJobs > 0 ? (
              <View style={[local.jobsPill, { backgroundColor: palette.well }]}>
                <Text style={[local.jobsText, { color: palette.muted }]}>{row.openJobs}</Text>
              </View>
            ) : null}
            {dot ? <View style={[local.dot, { backgroundColor: dot }]} /> : null}
          </View>
        </View>
      </Tappable>
    </View>
  );
}

/** A group as a surface card with a horizontal overlapping buddy stack, name, member count, and last message. */
function GroupCard({ entry }: { entry: ReturnType<typeof groupRows>[number] }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { group, members, last } = entry;
  const preview = last
    ? last.kind === "you"
      ? `You: ${previewText(last.text)}`
      : `${last.buddy?.name ?? "A buddy"}: ${previewText(last.text)}`
    : members.map((buddy) => buddy.name).join(", ");
  const time = listTime(last?.at);
  const shown = members.slice(0, 3);
  return (
    <View style={[local.cardShell, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={[group.name, `${members.length} members`, preview, time].filter(Boolean).join(", ")}
        accessibilityHint="Opens the group's chat"
        onPress={() => navigation.push({ name: "group", groupId: group.groupId })}
        focusRadius={16}
        style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
      >
        <View style={local.groupFaces}>
          {shown.map((buddy, index) => (
            <View
              key={buddy.buddyId}
              style={[
                local.groupFaceRing,
                {
                  backgroundColor: palette.surface,
                  borderColor: palette.surface,
                  marginLeft: index === 0 ? 0 : -11,
                  zIndex: shown.length - index,
                },
              ]}
            >
              <BuddyFace buddy={buddy} size={28} body />
            </View>
          ))}
        </View>
        <View style={local.text}>
          <View style={local.nameRow}>
            <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
              {group.name}
            </Text>
            <View style={[local.jobsPill, { backgroundColor: palette.well }]}>
              <Text style={[local.jobsText, { color: palette.muted }]}>{members.length}</Text>
            </View>
            <View style={local.spacer} />
            {time ? <Text style={[local.time, { color: palette.dim }]}>{time}</Text> : null}
          </View>
          <Text style={[local.preview, { color: palette.muted }]} numberOfLines={1}>
            {preview}
          </Text>
        </View>
      </Tappable>
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: space.xs },
  content: { paddingHorizontal: space.lg, paddingTop: space.xs },
  headerBlock: { gap: space.md + 2, marginBottom: space.sm + 2 },
  cardGap: { height: space.sm + 2 },
  groupList: { gap: space.sm + 2 },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 4,
    marginTop: 2,
    marginBottom: -4,
  },
  sectionTitle: { ...type.meta, fontWeight: "600" },
  sectionCount: { ...type.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  cardShell: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  hero: { alignItems: "center", gap: 2, paddingTop: space.md, paddingBottom: space.md },
  starBadge: {
    position: "absolute",
    right: 2,
    bottom: 8,
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 2.5,
    alignItems: "center",
    justifyContent: "center",
  },
  heroName: { flexDirection: "row", alignItems: "center", gap: space.xs + 2, marginTop: space.sm },
  heroText: { ...type.headline, fontWeight: "600" },
  heroRole: { ...type.caption },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    minHeight: 74,
  },
  text: { flex: 1, minWidth: 0, gap: 4 },
  nameRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  name: { ...type.body, fontWeight: "600", flexShrink: 1 },
  nameStrong: { fontWeight: "700" },
  inlineRole: { ...type.caption, flexShrink: 2 },
  spacer: { flex: 1, minWidth: 4 },
  time: { ...type.caption, fontVariant: ["tabular-nums"] },
  moreBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    marginRight: -6,
  },
  previewRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  preview: { ...type.footnote, flex: 1 },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.round,
  },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  statusText: { fontSize: 11, lineHeight: 14, fontWeight: "600" },
  jobsPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.round,
  },
  jobsText: { fontSize: 11, lineHeight: 14, fontWeight: "600", fontVariant: ["tabular-nums"] },
  dot: { width: 8, height: 8, borderRadius: 4 },
  groupFaces: { flexDirection: "row", alignItems: "center", minWidth: 48 },
  groupFaceRing: {
    borderRadius: 14,
    borderWidth: 2,
    padding: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
