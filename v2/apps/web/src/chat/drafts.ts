/**
 * Unsent text by message box, kept across switching chats and restarting the app. It lives in this browser's
 * storage only; when that is blocked, as in a private window, drafts last until the app closes.
 */
import { useCallback, useSyncExternalStore } from "react";

const STORAGE_KEY = "zli.drafts";
/** The most drafts kept: the oldest go first. */
const LIMIT = 50;
/** The longest draft kept, so storage never fills with a pasted log. */
const MAX_CHARS = 20_000;

let drafts: Map<string, string> | undefined;
/** Keys holding more than whitespace. Replaced only when that membership changes, so lists redraw rarely. */
let filled: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function load(): Map<string, string> {
  if (drafts) return drafts;
  drafts = new Map();
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]") as unknown;
    if (Array.isArray(saved))
      for (const entry of saved)
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string")
          drafts.set(entry[0], entry[1]);
  } catch {
    // Unreadable or blocked storage: start empty.
  }
  filled = filledKeys(drafts);
  return drafts;
}

function filledKeys(map: Map<string, string>): Set<string> {
  return new Set([...map].filter(([, text]) => text.trim()).map(([key]) => key));
}

function save(map: Map<string, string>): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...map]));
  } catch {
    // Full or blocked storage: the draft still lives in memory.
  }
  const next = filledKeys(map);
  if (next.size !== filled.size || [...next].some((key) => !filled.has(key))) filled = next;
  for (const listener of listeners) listener();
}

export function readDraft(key: string): string {
  return load().get(key) ?? "";
}

export function writeDraft(key: string, text: string): void {
  const map = load();
  if (map.get(key) === (text || undefined)) return;
  map.delete(key);
  if (text) map.set(key, text.slice(0, MAX_CHARS));
  while (map.size > LIMIT) map.delete(map.keys().next().value as string);
  save(map);
}

/**
 * Moves a draft to a new key, as when a chat's session id arrives after its first message. The text in the
 * box wins; the old key is dropped only when it still holds that same text, so another chat's draft is safe.
 */
export function moveDraft(from: string, to: string, text: string): void {
  if (from === to) return;
  if (readDraft(from) === text) writeDraft(from, "");
  writeDraft(to, text);
}

/** Where the New agent dialog keeps its message: typed and not started, or started and never delivered. */
export const NEW_AGENT_DRAFT = "new-agent";

/** Where a chat's side question keeps its unsent text, beside the chat's own draft under `chatKey`. */
export function sideDraftKey(chatKey: string): string {
  return `side:${chatKey}`;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The keys whose drafts hold more than whitespace. */
export function useFilledDrafts(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => {
      load();
      return filled;
    },
    () => filled,
  );
}

/** One draft's text, kept current while it is typed elsewhere. */
export function useDraftText(key: string): string {
  return useSyncExternalStore(
    subscribe,
    useCallback(() => readDraft(key), [key]),
    () => "",
  );
}

/**
 * Attachments of a draft that can outlive the app: files picked by path, and pasted text up to a size that
 * storage holds. Images are bytes in memory and are not kept.
 */
export type KeptAttachment =
  | { kind: "text"; id: string; name: string; text: string; lines: number }
  | { kind: "file"; id: string; name: string; path: string; size: number };

const ATTACHMENTS_KEY = "zli.draftAttachments";
/** The most pasted text kept per draft, so storage never fills with a pasted log. */
const MAX_KEPT_TEXT = 200_000;

let keptAttachments: Map<string, KeptAttachment[]> | undefined;

function loadAttachments(): Map<string, KeptAttachment[]> {
  if (keptAttachments) return keptAttachments;
  keptAttachments = new Map();
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(ATTACHMENTS_KEY) ?? "[]") as unknown;
    if (Array.isArray(saved))
      for (const entry of saved)
        if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1]))
          keptAttachments.set(entry[0], (entry[1] as unknown[]).filter(isKeptAttachment));
  } catch {
    // Unreadable or blocked storage: start empty.
  }
  return keptAttachments;
}

function isKeptAttachment(value: unknown): value is KeptAttachment {
  const entry = value as KeptAttachment;
  if (typeof entry !== "object" || entry === null || typeof entry.id !== "string" || typeof entry.name !== "string")
    return false;
  if (entry.kind === "text") return typeof entry.text === "string" && typeof entry.lines === "number";
  return entry.kind === "file" && typeof entry.path === "string" && typeof entry.size === "number";
}

export function readDraftAttachments(key: string): KeptAttachment[] {
  return loadAttachments().get(key) ?? [];
}

export function writeDraftAttachments(key: string, attachments: readonly KeptAttachment[]): void {
  const map = loadAttachments();
  let textBudget = MAX_KEPT_TEXT;
  const kept = attachments.filter((entry) => {
    if (entry.kind !== "text") return true;
    textBudget -= entry.text.length;
    return textBudget >= 0;
  });
  const before = JSON.stringify(map.get(key) ?? []);
  if (before === JSON.stringify(kept)) return;
  map.delete(key);
  if (kept.length > 0) map.set(key, kept);
  while (map.size > LIMIT) map.delete(map.keys().next().value as string);
  try {
    globalThis.localStorage?.setItem(ATTACHMENTS_KEY, JSON.stringify([...map]));
  } catch {
    // Full or blocked storage: the attachments still live in the box until the app closes.
  }
}

/** Moves a draft's attachments with its text, so they do not turn up in the next chat that uses the old key. */
export function moveDraftAttachments(from: string, to: string): void {
  if (from === to) return;
  const moving = readDraftAttachments(from);
  if (moving.length === 0) return;
  writeDraftAttachments(from, []);
  if (readDraftAttachments(to).length === 0) writeDraftAttachments(to, moving);
}

/** Forgets every draft in memory, so tests start clean. */
export function resetDraftsForTests(): void {
  drafts = undefined;
  filled = new Set();
  keptAttachments = undefined;
}
