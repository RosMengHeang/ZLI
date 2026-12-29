import type { BuddyMessage } from "@zli-v2/contracts";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { manageCommand } from "../lib/board.js";
import { sendCommand } from "../lib/launch.js";
import { answerCommand, reportRows } from "../lib/reports.js";
import { useNavigation } from "../navigation.js";
import { radius, space, type, useChatText, usePalette } from "../theme.js";
import { Button, Notice } from "../ui/components.js";

/** What the person's chats did, one line each: open the chat, or answer its question here. */
export function ReportCard({ message }: { message: BuddyMessage }) {
  const navigation = useNavigation();
  const link = useLink();
  const { projection, state } = useLinkSnapshot();
  const palette = usePalette();
  const chatText = useChatText();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  if (!projection) return null;
  const online = state.kind === "online";
  const answer = async (itemId: string, choice: string) => {
    const item = message.report?.items.find((entry) => entry.itemId === itemId);
    const command = item && answerCommand(projection, message.messageId, item, choice);
    if (command) await send(`${itemId}:${choice}`, command);
  };
  const send = async (key: string, command: { type: string } & Record<string, unknown>) => {
    setBusy(key);
    setError(undefined);
    const outcome = await sendCommand(link, command, "The answer did not reach the desktop.");
    setBusy(undefined);
    if (!outcome.ok) setError(outcome.error);
  };
  const more = message.report?.more?.length ?? 0;
  return (
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      {reportRows(projection, message).map((row, index) => (
        <View
          key={row.itemId}
          style={[
            local.row,
            index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border } : null,
          ]}
        >
          <View style={local.line}>
            <Text style={[chatText, local.text, { color: palette.text }]}>
              <Text style={local.title}>{row.title}</Text> {row.text}
            </Text>
            {row.canOpen ? (
              <Button
                label="Open"
                accessibilityLabel={`Open ${row.title}`}
                onPress={() => navigation.push({ name: "agent", threadId: row.threadId })}
              />
            ) : null}
          </View>
          {row.settled ? <Text style={[local.quiet, { color: palette.muted }]}>{row.settled}</Text> : null}
          {row.message ? (
            <Text selectable style={[local.message, { color: palette.text, backgroundColor: palette.raised }]}>
              {row.message}
            </Text>
          ) : null}
          {row.takeBack ? (
            <View style={local.choices}>
              <Button
                label="Take back"
                accessibilityLabel={`Take back ${row.title}`}
                busy={busy === row.itemId}
                disabled={!online || busy !== undefined}
                onPress={() => void send(row.itemId, manageCommand(row.threadId, true))}
              />
            </View>
          ) : null}
          {row.choices.length > 0 ? (
            <View style={local.choices}>
              {row.choices.map((choice) => (
                <Button
                  key={choice}
                  label={choice}
                  busy={busy === `${row.itemId}:${choice}`}
                  disabled={!online || busy !== undefined}
                  onPress={() => void answer(row.itemId, choice)}
                />
              ))}
            </View>
          ) : null}
        </View>
      ))}
      {more > 0 ? (
        <Text
          style={[
            local.more,
            { color: palette.muted, borderTopColor: palette.border, borderTopWidth: StyleSheet.hairlineWidth },
          ]}
        >
          and {more} more
        </Text>
      ) : null}
      {message.report?.note ? (
        <Text
          style={[
            local.more,
            { color: palette.muted, borderTopColor: palette.border, borderTopWidth: StyleSheet.hairlineWidth },
          ]}
        >
          {message.report.note}
        </Text>
      ) : null}
      {error ? <Notice tone="error" message={error} /> : null}
    </View>
  );
}

/** The Primary's offer to watch the person's chats, made once. */
export function WatchOffer() {
  const link = useLink();
  const { state } = useLinkSnapshot();
  const palette = usePalette();
  const chatText = useChatText();
  const [busy, setBusy] = useState<"yes" | "no">();
  const [error, setError] = useState<string>();
  const answer = async (choice: "yes" | "no") => {
    setBusy(choice);
    setError(undefined);
    const failed = "The answer did not reach the desktop.";
    // The offer goes only once watching is really on, so a failed try can be made again.
    let outcome =
      choice === "yes" ? await sendCommand(link, { type: "buddies.watch.set", on: true }, failed) : undefined;
    if (!outcome || outcome.ok) outcome = await sendCommand(link, { type: "buddies.watch.offered" }, failed);
    setBusy(undefined);
    if (!outcome.ok) setError(outcome.error);
  };
  const off = state.kind !== "online" || busy !== undefined;
  return (
    <View style={local.offer}>
      <Text style={[chatText, { color: palette.text }]}>
        Want me to keep an eye on your chats? I'll tell you here when one finishes, fails or needs you.
      </Text>
      <View style={local.choices}>
        <Button
          label="Yes, watch them"
          variant="primary"
          busy={busy === "yes"}
          disabled={off}
          onPress={() => void answer("yes")}
        />
        <Button label="Not now" busy={busy === "no"} disabled={off} onPress={() => void answer("no")} />
      </View>
      {error ? <Notice tone="error" message={error} /> : null}
    </View>
  );
}

const local = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.island, paddingHorizontal: space.md },
  row: { paddingVertical: space.md, gap: space.sm },
  line: { flexDirection: "row", alignItems: "center", gap: space.md },
  text: { flex: 1 },
  title: { fontWeight: "600" },
  quiet: { ...type.footnote },
  message: { ...type.footnote, padding: space.md, borderRadius: radius.md },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  more: { ...type.footnote, paddingVertical: space.md },
  offer: { gap: space.md, paddingHorizontal: 2, paddingVertical: space.sm },
});
