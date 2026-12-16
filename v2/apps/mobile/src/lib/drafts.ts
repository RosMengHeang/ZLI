import { useCallback, useSyncExternalStore } from "react";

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
