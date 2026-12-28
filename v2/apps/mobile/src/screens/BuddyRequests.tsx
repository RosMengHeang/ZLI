import { conversationRequests, helpersWaiting } from "@zli-v2/client-runtime";
import type { RuntimeProjection } from "@zli-v2/contracts";
import { StyleSheet, Text, View } from "react-native";

import { useNavigation } from "../navigation.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { BuddyFace } from "../ui/BuddyFace.js";
import { Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { RequestCard } from "./RequestCard.js";

/**
 * What a buddy asks from its own chat, or any buddy from a group's, answered where it was asked. A teammate the group
 * asked for help asks in its own chat, so the group only says so and opens it.
 */
export function BuddyRequests({
  projection,
  where,
}: {
  projection: RuntimeProjection | undefined;
  where: { buddyId: string } | { groupId: string };
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const inGroup = "groupId" in where;
  const requests = projection ? conversationRequests(projection, where) : [];
  const helpers = projection && inGroup ? helpersWaiting(projection, where.groupId) : [];
  if (!projection || (requests.length === 0 && helpers.length === 0)) return null;
  return (
    <View style={local.list}>
      {requests.map(({ buddy, request }) => (
        <View key={request.requestId} style={local.asked}>
          {inGroup ? (
            <View style={local.who}>
              <BuddyFace buddy={buddy} size={18} body />
              <Text style={[type.meta, local.name, { color: palette.text }]}>{buddy.name}</Text>
            </View>
          ) : null}
          <RequestCard
            request={request}
            provider={projection.threads.find((thread) => thread.threadId === request.threadId)?.provider ?? ""}
          />
        </View>
      ))}
      {helpers.map((buddy) => (
        <Tappable
          key={buddy.buddyId}
          accessibilityRole="button"
          accessibilityLabel={`${buddy.name} is waiting for you`}
          accessibilityHint="Opens its chat"
          onPress={() => navigation.push({ name: "buddy", buddyId: buddy.buddyId })}
          focusRadius={radius.md}
          style={({ pressed }) => [
            local.helper,
            { backgroundColor: pressed ? palette.raised : palette.attention, borderColor: palette.border },
          ]}
        >
          <BuddyFace buddy={buddy} size={18} body />
          <Text style={[type.body, local.helperText, { color: palette.tones.amber.ink }]}>
            {buddy.name} is waiting for you
          </Text>
          <Icon name="chevronRight" size={14} color={palette.dim} />
        </Tappable>
      ))}
    </View>
  );
}

const local = StyleSheet.create({
  list: { gap: space.sm, paddingVertical: space.sm },
  asked: { gap: space.xs },
  who: { flexDirection: "row", alignItems: "center", gap: space.xs },
  name: { fontWeight: "600" },
  helper: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.md,
  },
  helperText: { flex: 1 },
});
