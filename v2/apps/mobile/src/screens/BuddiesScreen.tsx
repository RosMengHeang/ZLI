import { Fragment, useMemo, useState } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useQuietSnapshot } from "../LinkContext.js";
import { type BuddyInboxRow, buddyInbox, inboxPreview, isUnread, listTime } from "../lib/buddies.js";
import { groupRows } from "../lib/buddyTeam.js";
import { previewText } from "../lib/markdown.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { GUTTER, radius, space, type, usePalette } from "../theme.js";
import { BuddyFace, GroupMark, moodFor } from "../ui/BuddyFace.js";
import { EmptyState, Header, IconButton, Segmented, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { useBoardLine } from "./useChatBoard.js";

/**
 * Your buddies as a team inbox: the Primary large at the top, then one row per teammate or group with its role, its
 * status (only when active), open jobs, and the last thing said.
 */
export function BuddiesScreen() {
  const snapshot = useQuietSnapshot();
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
          renderItem={({ item }) => <BuddyItem row={item} unread={isUnread(item, buddySeen[item.buddy.buddyId])} />}
          ItemSeparatorComponent={Divider}
          ListHeaderComponent={
            <View>
              <View style={local.controls}>
                <Segmented<"buddies" | "groups">
                  label="Show"
                  value={view}
                  onChange={setView}
                  options={[
                    { value: "buddies", label: "Buddies" },
                    { value: "groups", label: groups.length > 0 ? `Groups ${groups.length}` : "Groups" },
                  ]}
                />
              </View>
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
                  <View>
                    {groups.map((entry, index) => (
                      <Fragment key={entry.group.groupId}>
                        {index > 0 ? <Divider /> : null}
                        <GroupItem entry={entry} />
                      </Fragment>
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

function Divider() {
  const palette = usePalette();
  return <View style={[local.divider, { backgroundColor: palette.separator }]} />;
}

/** One word on how a buddy stands, only while it works, waits or is queued (never "Free"). */
function ActiveStatus({ row }: { row: BuddyInboxRow }) {
  const palette = usePalette();
  if (row.status.tone === "green") return null;
  return (
    <Text style={[local.status, { color: palette.tones[row.status.tone].ink }]} numberOfLines={1}>
      {row.status.label}
    </Text>
  );
}

function PrimaryHero({ row, unread }: { row: BuddyInboxRow; unread: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { buddy } = row;
  const line = useBoardLine(useQuietSnapshot().projection);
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
const AVATAR = 44;

/** One teammate: face, name and role, then the last thing said and how it stands. */
function BuddyItem({ row, unread }: { row: BuddyInboxRow; unread: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { buddy } = row;
  const waiting = row.status.tone === "amber";
  const working = row.status.tone === "blue";
  const preview = inboxPreview(row);
  const line = preview ?? `Say hi to ${buddy.name}`;
  const time = listTime(row.last?.at);
  const jobs = `${row.openJobs} ${row.openJobs === 1 ? "job" : "jobs"}`;
  const openProfile = () => navigation.push({ name: "buddyProfile", buddyId: buddy.buddyId });

  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        buddy.name,
        buddy.title,
        waiting ? row.status.label : working ? "working" : undefined,
        unread ? "new reply" : undefined,
        line,
        row.openJobs > 0 ? jobs : undefined,
        time,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens your chat with this buddy. Hold for profile."
      onPress={() => navigation.push({ name: "buddy", buddyId: buddy.buddyId })}
      onLongPress={openProfile}
      delayLongPress={400}
      focusRadius={0}
      style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <BuddyFace buddy={buddy} size={AVATAR} mood={moodFor(row.status.tone)} />
      <View style={local.text}>
        <View style={local.nameRow}>
          <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
            {buddy.name}
          </Text>
          {buddy.title ? (
            <Text style={[local.inlineRole, { color: palette.dim }]} numberOfLines={1}>
              {buddy.title}
            </Text>
          ) : null}
          <View style={local.spacer} />
          {time ? <Text style={[local.time, { color: palette.dim }]}>{time}</Text> : null}
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`Profile for ${buddy.name}`}
            onPress={openProfile}
            hitSlop={10}
            focusRadius={radius.round}
            style={({ pressed }) => [local.moreBtn, pressed ? { backgroundColor: palette.overlay } : null]}
          >
            <Icon name="more" size={16} color={palette.dim} />
          </Tappable>
        </View>
        <View style={local.previewRow}>
          <Text
            style={[
              local.preview,
              { color: preview ? palette.muted : palette.dim },
              unread ? { color: palette.text, fontWeight: "500" } : null,
            ]}
            numberOfLines={1}
          >
            {line}
          </Text>
          {row.openJobs > 0 ? <Text style={[local.status, { color: palette.dim }]}>{jobs}</Text> : null}
          <ActiveStatus row={row} />
          {unread && !waiting ? <View style={[local.dot, { backgroundColor: palette.accent }]} /> : null}
        </View>
      </View>
    </Tappable>
  );
}

/** A group: its members' faces in one tile, its name and size, and the last thing said. */
function GroupItem({ entry }: { entry: ReturnType<typeof groupRows>[number] }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { group, members, last } = entry;
  const preview = last
    ? last.kind === "you"
      ? `You: ${previewText(last.text)}`
      : `${last.buddy?.name ?? "A buddy"}: ${previewText(last.text)}`
    : members.map((buddy) => buddy.name).join(", ");
  const time = listTime(last?.at);
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[group.name, `${members.length} members`, preview, time].filter(Boolean).join(", ")}
      accessibilityHint="Opens the group's chat"
      onPress={() => navigation.push({ name: "group", groupId: group.groupId })}
      focusRadius={0}
      style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <GroupMark members={members} size={AVATAR} />
      <View style={local.text}>
        <View style={local.nameRow}>
          <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
            {group.name}
          </Text>
          <Text style={[local.inlineRole, { color: palette.dim }]} numberOfLines={1}>
            {`${members.length} ${members.length === 1 ? "member" : "members"}`}
          </Text>
          <View style={local.spacer} />
          {time ? <Text style={[local.time, { color: palette.dim }]}>{time}</Text> : null}
        </View>
        <Text style={[local.preview, { color: palette.muted }]} numberOfLines={1}>
          {preview}
        </Text>
      </View>
    </Tappable>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: space.xs },
  content: { paddingTop: space.xs },
  controls: { paddingHorizontal: GUTTER, paddingBottom: space.sm },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: GUTTER + AVATAR + space.md },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: 28,
    paddingHorizontal: GUTTER,
  },
  sectionTitle: { ...type.meta, fontWeight: "600" },
  sectionCount: { ...type.caption, fontVariant: ["tabular-nums"] },
  hero: { alignItems: "center", gap: 2, paddingTop: space.md, paddingBottom: space.md },
  starBadge: {
    position: "absolute",
    right: 2,
    bottom: 8,
    width: 26,
    height: 26,
    borderRadius: radius.round,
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
    paddingHorizontal: GUTTER,
    paddingVertical: space.sm + 2,
    minHeight: 68,
  },
  text: { flex: 1, minWidth: 0, gap: 1 },
  nameRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  name: { ...type.body, fontWeight: "500", flexShrink: 1 },
  inlineRole: { ...type.caption, flexShrink: 2 },
  spacer: { flex: 1, minWidth: 4 },
  time: { ...type.caption, fontVariant: ["tabular-nums"] },
  moreBtn: {
    width: 28,
    height: 28,
    borderRadius: radius.round,
    alignItems: "center",
    justifyContent: "center",
    marginRight: -6,
  },
  previewRow: { flexDirection: "row", alignItems: "center", gap: space.sm },
  preview: { ...type.footnote, flex: 1 },
  status: { ...type.caption, fontWeight: "500", fontVariant: ["tabular-nums"] },
  dot: { width: 8, height: 8, borderRadius: radius.round },
});
