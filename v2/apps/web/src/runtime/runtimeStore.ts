import { ProjectionStore, ThreadSteps } from "@zli-v2/client-runtime";
import { isBuddyHome, type RuntimeProjection } from "@zli-v2/contracts";

import type { ZliBridge } from "./bridge.js";
import { createStepHolds, readThreadSteps, type StepHolds } from "./threadSteps.js";

export type RuntimeStore = {
  getSnapshot(): RuntimeProjection | undefined;
  subscribe(listener: () => void): () => void;
  /** Keeps these chats' steps in the projection until the returned function is called. */
  holdSteps(threadIds: readonly string[]): () => void;
  /** Keeps updates coming while the window is hidden, as in the tray, until the returned function is called. */
  followHidden(): () => void;
};

const HIDDEN_UPDATE_MS = 250;

/**
 * Holds the latest projection outside React so components can subscribe to the parts they read.
 * Projections pushed by the runtime always apply. The first fetch only applies when nothing newer
 * arrived while it was in flight, since a slow reply would otherwise roll the state back.
 */
export function createRuntimeStore(bridge: ZliBridge | undefined): RuntimeStore & { start(): () => void } {
  let projection: RuntimeProjection | undefined;
  const listeners = new Set<() => void>();
  const stepHolds = createStepHolds();
  const publish = (raw: RuntimeProjection) => {
    const incoming = withoutBuddyHomes(raw);
    const next = projection ? shareUnchanged(projection, incoming) : incoming;
    if (next === projection) return;
    projection = next;
    for (const listener of listeners) listener();
  };
  // Folded updates are published at most once per frame; a streaming reply can fold many events in one.
  // A hidden window draws no frames, so work that goes on without the person asks for a timer as well.
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let following = 0;
  const follow = () => {
    if (following > 0 && pending) timer ??= setTimeout(() => flushFolded(), HIDDEN_UPDATE_MS);
  };
  const cancelFlush = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = undefined;
    timer = undefined;
  };
  let pending: RuntimeProjection | undefined;
  const setFolded = (next: RuntimeProjection) => {
    pending = next;
    if (typeof requestAnimationFrame !== "function") return flushFolded();
    frame ??= requestAnimationFrame(flushFolded);
    follow();
  };
  const flushFolded = () => {
    cancelFlush();
    const next = pending;
    pending = undefined;
    if (!next) return;
    projection = withoutBuddyHomes(next);
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => projection,
    holdSteps: stepHolds.hold,
    followHidden() {
      following += 1;
      let released = false;
      // What a hidden window had not shown yet counts from now on.
      if (pending) flushFolded();
      return () => {
        if (!released) following -= 1;
        released = true;
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      if (!bridge) return () => undefined;
      if (bridge.runtime.onProjectionChange) {
        const stopFolding = startFolding(bridge, stepHolds, (next) => setFolded(next));
        return () => {
          stopFolding();
          cancelFlush();
          pending = undefined;
        };
      }
      let active = true;
      const unsubscribe = bridge.runtime.onProjection((next) => {
        if (active) publish(next);
      });
      void bridge.runtime
        .getProjection()
        .then((initial) => {
          if (!active || !initial) return;
          if (projection && projection.lastSequence >= initial.lastSequence) return;
          publish(initial);
        })
        .catch(() => undefined);
      return () => {
        active = false;
        unsubscribe();
      };
    },
  };
}

/**
 * Keeps the page's own copy of the projection by folding each event the shell forwards. Entries an event
 * did not touch keep their objects, so nothing has to be compared to find what changed.
 */
function startFolding(
  bridge: ZliBridge,
  stepHolds: StepHolds,
  publish: (projection: RuntimeProjection) => void,
): () => void {
  const store = new ProjectionStore();
  const steps = new ThreadSteps(store, (threadId) => readThreadSteps(bridge, threadId));
  const detachHolds = stepHolds.attach(steps);
  let active = true;
  let fetching = false;
  let missedThrough = 0;
  const fetch = async () => {
    if (fetching) return;
    fetching = true;
    try {
      // A gap can arrive while the initial snapshot is crossing the bridge.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        missedThrough = 0;
        const fetched = await bridge.runtime.getProjection();
        if (!active || !fetched) return;
        const current = store.current();
        if (!current) steps.replace(fetched);
        else if (fetched.lastSequence > current.lastSequence) steps.replace(shareUnchanged(current, fetched));
        if ((store.current()?.lastSequence ?? 0) >= missedThrough) return;
      }
    } catch {
      // A later gap requests another snapshot.
    } finally {
      fetching = false;
    }
  };
  const unsubscribeStore = store.subscribe((projection) => {
    if (active) publish(projection);
  });
  const unsubscribe = bridge.runtime.onProjectionChange?.((change) => {
    if (!active) return;
    if (change.kind === "replace") {
      // A replaced projection is a fresh copy; parts equal to the page's copy keep their objects.
      const current = store.current();
      steps.replace(current ? shareUnchanged(current, change.projection) : change.projection);
    }
    // An event that does not follow the page's copy means one was missed: fetch the whole projection again.
    else if (store.applyValidated(change.envelope) === "gap") {
      missedThrough = Math.max(missedThrough, change.envelope.sequence);
      void fetch();
    }
  });
  void fetch();
  return () => {
    active = false;
    detachHolds();
    steps.stop();
    unsubscribeStore();
    unsubscribe?.();
  };
}

/**
 * The projection without the buddies' homes project, so no project list, picker or sidebar shows it. Its
 * worktrees and chats stay: a buddy's page shows its home's browser, and its web jobs open like any job.
 */
export function withoutBuddyHomes(projection: RuntimeProjection): RuntimeProjection {
  // Partial projections (tests, older runtimes) may come without a project list.
  if (!projection.projects?.some((project) => isBuddyHome(project))) return projection;
  return { ...projection, projects: projection.projects.filter((project) => !isBuddyHome(project)) };
}

/**
 * Returns `next` with every part that equals the matching part of `previous` replaced by the
 * previous object. Projections cross the context bridge as fresh copies, so without this every
 * array and object would look changed to reference comparisons on each update.
 */
export function shareUnchanged<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous;
  if (Array.isArray(previous) && Array.isArray(next)) {
    let shared: unknown[] | undefined;
    const common = Math.min(previous.length, next.length);
    for (let index = 0; index < common; index++) {
      const value = shareUnchanged(previous[index], next[index]);
      if (!Object.is(value, previous[index])) shared ??= previous.slice(0, index);
      shared?.push(value);
    }
    if (!shared && previous.length === next.length) return previous;
    shared ??= previous.slice(0, common);
    for (let index = common; index < next.length; index++) shared.push(next[index]);
    return shared as T;
  }
  if (!isPlainObject(previous) || !isPlainObject(next)) return next;
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  let shared: Record<string, unknown> | undefined;
  for (const key of nextKeys) {
    const known = Object.hasOwn(previous, key);
    const value = known ? shareUnchanged(previous[key], next[key]) : next[key];
    if (known && Object.is(value, previous[key])) continue;
    shared ??= { ...previous };
    Object.defineProperty(shared, key, { value, writable: true, enumerable: true, configurable: true });
  }
  if (shared || previousKeys.length !== nextKeys.length) {
    shared ??= { ...previous };
    for (const key of previousKeys) if (!Object.hasOwn(next, key)) delete shared[key];
  }
  return (shared ?? previous) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

type Selection<T> = { source: RuntimeProjection | undefined; selector: unknown; value: T };

/**
 * Returns a getSnapshot function for useSyncExternalStore that maps the projection through `selector`.
 * The previous result is returned again while the projection is the same object, or while `isEqual`
 * says the new result matches it, so subscribers re-render only when their slice changes.
 */
export function createSelection<T>(
  getProjection: () => RuntimeProjection | undefined,
  isEqual: (left: T, right: T) => boolean = Object.is,
) {
  let cached: Selection<T> | undefined;
  return (selector: (projection: RuntimeProjection | undefined) => T): T => {
    const source = getProjection();
    if (cached && cached.source === source && cached.selector === selector) return cached.value;
    const value = selector(source);
    if (cached && isEqual(cached.value, value)) {
      cached = { source, selector, value: cached.value };
      return cached.value;
    }
    cached = { source, selector, value };
    return value;
  };
}

export function shallowArrayEqual<T>(left: readonly T[] | undefined, right: readonly T[] | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
  return true;
}

type ThreadIndex = ReadonlyMap<string, readonly unknown[]>;
type Keyed = { threadId: string };

const byThreadCache = new WeakMap<readonly Keyed[], ThreadIndex>();
const EMPTY: readonly never[] = [];
/** Lists indexed most recently, so the next version of one can reuse its index. */
const recentlyIndexed: WeakRef<readonly Keyed[]>[] = [];
const RECENT_LISTS = 4;

/**
 * The entries of one thread, from a list indexed once per projection update and shared by every chat.
 * The same array comes back while that thread's entries are unchanged.
 */
export function entriesForThread<T extends { threadId: string }>(
  entries: readonly T[] | undefined,
  threadId: string,
): readonly T[] {
  if (!entries || entries.length === 0) return EMPTY;
  let index = byThreadCache.get(entries);
  if (!index) {
    index = patchedIndex(entries) ?? groupByThread(entries);
    byThreadCache.set(entries, index);
    recentlyIndexed.unshift(new WeakRef(entries));
    recentlyIndexed.length = Math.min(recentlyIndexed.length, RECENT_LISTS);
  }
  return (index.get(threadId) as readonly T[] | undefined) ?? EMPTY;
}

function groupByThread(entries: readonly Keyed[]): ThreadIndex {
  const grouped = new Map<string, Keyed[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.threadId);
    if (list) list.push(entry);
    else grouped.set(entry.threadId, [entry]);
  }
  return grouped;
}

/**
 * A streamed update changes one thread's entries and leaves the rest of the list as it was. When `entries`
 * is such a change of a recently indexed list, only the threads it touched are indexed again; every other
 * thread keeps its array, so chats showing those threads do not re-render.
 */
function patchedIndex(entries: readonly Keyed[]): ThreadIndex | undefined {
  for (const previous of recentlyIndexed) {
    const before = previous.deref();
    if (!before) continue;
    let start = 0;
    const shorter = Math.min(before.length, entries.length);
    while (start < shorter && before[start] === entries[start]) start += 1;
    // A different list (messages next to activities) shares nothing at its start.
    if (start === 0 && shorter > 0) continue;
    let end = 0;
    while (end < shorter - start && before[before.length - 1 - end] === entries[entries.length - 1 - end]) end += 1;
    const removed = groupByThread(before.slice(start, before.length - end));
    const added = groupByThread(entries.slice(start, entries.length - end));
    // Each touched thread keeps its entries around the changed stretch, so only the kept end has to be counted.
    const kept = new Map<string, number>();
    for (let at = entries.length - end; at < entries.length; at += 1) {
      const { threadId } = entries[at] as Keyed;
      kept.set(threadId, (kept.get(threadId) ?? 0) + 1);
    }
    const index = new Map(byThreadCache.get(before));
    for (const threadId of new Set([...removed.keys(), ...added.keys()])) {
      const old = index.get(threadId) ?? [];
      const gone = removed.get(threadId) ?? EMPTY;
      const fresh = added.get(threadId) ?? EMPTY;
      // Entries that only sat between the changed ones leave their thread as it was.
      if (shallowArrayEqual(gone, fresh)) continue;
      const tail = old.length - (kept.get(threadId) ?? 0);
      const list = [...old.slice(0, tail - gone.length), ...fresh, ...old.slice(tail)];
      if (list.length > 0) index.set(threadId, list);
      else index.delete(threadId);
    }
    return index;
  }
  return undefined;
}

/** The entries of several threads, in the order the space-separated ids give. Compare with shallowArrayEqual. */
export function entriesForThreads<T extends { threadId: string }>(
  entries: readonly T[] | undefined,
  threadIds: string,
): readonly T[] {
  if (!threadIds) return EMPTY;
  if (!threadIds.includes(" ")) return entriesForThread(entries, threadIds);
  return threadIds.split(" ").flatMap((threadId) => entriesForThread(entries, threadId));
}

const orderedCache = new WeakMap<readonly unknown[], Map<string, readonly unknown[]>>();

/**
 * The entries of several threads in the order they arrived, across threads, so a chat with more than one
 * agent reads in the order things were said. Compare with shallowArrayEqual.
 */
export function entriesInOrder<T extends { threadId: string }>(
  entries: readonly T[] | undefined,
  threadIds: string,
): readonly T[] {
  if (!entries || entries.length === 0 || !threadIds) return EMPTY;
  if (!threadIds.includes(" ")) return entriesForThread(entries, threadIds);
  let byKey = orderedCache.get(entries);
  if (!byKey) {
    byKey = new Map();
    orderedCache.set(entries, byKey);
  }
  const cached = byKey.get(threadIds) as readonly T[] | undefined;
  if (cached) return cached;
  const wanted = new Set(threadIds.split(" "));
  const picked = entries.filter((entry) => wanted.has(entry.threadId));
  byKey.set(threadIds, picked);
  return picked;
}

const SHELL_IGNORED = new Set<keyof RuntimeProjection>([
  "messages",
  "activities",
  "requests",
  "queuedMessages",
  "usage",
  "checkpoints",
  "lastSequence",
]);

/**
 * Equality for the workspace shell. Chat views read messages, activities, and requests themselves,
 * so the shell only needs the first user message of each thread, which names the agent.
 */
export function sameShellProjection(
  left: RuntimeProjection | undefined,
  right: RuntimeProjection | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)] as (keyof RuntimeProjection)[]);
  for (const key of keys) {
    if (SHELL_IGNORED.has(key)) continue;
    if (key === "threads" ? !sameShellThreads(left.threads, right.threads) : left[key] !== right[key]) return false;
  }
  return sameTitles(left.messages, right.messages);
}

/**
 * Every streamed reply moves its thread's updatedAt. The shell shows that time to the minute and sorts by
 * it, so a change inside the same minute does not re-render the shell.
 */
function sameShellThreads(left: RuntimeProjection["threads"], right: RuntimeProjection["threads"]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    if (!a || !b || !sameExceptUpdatedMinute(a, b)) return false;
  }
  return true;
}

function sameExceptUpdatedMinute(left: object, right: object): boolean {
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (key === "updatedAt") {
      if (typeof a[key] !== "string" || typeof b[key] !== "string") return false;
      if ((a[key] as string).slice(0, 16) !== (b[key] as string).slice(0, 16)) return false;
    } else if (a[key] !== b[key]) return false;
  }
  return true;
}

const titlesCache = new WeakMap<NonNullable<RuntimeProjection["messages"]>, ReadonlyMap<string, string>>();

function firstUserMessages(messages: RuntimeProjection["messages"]): ReadonlyMap<string, string> {
  const cached = messages ? titlesCache.get(messages) : undefined;
  if (cached) return cached;
  const titles = new Map<string, string>();
  for (const message of messages ?? []) {
    if ((message.role !== "user" && message.role !== "agent") || titles.has(message.threadId) || !message.text.trim())
      continue;
    titles.set(message.threadId, message.text);
  }
  if (messages) titlesCache.set(messages, titles);
  return titles;
}

function sameTitles(left: RuntimeProjection["messages"], right: RuntimeProjection["messages"]): boolean {
  if (left === right) return true;
  const a = firstUserMessages(left);
  const b = firstUserMessages(right);
  if (a.size !== b.size) return false;
  for (const [threadId, text] of a) if (b.get(threadId) !== text) return false;
  return true;
}
