import { useDeferredValue, useMemo, useState } from "react";
import { SectionList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useMachines, useQuietSnapshot, useRunGroups } from "../LinkContext.js";
import { listTime } from "../lib/buddies.js";
import { type HomeItem, machineItems } from "../lib/homeList.js";
import { type ChatHit, MIN_SEARCH, recentChats, searchChats, searchMachines } from "../lib/searchChats.js";
import { useNavigation } from "../navigation.js";
import { GUTTER, space, type, usePalette } from "../theme.js";
import { EmptyState, IconButton, SearchField, Tappable } from "../ui/components.js";
import type { IconName } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { chatRowStyles, inkOf, ListHead, MARK_COLUMN, Marked, Place } from "./ChatRow.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { MachineRow } from "./MachineRow.js";

type Found = { kind: "hit"; key: string; hit: ChatHit } | Extract<HomeItem, { kind: "machineChat" }>;
type Group = { key: string; title: string; count: number; icon?: IconName; note?: string; data: Found[] };

/** Finds a chat by its name, its branch, its project, or something said in it. The newest chats wait below the field. */
export function SearchScreen() {
  const navigation = useNavigation();
  const { projection } = useQuietSnapshot();
  const machines = useMachines();
  const runs = useRunGroups();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [query, setQuery] = useState("");
  // Reading every message takes longer than a key press, so typing goes first.
  const wanted = useDeferredValue(query.trim());
  const searching = wanted.length >= MIN_SEARCH;
  const manyProjects = (projection?.projects.length ?? 0) > 1;
  const groups = useMemo((): Group[] => {
    if (!projection) return [];
    if (!searching) return hitGroup("recent", "Recent", recentChats(projection, runs));
    const { chats, messages } = searchChats(projection, wanted, runs);
    return [
      ...hitGroup("chats", "Chats", chats),
      ...hitGroup("messages", "In messages", messages),
      ...machineGroups(machineItems(searchMachines(machines, wanted))),
    ];
  }, [projection, machines, runs, searching, wanted]);
  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <View style={[local.top, { paddingTop: insets.top + space.xs }]}>
        <IconButton icon="arrowLeft" label="Back" variant="plain" onPress={navigation.back} />
        <View style={local.field}>
          <SearchField
            label="Search chats"
            placeholder="Search chats"
            value={query}
            onChangeText={setQuery}
            autoFocus
          />
        </View>
      </View>
      <ConnectionBanner />
      <SectionList
        sections={groups}
        keyExtractor={(item) => item.key}
        renderSectionHeader={({ section }) => (
          <ListHead
            title={section.title}
            count={section.key === "recent" ? undefined : section.count}
            icon={section.icon}
            note={section.note}
          />
        )}
        renderItem={({ item }) =>
          item.kind === "hit" ? (
            <Hit hit={item.hit} words={searching ? wanted : ""} manyProjects={manyProjects} />
          ) : (
            <MachineRow
              chat={item.chat}
              machineId={item.machineId}
              machineName={item.machineName}
              compact={false}
              words={wanted}
            />
          )
        }
        ItemSeparatorComponent={() => <View style={[local.divider, { backgroundColor: palette.separator }]} />}
        stickySectionHeadersEnabled={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: insets.bottom + space.xl }}
        ListEmptyComponent={
          !projection ? (
            <EmptyState busy title="Loading your chats" />
          ) : searching ? (
            <EmptyState
              icon="search"
              title={`Nothing found for "${wanted}"`}
              message="Search looks at names, projects, branches and the newest messages of each chat."
            />
          ) : (
            <EmptyState icon="message" title="No chats yet" message="Chats you start show up here." />
          )
        }
      />
    </View>
  );
}

function hitGroup(key: string, title: string, hits: ChatHit[]): Group[] {
  if (hits.length === 0) return [];
  const data = hits.map((hit): Found => ({ kind: "hit", key: hit.thread.threadId, hit }));
  return [{ key, title, count: hits.length, data }];
}

function machineGroups(items: readonly HomeItem[]): Group[] {
  const groups: Group[] = [];
  for (const item of items) {
    if (item.kind === "machine") {
      const { key, title, count, cloud, note } = item;
      groups.push({ key, title, count, icon: cloud ? "cloud" : "monitor", note, data: [] });
    } else if (item.kind === "machineChat") groups.at(-1)?.data.push(item);
  }
  return groups;
}

/** A chat laid out as in Chats. One found by what was said shows those words instead of what it is doing. */
function Hit({ hit, words, manyProjects }: { hit: ChatHit; words: string; manyProjects: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { thread, name, branch, project, line, match, at } = hit;
  const time = listTime(at);
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[name, match?.snippet ?? line.text, project, branch, time].filter(Boolean).join(", ")}
      accessibilityHint={match ? "Opens the chat at this message." : "Opens the chat."}
      onPress={() =>
        navigation.push({
          name: "agent",
          threadId: thread.threadId,
          ...(match ? { messageId: match.messageId } : {}),
        })
      }
      focusRadius={0}
      style={({ pressed }) => [chatRowStyles.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <View style={chatRowStyles.mark}>
        <ProviderMark provider={thread.provider} size={22} color={palette.text} />
      </View>
      <View style={chatRowStyles.text}>
        <View style={chatRowStyles.line}>
          <Text style={[chatRowStyles.title, { color: palette.text }]} numberOfLines={1}>
            <Marked text={name} words={words} />
          </Text>
          {time ? <Text style={[chatRowStyles.time, { color: palette.dim }]}>{time}</Text> : null}
        </View>
        {match ? (
          <Text style={[local.snippet, { color: palette.muted }]} numberOfLines={2}>
            {match.snippet.slice(0, match.start)}
            <Text style={[chatRowStyles.marked, { color: palette.text }]}>
              {match.snippet.slice(match.start, match.start + match.length)}
            </Text>
            {match.snippet.slice(match.start + match.length)}
          </Text>
        ) : (
          <View style={chatRowStyles.line}>
            <Text style={[chatRowStyles.doing, { color: inkOf(palette, line.tone) }]} numberOfLines={1}>
              {line.text}
            </Text>
            <Place project={manyProjects ? project : undefined} branch={branch} />
          </View>
        )}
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
    paddingLeft: space.sm,
    paddingRight: GUTTER,
    paddingBottom: space.sm,
  },
  field: { flex: 1 },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: GUTTER + MARK_COLUMN + space.md },
  snippet: { ...type.footnote },
});
