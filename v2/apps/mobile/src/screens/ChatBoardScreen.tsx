import type { BoardRow } from "@zli-v2/client-runtime";
import { useMemo, useState } from "react";
import { SectionList, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { boardSections, manageCommand, primaryOf, rowFacts } from "../lib/board.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, EmptyState, Header, Notice, Tappable } from "../ui/components.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { useSlowProjection } from "./useChatBoard.js";

/** Where every one of the person's chats stands: open one, give it to the Primary, or take it back. */
export function ChatBoardScreen() {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const { projection, now } = useSlowProjection(snapshot.projection);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const sections = useMemo(() => (projection ? boardSections(projection, now, all) : []), [projection, now, all]);
  const primary = projection && primaryOf(projection);
  const online = snapshot.state.kind === "online";
  const run = async (key: string, command: { type: string } & Record<string, unknown>) => {
    setBusy(key);
    setError(undefined);
    const outcome = await sendCommand(link, command, "That did not reach the desktop.");
    setBusy(undefined);
    if (!outcome.ok) setError(outcome.error);
  };

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header title="Chats" onBack={navigation.back} />
      <ConnectionBanner />
      {error ? <Notice tone="error" message={error} /> : null}
      {!projection || sections.length === 0 ? (
        <EmptyState
          busy={!projection}
          title={projection ? "No chats at work" : "Loading your chats"}
          {...(projection ? { message: "The ones you start show here, with what each one does or needs." } : {})}
        />
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(row) => row.chatId}
          stickySectionHeadersEnabled={false}
          contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
          renderSectionHeader={({ section }) => (
            <Text accessibilityRole="header" style={[local.group, { color: palette.muted }]}>
              {section.title}
            </Text>
          )}
          renderItem={({ item }) => (
            <Row
              row={item}
              facts={rowFacts(item, now, primary?.name ?? "")}
              primary={primary?.name}
              busy={busy === item.chatId}
              disabled={!online || busy !== undefined}
              onMove={() => void run(item.chatId, manageCommand(item.threadId, item.managed))}
            />
          )}
          renderSectionFooter={({ section }) =>
            section.hidden > 0 ? (
              <View style={local.more}>
                <Button label={`Show ${section.hidden} more`} onPress={() => setAll(true)} />
              </View>
            ) : null
          }
          ListFooterComponent={
            primary && projection.managed?.length ? (
              <View style={[local.foot, { borderTopColor: palette.border }]}>
                <Text style={[local.footText, { color: palette.muted }]}>
                  Stops the chats {primary.name} has and gives them back to you.
                </Text>
                <Button
                  label="Stop all"
                  busy={busy === "stop"}
                  disabled={!online || busy !== undefined}
                  onPress={() => void run("stop", { type: "buddies.manage.stop" })}
                />
              </View>
            ) : undefined
          }
        />
      )}
    </View>
  );
}

function Row({
  row,
  facts,
  primary,
  busy,
  disabled,
  onMove,
}: {
  row: BoardRow;
  facts: string;
  primary: string | undefined;
  busy: boolean;
  disabled: boolean;
  onMove(): void;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  return (
    <View style={local.row}>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={[row.title, row.line, facts].filter(Boolean).join(", ")}
        accessibilityHint="Opens the chat"
        onPress={() => navigation.push({ name: "agent", threadId: row.threadId })}
        focusRadius={radius.md}
        style={({ pressed }) => [local.open, pressed ? { backgroundColor: palette.raised } : null]}
      >
        <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
          {row.title}
        </Text>
        <Text
          style={[local.line, { color: row.group === "needs" ? palette.tones.amber.ink : palette.muted }]}
          numberOfLines={2}
        >
          {row.line}
        </Text>
        {facts ? (
          <Text style={[local.facts, { color: palette.dim }]} numberOfLines={1}>
            {facts}
          </Text>
        ) : null}
      </Tappable>
      {primary ? (
        <Button
          label={row.managed ? "Take back" : `Give to ${primary}`}
          accessibilityLabel={row.managed ? `Take back ${row.title}` : `Give ${row.title} to ${primary}`}
          busy={busy}
          disabled={disabled}
          onPress={onMove}
        />
      ) : null}
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.md },
  group: { ...type.footnote, fontWeight: "600", paddingHorizontal: space.sm, paddingTop: space.lg },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm },
  open: {
    flex: 1,
    minHeight: TAP,
    gap: 2,
    paddingHorizontal: space.sm,
    paddingVertical: space.sm,
    borderRadius: radius.md,
  },
  title: { ...type.body, fontWeight: "600" },
  line: { ...type.footnote },
  facts: { ...type.caption },
  more: { alignItems: "flex-start", paddingHorizontal: space.sm, paddingTop: space.xs },
  foot: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    marginTop: space.lg,
    paddingTop: space.md,
    paddingHorizontal: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  footText: { ...type.footnote, flex: 1 },
});
