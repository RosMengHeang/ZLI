/**
 * Where the person was reading in each chat, as the distance from the end of the conversation, so a chat opened
 * again, or after a restart, comes back to the same place. A chat read to the end has no entry: it opens at the
 * end and follows new messages.
 */

const STORAGE_KEY = "zli.chatScroll";
/** The most chats remembered: the oldest go first. */
const LIMIT = 100;
/** Writes wait this long, so scrolling does not write storage on every frame. */
const SAVE_DELAY_MS = 400;

let positions: Map<string, number> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function load(): Map<string, number> {
  if (positions) return positions;
  positions = new Map();
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]") as unknown;
    if (Array.isArray(saved))
      for (const entry of saved)
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number" && entry[1] > 0)
          positions.set(entry[0], entry[1]);
  } catch {
    // Unreadable or blocked storage: start empty.
  }
  return positions;
}

function save(): void {
  saveTimer = undefined;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...load()]));
  } catch {
    // Full or blocked storage: positions last until the app closes.
  }
}

/** How far from the end the person left this chat, or undefined when they were at the end. */
export function readScroll(key: string): number | undefined {
  return load().get(key);
}

/** Remembers how far from the end the person is; undefined or 0 means at the end. */
export function rememberScroll(key: string, fromEnd: number | undefined): void {
  const map = load();
  const value = fromEnd && fromEnd > 0 ? Math.round(fromEnd) : undefined;
  if (map.get(key) === value) return;
  map.delete(key);
  if (value !== undefined) map.set(key, value);
  while (map.size > LIMIT) map.delete(map.keys().next().value as string);
  if (saveTimer === undefined) saveTimer = setTimeout(save, SAVE_DELAY_MS);
}

/** Writes any position still waiting, as when the app closes. */
export function flushScroll(): void {
  if (saveTimer === undefined) return;
  clearTimeout(saveTimer);
  save();
}

/** Forgets every position in memory, so tests start clean. */
export function resetScrollForTests(): void {
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = undefined;
  positions = undefined;
}
