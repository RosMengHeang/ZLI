/**
 * Messages on their way or that did not go out, by message box, kept apart from the draft so a failed send never
 * overwrites what the person typed since. Each is written before it is sent, so a message cut off by a crash or a
 * closed chat still waits here with its id, and Retry reaches only those that did not get it.
 *
 * Text, files by path and pasted text survive a restart in this browser's storage. Images are bytes held in
 * memory only, so after a restart the entry says they are gone and asks for them again.
 */
import { useCallback } from "react";
import { useExternalStore } from "../runtime/useExternalStore.js";
import { forgetDelivery } from "./delivery.js";
import type { KeptAttachment } from "./drafts.js";

export type UnsentMessage = {
  /** The message's own id, kept across retries so a retry reaches only those that missed it. */
  id: string;
  /** What the person typed, put back in the box by Edit. */
  text: string;
  /** The message as it went out, with its chips and file references, sent again as is by Retry. */
  outgoing: string;
  /** Files by path and pasted text it carried. */
  kept: KeptAttachment[];
  /** Attachments held in memory only, such as images: gone after a restart. */
  inMemory: number;
  /** Which attachments went with it, so the same text with other attachments is a new message. */
  signature: string;
  flip?: boolean;
  error?: string;
  /**
   * sending: on its way. failed: waits for Retry, Edit or Discard. box: back in the message box, where sending
   * it unchanged keeps its id.
   */
  status: "sending" | "failed" | "box";
};

const STORAGE_KEY = "zli.unsent";
/** Message boxes kept at most: the oldest go first. */
const LIMIT = 50;
/** Messages kept per box. */
const PER_BOX = 10;
/** The most pasted text kept per message, so storage never fills with a pasted log. */
export const MAX_KEPT_TEXT = 200_000;
/** Boxes that live only as long as their message box, such as one with no draft key. */
const LOCAL_PREFIX = "local:";

const NONE: readonly UnsentMessage[] = [];

let boxes: Map<string, readonly UnsentMessage[]> | undefined;
/** Ids sent in this run of the app and not answered yet. A "sending" entry not among them was cut off. */
const inFlight = new Set<string>();
/** What a message carried that storage cannot hold, such as image bytes, by message id. */
const held = new Map<string, unknown>();
const listeners = new Set<() => void>();

function load(): Map<string, readonly UnsentMessage[]> {
  if (boxes) return boxes;
  boxes = new Map();
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]") as unknown;
    if (Array.isArray(saved))
      for (const entry of saved)
        if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1]))
          boxes.set(entry[0], (entry[1] as unknown[]).filter(isUnsent));
  } catch {
    // Unreadable or blocked storage: start empty.
  }
  return boxes;
}

function isUnsent(value: unknown): value is UnsentMessage {
  const entry = value as UnsentMessage;
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof entry.id === "string" &&
    typeof entry.text === "string" &&
    typeof entry.outgoing === "string" &&
    Array.isArray(entry.kept) &&
    typeof entry.inMemory === "number" &&
    typeof entry.signature === "string" &&
    (entry.status === "sending" || entry.status === "failed" || entry.status === "box")
  );
}

function save(map: Map<string, readonly UnsentMessage[]>): void {
  const evicted: string[] = [];
  for (const [key, list] of map)
    if (list.length > PER_BOX) {
      evicted.push(...list.slice(0, -PER_BOX).map((entry) => entry.id));
      map.set(key, list.slice(-PER_BOX));
    }
  while (map.size > LIMIT) {
    const oldest = map.keys().next().value as string;
    evicted.push(...(map.get(oldest) ?? []).map((entry) => entry.id));
    map.delete(oldest);
  }
  // A message no longer kept can never be retried, so what it reached is forgotten with it.
  for (const id of evicted) {
    held.delete(id);
    forgetDelivery(id);
  }
  try {
    const stored = [...map].filter(([key]) => !key.startsWith(LOCAL_PREFIX));
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Full or blocked storage: the list still lives in memory.
  }
  for (const listener of listeners) listener();
}

function locate(id: string): { key: string; list: readonly UnsentMessage[]; index: number } | undefined {
  for (const [key, list] of load()) {
    const index = list.findIndex((entry) => entry.id === id);
    if (index >= 0) return { key, list, index };
  }
  return undefined;
}

export function readUnsent(key: string): readonly UnsentMessage[] {
  return load().get(key) ?? NONE;
}

/** Adds a message to a box, or moves it there with its new content when another box has it. */
export function putUnsent(key: string, message: UnsentMessage): void {
  const map = load();
  const found = locate(message.id);
  if (found)
    map.set(
      found.key,
      found.list.filter((entry) => entry.id !== message.id),
    );
  const list = (map.get(key) ?? NONE).filter((entry) => entry.id !== message.id);
  map.delete(key);
  map.set(key, [...list, message]);
  if (message.status === "sending") inFlight.add(message.id);
  else inFlight.delete(message.id);
  save(map);
}

/** Changes a message wherever it is now, as when its chat got its session id while it was on its way. */
export function updateUnsent(
  id: string,
  change: { status?: UnsentMessage["status"]; error?: string | undefined },
): void {
  const found = locate(id);
  if (!found) return;
  const current = found.list[found.index] as UnsentMessage;
  const { error: _, ...rest } = current;
  const error = "error" in change ? change.error : current.error;
  const next: UnsentMessage = { ...rest, status: change.status ?? current.status, ...(error ? { error } : {}) };
  if (next.status === "sending") inFlight.add(id);
  else inFlight.delete(id);
  const map = load();
  map.set(
    found.key,
    found.list.map((entry, index) => (index === found.index ? next : entry)),
  );
  save(map);
}

/** Drops a message, as when it went out. What it reached is forgotten only by `discardUnsent`. */
export function removeUnsent(id: string): void {
  const found = locate(id);
  inFlight.delete(id);
  held.delete(id);
  if (!found) return;
  load().set(
    found.key,
    found.list.filter((entry) => entry.id !== id),
  );
  save(load());
}

/** Drops a message the person gave up on, and what it reached, so nothing retries it. */
export function discardUnsent(id: string): void {
  removeUnsent(id);
  forgetDelivery(id);
}

/** Moves every message from one box to another, as a draft moves when its chat gets its session id. */
export function moveUnsent(from: string, to: string): void {
  if (from === to) return;
  const map = load();
  const moving = map.get(from);
  if (!moving || moving.length === 0) return;
  map.delete(from);
  const there = map.get(to) ?? NONE;
  map.delete(to);
  map.set(to, [...there, ...moving]);
  save(map);
}

/** Whether a "sending" message is still on its way in this run of the app, rather than cut off. */
export function isInFlight(id: string): boolean {
  return inFlight.has(id);
}

/** Keeps what a message carried that storage cannot, until it goes out or is dropped. */
export function holdUnsent(id: string, value: unknown): void {
  held.set(id, value);
}

export function heldUnsent<T>(id: string): T | undefined {
  return held.get(id) as T | undefined;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** One box's messages, kept current wherever they change, as when a send finishes after its box closed. */
export function useUnsent(key: string): readonly UnsentMessage[] {
  return useExternalStore(
    subscribe,
    useCallback(() => readUnsent(key), [key]),
    () => NONE,
  );
}

/** A box that is never written to storage, for a message box with no draft key. */
export function localUnsentKey(id: string): string {
  return `${LOCAL_PREFIX}${id}`;
}

/** Forgets every unsent message in memory, so tests start clean or read storage again as after a restart. */
export function resetUnsentForTests(): void {
  boxes = undefined;
  inFlight.clear();
  held.clear();
}
