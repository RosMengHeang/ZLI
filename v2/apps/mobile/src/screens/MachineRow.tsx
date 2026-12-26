import type { PhoneMachineChat } from "@zli-v2/remote-protocol";
import { memo } from "react";
import { Text, View } from "react-native";

import { listTime } from "../lib/buddies.js";
import { useNavigation } from "../navigation.js";
import { usePalette } from "../theme.js";
import { Tappable } from "../ui/components.js";
import { AgentMarks } from "../ui/ProviderMark.js";
import { chatRowStyles, inkOf } from "./ChatRow.js";

/** A chat on another computer, laid out like the desktop's own chats beside it. It opens; its menu is in the chat. */
export const MachineRow = memo(function MachineRow({
  chat,
  machineId,
  machineName,
  compact,
}: {
  chat: PhoneMachineChat;
  machineId: string;
  machineName: string;
  compact: boolean;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const time = listTime(chat.lastAt);
  const where = [chat.project, chat.branch].filter(Boolean).join(" · ");
  const doing = chat.text ?? (chat.status === "working" ? "Working" : "No messages yet");
  const tone = chat.needsYou ? "amber" : chat.status === "failed" ? "red" : undefined;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[chat.title, chat.needsYou ? "needs you" : undefined, doing, where, `on ${machineName}`]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens the chat."
      onPress={() => navigation.push({ name: "machineChat", machineId, machineName, threadId: chat.threadId })}
      focusRadius={0}
      style={({ pressed }) => [chatRowStyles.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <View style={chatRowStyles.mark}>
        <AgentMarks providers={[chat.provider]} color={palette.text} ringColor={palette.surface} />
      </View>
      <View style={chatRowStyles.text}>
        <View style={chatRowStyles.line}>
          <Text style={[chatRowStyles.title, { color: palette.text }]} numberOfLines={1}>
            {chat.title}
          </Text>
          {time ? <Text style={[chatRowStyles.time, { color: palette.dim }]}>{time}</Text> : null}
        </View>
        <Text style={[chatRowStyles.doing, { color: inkOf(palette, tone) }]} numberOfLines={1}>
          {doing}
        </Text>
        {compact || !where ? null : (
          <Text style={[chatRowStyles.where, { color: palette.dim }]} numberOfLines={1}>
            {where}
          </Text>
        )}
      </View>
    </Tappable>
  );
});
