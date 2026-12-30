import { chatRequests, machineChats } from "@zli-v2/client-runtime";
import { type BuddyProjection, mutedAs, type RuntimeProjection } from "@zli-v2/contracts";

import { providerDisplayName } from "../agent/providers.js";
import { type PendingRequest, RequestPager } from "../chat/RequestCard.js";
import { customChatTitle } from "../sessions/chatTitles.js";
import type { Run } from "./useRun.js";

/** What the chats the Primary looks after ask the person, answered here without opening them. */
export function ChatRequests({
  primary,
  projection,
  run,
  onOpenChat,
}: {
  primary: BuddyProjection;
  projection: RuntimeProjection;
  run: Run;
  onOpenChat(threadId: string): void;
}) {
  const requests = chatRequests(projection);
  if (requests.length === 0) return null;
  const titles = new Map(machineChats(projection).map((chat) => [chat.threadId as string, chat.title]));
  const advice = new Map(
    (projection.buddyMessages ?? [])
      .flatMap((message) => message.report?.items ?? [])
      .flatMap((item) => (item.requestId && item.advice ? [[item.requestId, item.advice] as const] : [])),
  );
  const asks = requests.flatMap((request): PendingRequest[] => {
    const { threadId, requestId } = request;
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    if (!thread) return [];
    const said = advice.get(requestId);
    return [
      {
        request,
        provider: thread.provider,
        displayName: providerDisplayName(thread.provider, projection.providers),
        projectId: projection.worktrees.find(({ worktreeId }) => worktreeId === thread.worktreeId)?.projectId,
        chat: {
          title: customChatTitle(mutedAs(thread)) ?? titles.get(threadId) ?? "A chat",
          onOpen: () => onOpenChat(threadId),
          ...(said ? { advice: `${primary.name}: ${said}` } : {}),
        },
        onRespond: (decision) => run({ type: "thread.respond", threadId, requestId, decision }),
        onAnswer: (answers) => run({ type: "thread.user-input", threadId, requestId, answers }),
      },
    ];
  });
  return (
    <div className="buddy-chat-requests">
      <RequestPager requests={asks} />
    </div>
  );
}
