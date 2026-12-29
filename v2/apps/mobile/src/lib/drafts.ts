import { conversationThreads } from "@zli-v2/client-runtime";
import type { ThreadProjection } from "@zli-v2/contracts";
import { useCallback, useSyncExternalStore } from "react";

import type { PhotoDraft } from "./attachments.js";
import type { DraftChip } from "./composerChips.js";

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

/** Unsent words by chat, so leaving a chat and coming back keeps them. They last until the app closes. */
const drafts = new Map<string, string>();

export function setDraft(key: string, text: string): void {
  if (text) drafts.set(key, text);
  else drafts.delete(key);
  changed();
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

export function useDraft(key: string): [string, (text: string) => void] {
  const draft = useSyncExternalStore(subscribe, () => readDraft(key));
  return [draft, useCallback((text: string) => setDraft(key, text), [key])];
}

/** What is typed now without a message that has gone out, for one sent while the person kept typing. */
export function withoutSent(current: string, sent: string): string {
  return current.startsWith(sent) ? current.slice(sent.length).trimStart() : current;
}

const NO_PHOTOS: readonly PhotoDraft[] = [];
const photoDrafts = new Map<string, readonly PhotoDraft[]>();

/** Photos and files picked and not sent yet, kept the way the words are. */
export function changePhotoDraft(key: string, change: (photos: readonly PhotoDraft[]) => readonly PhotoDraft[]): void {
  const next = change(photoDrafts.get(key) ?? NO_PHOTOS);
  if (next.length > 0) photoDrafts.set(key, next);
  else photoDrafts.delete(key);
  changed();
}

export function usePhotoDraft(key: string): readonly PhotoDraft[] {
  return useSyncExternalStore(subscribe, () => photoDrafts.get(key) ?? NO_PHOTOS);
}

const NO_CHIPS: readonly DraftChip[] = [];
const chipDrafts = new Map<string, readonly DraftChip[]>();

export function changeChips(key: string, change: (chips: readonly DraftChip[]) => readonly DraftChip[]): void {
  const next = change(chipDrafts.get(key) ?? NO_CHIPS);
  if (next.length > 0) chipDrafts.set(key, next);
  else chipDrafts.delete(key);
  changed();
}

export function useChips(key: string): readonly DraftChip[] {
  return useSyncExternalStore(subscribe, () => chipDrafts.get(key) ?? NO_CHIPS);
}

/** The sent message being edited. `before` is what was typed when the edit began, which comes back after it. */
export type DraftEdit = { messageId: string; text: string; before: string };
const edits = new Map<string, DraftEdit>();

/** Puts a sent message's words in the box, to send a new version of it. */
export function startEdit(key: string, message: { messageId: string; text: string }): void {
  const before = edits.get(key)?.before ?? readDraft(key);
  edits.set(key, { ...message, before });
  setDraft(key, message.text);
}

export function endEdit(key: string): void {
  const edit = edits.get(key);
  if (!edit) return;
  edits.delete(key);
  setDraft(key, edit.before);
}

export function useDraftEdit(key: string): DraftEdit | undefined {
  return useSyncExternalStore(subscribe, () => edits.get(key));
}

/** Everything in a message box, taken out while it is on its way. */
export type TakenDraft = {
  text: string;
  photos: readonly PhotoDraft[];
  chips: readonly DraftChip[];
  edit: DraftEdit | undefined;
};

/** Empties the box for the next message. What is typed from now on is not part of the one being sent. */
export function takeDraft(key: string): TakenDraft {
  const taken = {
    text: readDraft(key),
    photos: photoDrafts.get(key) ?? NO_PHOTOS,
    chips: chipDrafts.get(key) ?? NO_CHIPS,
    edit: edits.get(key),
  };
  photoDrafts.delete(key);
  chipDrafts.delete(key);
  edits.delete(key);
  setDraft(key, taken.edit?.before ?? "");
  return taken;
}

/** Puts a message that did not go out back, ahead of what was typed since. */
export function returnDraft(key: string, taken: TakenDraft): void {
  const now = readDraft(key);
  const { edit } = taken;
  if (edit) {
    edits.set(key, { ...edit, before: now });
    drafts.set(key, taken.text);
  } else drafts.set(key, now.trim() ? `${taken.text.trimEnd()}\n\n${now}`.trimStart() : taken.text);
  if (!drafts.get(key)) drafts.delete(key);
  if (taken.photos.length > 0) photoDrafts.set(key, [...taken.photos, ...(photoDrafts.get(key) ?? [])]);
  if (taken.chips.length > 0) chipDrafts.set(key, [...taken.chips, ...(chipDrafts.get(key) ?? [])]);
  changed();
}

/** Why a chat's message did not go out, for a screen that opens after it failed. */
const failures = new Map<string, string>();

export function leaveFailure(threadId: string, error: string): void {
  failures.set(threadId, error);
}

export function takeFailure(threadId: string): string | undefined {
  const error = failures.get(threadId);
  failures.delete(threadId);
  return error;
}
