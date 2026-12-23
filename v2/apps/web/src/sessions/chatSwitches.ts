import { ChatSwitches, conversationThreads, switchContext, workRecord } from "@zli-v2/client-runtime";
import type { ChatSwitch, RuntimeProjection } from "@zli-v2/contracts";
import { useSyncExternalStore } from "react";

import { providerDisplayName } from "../agent/providers.js";
import { latestSummary, summaryContext } from "../chat/compaction.js";

const DATABASE = "zli.chat-switches";
const STORE = "switches";
const KEY = "waiting";

/** IndexedDB, since the files a waiting switch holds outgrow localStorage. */
function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function finished<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Without storage, as in a private window, a switch waits until the window closes.
const store = typeof indexedDB === "undefined" ? undefined : openStore().catch(() => undefined);
let writing: Promise<unknown> = Promise.resolve();

/** The agent switches waiting to be made, the phones' ones too. */
export const chatSwitches = new ChatSwitches((json) => {
  if (!store) return;
  writing = writing
    .then(async () => {
      const database = await store;
      if (database) await finished(database.transaction(STORE, "readwrite").objectStore(STORE).put(json, KEY));
    })
    .catch(() => undefined);
});
// Writes line up behind the first read, so a switch made in between does not wipe what was saved.
if (store)
  writing = store
    .then(async (database) => {
      if (!database) return;
      const saved: unknown = await finished(database.transaction(STORE).objectStore(STORE).get(KEY));
      if (typeof saved === "string") chatSwitches.load(saved);
    })
    .catch(() => undefined);

export function useChatSwitch(threadId: string): { waiting: ChatSwitch | undefined; running: boolean } {
  const waiting = useSyncExternalStore(chatSwitches.subscribe, () => chatSwitches.get(threadId));
  const running = useSyncExternalStore(chatSwitches.subscribe, () => chatSwitches.isRunning(threadId));
  return { waiting, running };
}

/** What the next agent reads first. A chat compacted into a summary hands over the summary and what came after it. */
export function chatSwitchContext(projection: RuntimeProjection, threadId: string): string | undefined {
  const thread = projection.threads.find((entry) => entry.threadId === threadId);
  if (!thread) return undefined;
  const chain = conversationThreads(thread, projection.threads);
  const ids = new Set<string>(chain.map((entry) => entry.threadId));
  const summary = latestSummary((projection.messages ?? []).filter((message) => ids.has(message.threadId)));
  if (!summary) return switchContext(projection, threadId);
  return summaryContext({
    ...summary,
    branch:
      projection.worktrees.find((entry) => entry.worktreeId === thread.worktreeId)?.branch ?? "the current branch",
    nameOf: (message) => {
      const writer = chain.find((entry) => entry.threadId === message.threadId);
      return writer ? (writer.name ?? providerDisplayName(writer.provider, projection.providers)) : "Agent";
    },
    record: workRecord({
      activities: (projection.activities ?? []).filter((activity) => ids.has(activity.threadId)),
      review: projection.reviews?.find((review) => review.worktreeId === thread.worktreeId),
    }),
  });
}
