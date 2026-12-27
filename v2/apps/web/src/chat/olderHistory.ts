import {
  MAX_MESSAGES_PER_THREAD,
  type RpcResponse,
  ThreadHistoryResult,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { makeCommandId } from "../runtime/commandId.js";

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

/** Older messages read per step up. A few screens of a long chat, without a long wait. */
export const HISTORY_PAGE = 200;

/** Asks the runtime for stored messages; undefined when it could not answer. */
export async function readHistory(
  dispatch: Dispatch,
  request: { threadIds: readonly string[]; before?: string | undefined; limit?: number; window?: true },
): Promise<ThreadHistoryResult | undefined> {
  try {
    const response = await dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: {
        type: "thread.history",
        threadIds: [...request.threadIds],
        ...(request.before ? { before: request.before } : {}),
        ...(request.limit ? { limit: request.limit } : {}),
        ...(request.window ? { window: true } : {}),
      },
    });
    return response?.accepted ? ThreadHistoryResult.safeParse(response.result).data : undefined;
  } catch {
    return undefined;
  }
}

export type OlderHistory = {
  /** Messages older than the ones the projection keeps, oldest first. Empty until the person scrolls up. */
  older: readonly ThreadMessageProjection[];
  /** Whether stored messages may remain before the oldest one held. */
  more: boolean;
  /** Older messages existed but are no longer stored. */
  lost: boolean;
  status: "idle" | "loading" | "failed";
  /** Reads the next page up. Resolves once it is in, or has failed. */
  loadOlder(): Promise<void>;
};

const NONE: readonly ThreadMessageProjection[] = [];

type State = {
  threadId: string;
  older: readonly ThreadMessageProjection[];
  more: boolean | undefined;
  lost: boolean;
  status: OlderHistory["status"];
};

/**
 * A chat's messages beyond the newest ones the projection keeps, read from the runtime a page at a time as the
 * person scrolls up. Messages that leave the kept ones while older ones are shown join them, so the chat reads
 * on without a gap.
 */
export function useOlderHistory(
  dispatch: Dispatch | undefined,
  threadId: string,
  kept: readonly ThreadMessageProjection[],
): OlderHistory {
  const [state, setState] = useState<State>(() => fresh(threadId));
  const current = state.threadId === threadId ? state : fresh(threadId);
  const keptRef = useRef(kept);
  const askedForOlder = useRef(false);

  useEffect(() => {
    const before = keptRef.current;
    keptRef.current = kept;
    // Until older messages are asked for there are none to join, and setting state would draw the chat twice
    // for every streamed word.
    if (before === kept || !askedForOlder.current) return;
    const present = new Set(kept.map((message) => message.messageId));
    const head = kept[0]?.messageId;
    const left: ThreadMessageProjection[] = [];
    // Only messages from before the oldest kept one left by the cap; anything else was deleted on purpose.
    for (const message of before) {
      if (message.messageId === head) break;
      if (!present.has(message.messageId)) left.push(message);
    }
    // Checked before setting state: an update after every streamed word, even one that changes nothing, makes a quick
    // run of words fail as an endless loop (React error #185).
    if (left.length === 0) return;
    setState((value) => {
      if (value.threadId !== threadId || value.older.length === 0) return value;
      const held = new Set(value.older.map((message) => message.messageId));
      return { ...value, older: [...value.older, ...left.filter((message) => !held.has(message.messageId))] };
    });
  }, [kept, threadId]);

  const loadOlder = useCallback(async () => {
    if (!dispatch) return;
    askedForOlder.current = true;
    const oldest = (current.older[0] ?? keptRef.current[0])?.messageId;
    setState({ ...current, status: "loading" });
    const page = await readHistory(dispatch, { threadIds: [threadId], before: oldest, limit: HISTORY_PAGE });
    setState((value) => {
      const base = value.threadId === threadId ? value : fresh(threadId);
      if (!page) return { ...base, status: "failed" };
      const held = new Set([...base.older, ...keptRef.current].map((message) => message.messageId));
      const added = page.messages.filter((message) => !held.has(message.messageId));
      return { threadId, older: [...added, ...base.older], more: page.more, lost: page.lost, status: "idle" };
    });
  }, [current, dispatch, threadId]);

  return {
    older: current.older.length > 0 ? current.older : NONE,
    // Until the runtime has answered, a chat at the kept count may have more stored before it.
    more: current.more ?? kept.length >= MAX_MESSAGES_PER_THREAD,
    lost: current.lost,
    status: current.status,
    loadOlder,
  };
}

function fresh(threadId: string): State {
  return { threadId, older: NONE, more: undefined, lost: false, status: "idle" };
}
