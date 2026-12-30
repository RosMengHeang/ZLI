import type { RuntimeProjection } from "@zli-v2/contracts";
import { StyleSheet, Text, View } from "react-native";

import { chatAsks } from "../lib/board.js";
import { useNavigation } from "../navigation.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { RequestCard } from "./RequestCard.js";

/** What the chats the Primary looks after ask the person, answered here without opening them. */
export function ChatRequests({ projection }: { projection: RuntimeProjection | undefined }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const asks = chatAsks(projection);
  if (asks.length === 0) return null;
  return (
    <View style={local.list}>
      {asks.map(({ request, provider, title, advice }) => (
        <View key={request.requestId}>
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`Open ${title}`}
            onPress={() => navigation.push({ name: "agent", threadId: request.threadId })}
            focusRadius={radius.md}
            style={({ pressed }) => [local.chat, pressed ? { opacity: 0.7 } : null]}
          >
            <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
              {title}
            </Text>
            <Icon name="chevronRight" size={14} color={palette.dim} />
          </Tappable>
          <RequestCard request={request} provider={provider} />
          {advice ? <Text style={[local.advice, { color: palette.muted }]}>{advice}</Text> : null}
        </View>
      ))}
    </View>
  );
}

const local = StyleSheet.create({
  list: { gap: space.md, paddingVertical: space.sm },
  chat: { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: TAP, paddingHorizontal: 2 },
  title: { ...type.body, fontWeight: "600", flexShrink: 1 },
  advice: { ...type.footnote, paddingHorizontal: 2, paddingTop: space.sm },
});
