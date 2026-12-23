import { conversationThreads } from "@zli-v2/client-runtime";
import type { ThreadProjection } from "@zli-v2/contracts";
import { useCallback, useSyncExternalStore } from "react";

import type { PhotoDraft } from "./attachments.js";

/** Unsent words by chat, so leaving a chat and coming back keeps them. They last until the app closes. */
const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

export function setDraft(key: string, text: string): void {
  if (text) drafts.set(key, text);
  else drafts.delete(key);
  for (const listener of listeners) listener();
}

/** Adds to what is already typed, on its own paragraph. */
export function addToDraft(key: string, text: string): void {
  const typed = drafts.get(key)?.trimEnd();
  setDraft(key, typed ? `${typed}\n\n${text}` : text);
}

/** What a chat's unsent words are kept under. It stays the same when another agent takes the chat over. */
export function chatDraftKey(thread: ThreadProjection, threads: readonly ThreadProjection[]): string {
  return conversationThreads(thread, threads)[0]?.threadId ?? thread.threadId;
}

export function readDraft(key: string): string {
  return drafts.get(key) ?? "";
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDraft(key: string): [string, (text: string) => void] {
  const draft = useSyncExternalStore(subscribe, () => readDraft(key));
  return [draft, useCallback((text: string) => setDraft(key, text), [key])];
}

const NO_PHOTOS: readonly PhotoDraft[] = [];
const photoDrafts = new Map<string, readonly PhotoDraft[]>();

/** Photos picked and not sent yet, kept the way the words are. */
export function changePhotoDraft(key: string, change: (photos: readonly PhotoDraft[]) => readonly PhotoDraft[]): void {
  const next = change(photoDrafts.get(key) ?? NO_PHOTOS);
  if (next.length > 0) photoDrafts.set(key, next);
  else photoDrafts.delete(key);
  for (const listener of listeners) listener();
}

export function usePhotoDraft(key: string): readonly PhotoDraft[] {
  return useSyncExternalStore(subscribe, () => photoDrafts.get(key) ?? NO_PHOTOS);
}
