import type { ThreadActivityProjection, ThreadMessageProjection, ThreadProjection } from "@zli-v2/contracts";

/** Computes a value once per array or object. The projection replaces a part whenever it changes, so none go stale. */
export function oncePer<Key extends object, Value>(build: (key: Key) => Value): (key: Key) => Value {
  const known = new WeakMap<Key, { value: Value }>();
  return (key) => {
    const hit = known.get(key);
    if (hit) return hit.value;
    const value = build(key);
    known.set(key, { value });
    return value;
  };
}

export function groupBy<Item>(
  items: readonly Item[],
  keyOf: (item: Item) => string | undefined,
): ReadonlyMap<string, Item[]> {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Whether a message has anything to show, as client-runtime's threadMessages decides it. */
function hasContent(message: ThreadMessageProjection): boolean {
  return /\S/u.test(message.text) || Boolean(message.attachments?.length) || Boolean(message.visual);
}

/** Every chat's visible messages, for lists that read all chats at once. */
export const messagesByThread = oncePer((messages: readonly ThreadMessageProjection[]) =>
  groupBy(messages, (message) => (hasContent(message) ? message.threadId : undefined)),
);

const NO_ACTIVITIES: readonly ThreadActivityProjection[] = [];
const activitiesByThread = oncePer((activities: readonly ThreadActivityProjection[]) =>
  groupBy(activities, (activity) => activity.threadId),
);

export function activitiesOf(
  activities: readonly ThreadActivityProjection[] | undefined,
  threadId: string,
): readonly ThreadActivityProjection[] {
  return (activities && activitiesByThread(activities).get(threadId)) ?? NO_ACTIVITIES;
}

export const threadsById = oncePer(
  (threads: readonly ThreadProjection[]): ReadonlyMap<string, ThreadProjection> =>
    new Map(threads.map((thread) => [thread.threadId, thread])),
);

/** Which thread carried each one on, by the same rule as client-runtime's latestThread. */
const successors = oncePer((threads: readonly ThreadProjection[]) => {
  const next = new Map<string, ThreadProjection>();
  for (const thread of threads) {
    if (thread.continues && !thread.joins && thread.status !== "failed") next.set(thread.continues, thread);
  }
  return next;
});

/** Whether another agent took this chat over, so the chat goes on under that one. */
export function wasTakenOver(threads: readonly ThreadProjection[], threadId: string): boolean {
  const next = successors(threads).get(threadId);
  return next !== undefined && next.threadId !== threadId;
}

/** The thread a chat goes on under, after any agents that took it over. */
export function carriedBy(threads: readonly ThreadProjection[], threadId: string): string {
  const next = successors(threads);
  const seen = new Set([threadId]);
  let current = threadId;
  for (let after = next.get(current); after && !seen.has(after.threadId); after = next.get(current)) {
    current = after.threadId;
    seen.add(current);
  }
  return current;
}

/** Whether two thread lists differ only in when an agent last did something, which happens on every word. */
export function sameThreads(before: readonly ThreadProjection[], after: readonly ThreadProjection[]): boolean {
  if (before === after) return true;
  if (before.length !== after.length) return false;
  return before.every((thread, index) => {
    const now = after[index];
    return now !== undefined && (thread === now || sameApartFromTime(thread, now));
  });
}

function sameApartFromTime(before: ThreadProjection, after: ThreadProjection): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof ThreadProjection>;
  return [...keys].every((key) => key === "updatedAt" || before[key] === after[key]);
}
