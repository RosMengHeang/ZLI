import type { PullRequestInfo, RuntimeProjection } from "@zli-v2/contracts";
import { useCallback, useMemo } from "react";

import { useRuntime, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { entriesForThread, shallowArrayEqual } from "../runtime/runtimeStore.js";
import { type AgentSession, conversationThreads } from "../sessions/sessions.js";
import { Icon } from "../ui/Icon.js";
import { chatLinksIn, stackState, threadLinks, useChatPullRequests } from "./chatPullRequests.js";
import "./review.css";

/**
 * The pull requests a chat's agents linked, read for their state and checks. Every sidebar row asks for its own,
 * so this follows the links alone: text streaming into a chat renders nothing until it links a pull request.
 */
function useSessionPullRequests(session: AgentSession | undefined): readonly PullRequestInfo[] {
  const { dispatch } = useRuntime();
  const threadIds = useMemo(
    () =>
      session?.thread ? conversationThreads(session.thread, session.threads).map((thread) => thread.threadId) : [],
    [session?.thread, session?.threads],
  );
  const links = useRuntimeSelector(
    useCallback(
      (projection: RuntimeProjection | undefined) =>
        chatLinksIn((threadId) => threadLinks(entriesForThread(projection?.messages, threadId)), threadIds),
      [threadIds],
    ),
    shallowArrayEqual,
  );
  return useChatPullRequests(dispatch, session?.worktreeId, links);
}

/**
 * Every other pull request the chat has, newest first, for the Changes block to list under its own. `shipped` is the
 * one the chat merged or closed, kept with it, which may never have been linked. `folderNumber` is the pull request
 * of the branch the folder is on now, which the block already shows.
 */
export function useOtherPullRequests(
  session: AgentSession | undefined,
  shipped: PullRequestInfo | undefined,
  folderNumber: number | undefined,
): readonly PullRequestInfo[] {
  const linked = useSessionPullRequests(session);
  return useMemo(() => {
    const all =
      shipped && !linked.some((pullRequest) => pullRequest.number === shipped.number) ? [...linked, shipped] : linked;
    return all.filter((pullRequest) => pullRequest.number !== folderNumber);
  }, [linked, shipped, folderNumber]);
}

/** A chat with several pull requests, in the Recent list: a stack with their count, coloured by the worst checks. */
export function ChatPullRequestMark({ session }: { session: AgentSession }) {
  const pullRequests = useSessionPullRequests(session);
  if (pullRequests.length < 2) return null;
  const state = stackState(pullRequests);
  return (
    <span
      className={`pr-stack-mark is-${state}`}
      title={`${pullRequests.length} pull requests${state === "failed" ? ", a check failed" : state === "pending" ? ", checks running" : ""}`}
    >
      <Icon name="stack" size={12} />
      {pullRequests.length}
    </span>
  );
}
