/**
 * Which conversation something a buddy says or asks belongs to. The rule lives in contracts, since the runtime
 * delivers answers by it too; the apps read it from here.
 */
export {
  type BuddyRequest,
  type BuddyTalk,
  buddyTurns,
  conversationRequests,
  helpersWaiting,
  jobGroup,
  messageGroups,
  requestGroup,
  requestMessage,
  runningMessage,
  waitingMessages,
} from "@zli-v2/contracts";

const PAGE_PREFIX = "buddies:";

/** The id a buddy conversation goes by in notifications, where a chat uses its session's id. */
export function buddyPageSession(pageId: string): string {
  return `${PAGE_PREFIX}${pageId}`;
}

/** The Buddies page a notification id stands for: a buddy's id, or `group:` and a group's id. */
export function buddyPageOf(sessionId: string): string | undefined {
  return sessionId.startsWith(PAGE_PREFIX) ? sessionId.slice(PAGE_PREFIX.length) : undefined;
}

/** The Buddies page that holds a conversation: the group's, or the buddy's own when there is no group. */
export function conversationPage(buddyId: string, groupId: string | undefined): string {
  return groupId ? `group:${groupId}` : buddyId;
}
