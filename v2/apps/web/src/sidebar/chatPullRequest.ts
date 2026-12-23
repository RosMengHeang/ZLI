import type { PullRequestInfo } from "@zli-v2/contracts";

type ChatTimes = { createdAt?: string | undefined; updatedAt?: string | undefined };

const time = (value: string | undefined) => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? undefined : parsed;
};

/**
 * The pull request a chat worked on, from the one on its folder's branch now (`current`) and the one it merged or
 * closed before (`shipped`). A folder outlives its chats, so its pull request is not always theirs:
 * - one that merged or closed before the chat started is not the chat's: a new chat in that folder, or a branch
 *   reusing an old pull request's name, would otherwise settle at once;
 * - a chat that shipped a pull request of its own keeps it while another chat's newer pull request runs in the same
 *   folder, unless the chat has been at work since that one was opened.
 * A time the forge or the chat does not give counts in favour of `current`.
 *
 * `linked` are the pull requests the chat's agents linked in their replies, read by link. They find the chat's work
 * on branches the folder has left: a chat can open several and go back to main before they merge. Only ones opened
 * after the chat started count, so a chat that links someone else's pull request does not take it on. While one of
 * them is still open the chat's work is not done.
 */
export function chatPullRequest(
  chat: ChatTimes,
  current: PullRequestInfo | undefined,
  shipped: PullRequestInfo | undefined,
  linked: readonly PullRequestInfo[] = [],
): PullRequestInfo | undefined {
  const own = linked.filter((pullRequest) => openedSince(pullRequest, chat));
  const closedOwn = newest([shipped, ...own.filter((pullRequest) => pullRequest.state !== "OPEN")]);
  const folder = folderPullRequest(chat, current, closedOwn);
  if (folder?.state === "OPEN") return folder;
  return newest(own.filter((pullRequest) => pullRequest.state === "OPEN")) ?? folder;
}

function openedSince(pullRequest: PullRequestInfo, chat: ChatTimes): boolean {
  const openedAt = time(pullRequest.createdAt);
  const startedAt = time(chat.createdAt);
  return openedAt === undefined || startedAt === undefined || openedAt >= startedAt;
}

/** The latest to close, or for open ones the latest opened; without times, the first given. */
function newest(pullRequests: readonly (PullRequestInfo | undefined)[]): PullRequestInfo | undefined {
  let best: PullRequestInfo | undefined;
  for (const pullRequest of pullRequests) {
    if (!pullRequest) continue;
    const at = time(pullRequest.closedAt ?? pullRequest.createdAt);
    const bestAt = best ? time(best.closedAt ?? best.createdAt) : undefined;
    if (!best || (at !== undefined && (bestAt === undefined || at > bestAt))) best = pullRequest;
  }
  return best;
}

function folderPullRequest(
  chat: ChatTimes,
  current: PullRequestInfo | undefined,
  shipped: PullRequestInfo | undefined,
): PullRequestInfo | undefined {
  if (!current) return shipped;
  const closedAt = time(current.closedAt);
  const chatCreatedAt = time(chat.createdAt);
  if (current.state !== "OPEN" && closedAt !== undefined && chatCreatedAt !== undefined && closedAt < chatCreatedAt) {
    return shipped;
  }
  if (shipped && shipped.number !== current.number) {
    const openedAt = time(current.createdAt);
    const chatUpdatedAt = time(chat.updatedAt);
    if (openedAt !== undefined && chatUpdatedAt !== undefined && chatUpdatedAt < openedAt) return shipped;
  }
  return current;
}

/**
 * What a settle choice was made against: the chat's merged or closed pull request, or none. A choice holds while
 * this stays the same; once the chat ships another pull request, the automatic rule takes over again.
 */
export function settleKey(pullRequest: PullRequestInfo | undefined): string {
  return pullRequest && pullRequest.state !== "OPEN" ? `${pullRequest.number}:${pullRequest.state}` : "none";
}
