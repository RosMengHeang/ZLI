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
import { EmptyState, IconButton, Segmented, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

/**
 * Your buddies as a messaging app lists people: the Primary large in the middle, then one compact line per
 * teammate with its face, name, time, and the last thing said. A dot marks a reply you have not opened, amber
 * when the buddy is waiting on you.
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
    <View style={local.screen}>
      <View style={[local.top, { paddingTop: insets.top + space.md }]}>
        <Text accessibilityRole="header" style={[local.title, { color: palette.text }]}>
          Buddies
        </Text>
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
          renderItem={({ item }) => <BuddyLine row={item} unread={isUnread(item, buddySeen[item.buddy.buddyId])} />}
          ListHeaderComponent={
            <View>
              <View style={local.switch}>
                <Segmented<"buddies" | "groups">
                  label="Show"
                  value={view}
                  onChange={setView}
                  options={[
                    { value: "buddies", label: "Buddies" },
                    { value: "groups", label: groups.length > 0 ? `Groups (${groups.length})` : "Groups" },
                  ]}
                />
              </View>
              {view === "buddies" && primary ? (
                <PrimaryHero row={primary} unread={isUnread(primary, buddySeen[primary.buddy.buddyId])} />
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
                  groups.map((entry) => <GroupLine key={entry.group.groupId} entry={entry} />)
                )
              ) : null}
            </View>
          }
          contentContainerStyle={{ paddingBottom: insets.bottom + space.xxl }}
        />
      )}
    </View>
  );
}

/** A group as a chat row: its members' faces stacked top to bottom, its name, and the last thing said in it. */
function GroupLine({ entry }: { entry: ReturnType<typeof groupRows>[number] }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { group, members, last } = entry;
  const preview = last
    ? last.kind === "you"
      ? `You: ${previewText(last.text)}`
      : `${last.buddy?.name ?? "A buddy"}: ${previewText(last.text)}`
    : `${members.map((buddy) => buddy.name).join(", ")}`;
  const time = listTime(last?.at);
  const shown = members.slice(0, 3);
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[group.name, preview, time].filter(Boolean).join(", ")}
      accessibilityHint="Opens the group's chat"
      onPress={() => navigation.push({ name: "group", groupId: group.groupId })}
      focusRadius={radius.md}
      style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <View style={local.groupFaces}>
        {shown.map((buddy, index) => (
          <View
            key={buddy.buddyId}
            style={[local.groupFace, { top: index * 14 + (3 - shown.length) * 7, zIndex: 3 - index }]}
          >
            <BuddyFace buddy={buddy} size={28} body />
          </View>
        ))}
      </View>
      <View style={local.text}>
        <View style={local.line}>
          <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
            {group.name}
          </Text>
          {time ? <Text style={[local.time, { color: palette.dim }]}>{time}</Text> : null}
        </View>
        <Text style={[local.preview, { color: palette.muted }]} numberOfLines={1}>
          {preview}
        </Text>
      </View>
    </Tappable>
  );
}

function PrimaryHero({ row, unread }: { row: BuddyInboxRow; unread: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { buddy } = row;
  const waiting = row.status.tone === "amber";
  const working = row.status.tone === "blue";
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        buddy.name,
        "Primary",
        buddy.title,
        waiting ? "needs you" : working ? "working" : undefined,
        unread ? "new reply" : undefined,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens your chat with this buddy"
      onPress={() => navigation.push({ name: "buddy", buddyId: buddy.buddyId })}
      focusRadius={radius.island}
      style={({ pressed }) => [local.hero, pressed ? { opacity: 0.7 } : null]}
    >
      <View>
        <BuddyFace buddy={buddy} size={104} mood={moodFor(row.status.tone)} />
        <View style={[local.badge, { backgroundColor: palette.tones.amber.ink, borderColor: palette.canvas }]}>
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
        {working ? "Working" : waiting ? "Needs you" : (buddy.title ?? "Primary")}
      </Text>
    </Tappable>
  );
}

const AVATAR = 50;

function BuddyLine({ row, unread }: { row: BuddyInboxRow; unread: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { buddy } = row;
  const waiting = row.status.tone === "amber";
  const working = row.status.tone === "blue";
  const preview = inboxPreview(row);
  const line = working && preview ? `Working · ${preview}` : (preview ?? `Say hi to ${buddy.name}`);
  const time = listTime(row.last?.at);
  const dot = waiting ? palette.tones.amber.ink : unread ? palette.accent : undefined;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        buddy.name,
        buddy.title,
        waiting ? "needs you" : undefined,
        unread ? "new reply" : undefined,
        line,
        time,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens your chat with this buddy"
      onPress={() => navigation.push({ name: "buddy", buddyId: buddy.buddyId })}
      focusRadius={radius.md}
      style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <BuddyFace buddy={buddy} size={AVATAR} mood={moodFor(row.status.tone)} />
      <View style={local.text}>
        <View style={local.line}>
          <Text
            style={[local.name, { color: palette.text }, unread || waiting ? local.nameStrong : null]}
            numberOfLines={1}
          >
            {buddy.name}
          </Text>
          {time ? <Text style={[local.time, { color: dot ?? palette.dim }]}>{time}</Text> : null}
        </View>
        <View style={local.line}>
          <Text
            style={[
              local.preview,
              { color: working ? palette.tones.blue.ink : preview ? palette.muted : palette.dim },
              unread ? { color: palette.text } : null,
            ]}
            numberOfLines={1}
          >
            {line}
          </Text>
          {dot ? <View style={[local.dot, { backgroundColor: dot }]} /> : null}
        </View>
      </View>
    </Tappable>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  top: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingLeft: space.xl,
    paddingRight: space.lg,
    paddingBottom: space.xs,
  },
  switch: { paddingHorizontal: space.lg, paddingTop: space.sm, paddingBottom: space.xs },
  groupFaces: { width: 50, height: 56 },
  groupFace: { position: "absolute", left: 11 },
  title: { ...type.title, fontWeight: "700", flex: 1 },
  hero: { alignItems: "center", gap: 2, paddingTop: space.md, paddingBottom: space.xl },
  badge: {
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
    gap: space.md + 2,
    paddingHorizontal: space.xl,
    paddingVertical: space.sm + 2,
    minHeight: 72,
  },
  text: { flex: 1, minWidth: 0, gap: 3 },
  line: { flexDirection: "row", alignItems: "center", gap: space.sm },
  name: { ...type.headline, fontWeight: "500", flex: 1 },
  nameStrong: { fontWeight: "700" },
  time: { ...type.caption, fontVariant: ["tabular-nums"] },
  preview: { ...type.footnote, flex: 1 },
  dot: { width: 9, height: 9, borderRadius: 5 },
});
