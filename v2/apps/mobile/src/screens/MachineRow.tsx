import type { PhoneMachineChat } from "@zli-v2/remote-protocol";
import { memo } from "react";
import { Text, View } from "react-native";

import { listTime } from "../lib/buddies.js";
import { useNavigation } from "../navigation.js";
import { usePalette } from "../theme.js";
import { Tappable } from "../ui/components.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { chatRowStyles, inkOf, Marked, Place } from "./ChatRow.js";

/** A chat on another computer, laid out like the desktop's own chats beside it. It opens; its menu is in the chat. */
export const MachineRow = memo(function MachineRow({
  chat,
  machineId,
  machineName,
  icon,
  compact,
  words = "",
}: {
  chat: PhoneMachineChat;
  machineId: string;
  machineName: string;
  /** Set in a list that mixes machines: the row then names its machine, after this icon, in place of the project. */
  icon?: IconName | undefined;
  compact: boolean;
  /** What was searched for, set heavier. */
  words?: string;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const time = listTime(chat.lastAt);
  const where = [chat.project, chat.branch].filter(Boolean).join(" · ");
  const doing = chat.text ?? (chat.status === "working" ? "Working" : "No messages yet");
  const tone = chat.needsYou ? "amber" : chat.status === "failed" ? "red" : undefined;
  const short = compact && !tone;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[chat.title, chat.needsYou ? "needs you" : undefined, doing, where, `on ${machineName}`]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens the chat."
      onPress={() => navigation.push({ name: "machineChat", machineId, machineName, threadId: chat.threadId })}
      focusRadius={0}
      style={({ pressed }) => [
        chatRowStyles.row,
        short ? chatRowStyles.short : null,
        pressed ? { backgroundColor: palette.raised } : null,
      ]}
    >
      <View style={chatRowStyles.mark}>
        <ProviderMark provider={chat.provider} size={22} color={palette.text} />
      </View>
      <View style={chatRowStyles.text}>
        <View style={chatRowStyles.line}>
          <Text style={[chatRowStyles.title, { color: palette.text }]} numberOfLines={1}>
            <Marked text={chat.title} words={words} />
          </Text>
          {time ? <Text style={[chatRowStyles.time, { color: palette.dim }]}>{time}</Text> : null}
        </View>
        {short ? null : (
          <View style={chatRowStyles.line}>
            <Text style={[chatRowStyles.doing, { color: inkOf(palette, tone) }]} numberOfLines={1}>
              <Marked text={doing} words={words} />
            </Text>
            {compact ? null : icon ? (
              <>
                <Icon name={icon} size={13} color={palette.dim} />
                <Place project={machineName} />
              </>
            ) : (
              <Place project={chat.project} branch={chat.branch} />
            )}
          </View>
        )}
      </View>
    </Tappable>
  );
});
