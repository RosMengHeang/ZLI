import type { RuntimeProjection } from "@zli-v2/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { useLink } from "../LinkContext.js";
import { messagesByThread } from "../lib/listIndex.js";
import { addOlder, keepLeaving, nextOlder, type OlderPages, readOlder } from "../lib/olderHistory.js";

const NONE: OlderPages = new Map();

export type OlderMessages = {
  pages: OlderPages;
  more: boolean;
  /** Some were sent before the desktop's store begins. */
  lost: boolean;
  loading: boolean;
  error: string | undefined;
  load: () => void;
};

/** A chat's messages from before the newest ones, which are all the desktop sends by itself. Read when asked for. */
export function useOlderMessages(
  projection: RuntimeProjection | undefined,
  /** The threads the chat went through, first one first, joined by a space. */
  chain: string,
): OlderMessages {
  const link = useLink();
  const [pages, setPages] = useState<OlderPages>(NONE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const messages = projection?.messages;
  const last = useRef(messages);
  useEffect(() => {
    const before = last.current;
    last.current = messages;
    if (!messages || !before || before === messages || pages.size === 0) return;
    const then = messagesByThread(before);
    const now = messagesByThread(messages);
    let next: Map<string, NonNullable<ReturnType<OlderPages["get"]>>> | undefined;
    for (const [threadId, page] of pages) {
      const joined = keepLeaving(page, then.get(threadId) ?? [], now.get(threadId) ?? []);
      if (joined === page) continue;
      next ??= new Map(pages);
      next.set(threadId, joined);
    }
    if (next) setPages(next);
  }, [messages, pages]);

  const kept = (threadId: string) => (messages ? (messagesByThread(messages).get(threadId) ?? []) : []);
  const target = nextOlder(chain.split(" "), (threadId) => kept(threadId).length, pages);
  const load = useCallback(() => {
    if (!target || loading) return;
    const known = () => messagesByThread(last.current ?? []).get(target) ?? [];
    const oldest = (pages.get(target)?.messages[0] ?? known()[0])?.messageId;
    setLoading(true);
    setError(undefined);
    void readOlder(link, target, oldest).then((outcome) => {
      setLoading(false);
      if (!outcome.ok) return setError(outcome.error);
      setPages((current) => new Map(current).set(target, addOlder(current.get(target), outcome.page, known())));
    });
  }, [link, target, loading, pages]);

  return {
    pages,
    more: target !== undefined,
    lost: [...pages.values()].some((page) => page.lost),
    loading,
    error,
    load,
  };
}
