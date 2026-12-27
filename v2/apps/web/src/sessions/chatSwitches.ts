import { ChatSwitches, conversationThreads } from "@zli-v2/client-runtime";
import {
  type ChatSwitch,
  conversationHeadThread,
  type RpcResponse,
  type RuntimeProjection,
  redactSecrets,
} from "@zli-v2/contracts";

import { providerDisplayName } from "../agent/providers.js";
import { checkpointBefore, checkpointContext } from "../chat/checkpoint.js";
import { latestSummary, summaryContext } from "../chat/compaction.js";
import { currentMachine } from "../runtime/machine.js";
import type { RuntimeStore } from "../runtime/runtimeStore.js";
import { useExternalStore } from "../runtime/useExternalStore.js";
import { takeoverContext } from "./handoff.js";
import { readProjectBranch } from "./projectBranch.js";

const DATABASE = "zli.chat-switches";
const STORE = "switches";
// Each machine has its own chats, and the page loads again to show another one.
const KEY = `waiting:${currentMachine()?.machineId ?? "local"}`;
const STEPS_MS = 5_000;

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
  const waiting = useExternalStore(chatSwitches.subscribe, () => chatSwitches.get(threadId));
  const running = useExternalStore(chatSwitches.subscribe, () => chatSwitches.isRunning(threadId));
  return { waiting, running };
}

/** The projection once the steps of these chats are in it. After a while it goes on without them. */
async function withSteps(store: RuntimeStore, threadIds: readonly string[]): Promise<RuntimeProjection | undefined> {
  const ready = () => !store.getSnapshot()?.parkedThreads?.some((id) => threadIds.includes(id));
  const release = [store.followHidden(), store.holdSteps(threadIds)];
  try {
    await new Promise<void>((resolve) => {
      if (ready()) return resolve();
      const finish = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = setTimeout(finish, STEPS_MS);
      const stop = store.subscribe(() => {
        if (ready()) finish();
      });
    });
    return store.getSnapshot();
  } finally {
    for (const free of release) free();
  }
}

/**
 * What an agent that takes a chat over from `threadId` reads first: the same handoff the chat's own message box
 * sends, for messages that go out without it.
 */
export async function chatSwitchContext(
  store: RuntimeStore,
  dispatch: (request: unknown) => Promise<RpcResponse | undefined>,
  threadId: string,
): Promise<string | undefined> {
  const before = store.getSnapshot();
  const thread = before?.threads.find((entry) => entry.threadId === threadId);
  if (!thread) return undefined;
  const chain = conversationThreads(thread, before?.threads);
  const ids = chain.map((entry) => entry.threadId as string);
  const projection = await withSteps(store, ids);
  if (!projection) return undefined;
  const worktree = projection.worktrees.find((entry) => entry.worktreeId === thread.worktreeId);
  const messages = (projection.messages ?? []).filter((message) => ids.includes(message.threadId));
  const activities = (projection.activities ?? []).filter((step) => ids.includes(step.threadId));
  const shared = {
    branch: worktree?.branch ?? "the current branch",
    nameOf: (message: { threadId: string }) => {
      const writer = chain.find((entry) => entry.threadId === message.threadId);
      return writer ? (writer.name ?? providerDisplayName(writer.provider, projection.providers)) : "Agent";
    },
  };
  // A chat compacted into a summary hands over the summary and what came after it.
  const summary = latestSummary(messages);
  const context = summary
    ? summaryContext({
        ...summary,
        ...shared,
        byAnother: true,
        kept: checkpointContext(checkpointBefore(summary.requestId, messages, activities)),
      })
    : takeoverContext({
        ...shared,
        messages,
        activities,
        git: worktree ? await readProjectBranch(dispatch, worktree.projectId, worktree.worktreeId) : undefined,
      });
  const startedBy = chain.find((entry) => entry.startedBy)?.startedBy;
  const parent = startedBy && conversationHeadThread(projection.threads, startedBy);
  const report = parent ? `Report to the parent agent ${parent.threadId} when finished or blocked.` : undefined;
  return [report && redactSecrets(report).text, context].filter(Boolean).join("\n\n") || undefined;
}
