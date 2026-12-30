import { machineChats } from "@zli-v2/client-runtime";
import { buddyWorkRule, type RuntimeProjection, redactSecrets, type ThreadProjection } from "@zli-v2/contracts";

/** One of the person's own chats, by the name they know it by. */
export type PersonChat = { thread: ThreadProjection; title: string; project?: string };

/** The person's own chats, newest first: none of a buddy's, and none that another chat started. */
export function personChats(state: RuntimeProjection): PersonChat[] {
  const buddyWork = buddyWorkRule(state);
  const threads = new Map(state.threads.map((thread) => [thread.threadId as string, thread]));
  return machineChats(state).flatMap((chat) => {
    const thread = threads.get(chat.threadId);
    if (!thread || buddyWork(thread)) return [];
    const title = redactSecrets(chat.title).text.replace(/\s+/gu, " ").trim() || "New chat";
    return [{ thread, title, ...(chat.project ? { project: chat.project } : {}) }];
  });
}

/** The chats the words can mean: the one with that id, else those of that name, else those whose name holds it. */
export function chatsNamed(state: RuntimeProjection, words: string): PersonChat[] {
  const chats = personChats(state);
  const wanted = words.trim().toLowerCase();
  if (!wanted) return [];
  const byId = chats.filter(({ thread }) => thread.threadId === wanted || thread.sessionId === wanted);
  if (byId.length > 0) return byId;
  const same = chats.filter(({ title }) => title.toLowerCase() === wanted);
  return same.length > 0 ? same : chats.filter(({ title }) => title.toLowerCase().includes(wanted));
}
