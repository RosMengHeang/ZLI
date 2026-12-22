import { conversationRequests } from "@zli-v2/client-runtime";
import type { RuntimeProjection } from "@zli-v2/contracts";
import { View } from "react-native";

import { space } from "../theme.js";
import { RequestCard } from "./RequestCard.js";

/** What a buddy asks from its own chat, or any buddy from a group's, answered where it was asked. */
export function BuddyRequests({
  projection,
  where,
}: {
  projection: RuntimeProjection | undefined;
  where: { buddyId: string } | { groupId: string };
}) {
  const requests = projection ? conversationRequests(projection, where) : [];
  if (!projection || requests.length === 0) return null;
  return (
    <View style={{ gap: space.sm, paddingVertical: space.sm }}>
      {requests.map(({ request }) => (
        <RequestCard
          key={request.requestId}
          request={request}
          provider={projection.threads.find((thread) => thread.threadId === request.threadId)?.provider ?? ""}
        />
      ))}
    </View>
  );
}
