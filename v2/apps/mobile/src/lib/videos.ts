import { MAX_PHONE_VIDEO_BYTES, VIDEO_CHUNK_BYTES, VideoChunkResult } from "@zli-v2/contracts";
import { fromBase64Url } from "@zli-v2/remote-protocol";

import { normalizeImagePath } from "./chatFiles.js";
import { sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";

/** Where a video is kept on the phone while it plays. `platform.ts` has the one on disk. */
export type VideoStore = {
  /** Drops what an earlier run of the app left behind. */
  clear(): void;
  create(name: string): { uri: string; write(bytes: Uint8Array): Promise<void>; close(): void; remove(): void };
};

export type VideoState =
  /** Not asked about yet. */
  | { kind: "new" }
  | { kind: "idle"; size: number }
  | { kind: "loading"; size: number; loaded: number }
  | { kind: "ready"; size: number; uri: string }
  | { kind: "failed"; error: string };

type Entry = {
  state: VideoState;
  version?: string;
  /** Counts loads, so one that was stopped or replaced ends quietly. */
  run: number;
  remove?: () => void;
};

/** Files kept at once. Each may be large, and one can be fetched again. */
const MAX_KEPT = 5;
/** Videos up to this size load on their own, so they show their first frame as on the desktop. */
export const AUTO_LOAD_BYTES = 3 * 1024 * 1024;

/** The videos chats show, read from the desktop in parts and kept for as long as the app runs. */
export class Videos {
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Set<() => void>();
  readonly #store: VideoStore;
  #cleared = false;
  #files = 0;

  constructor(store: VideoStore) {
    this.#store = store;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  state(worktreeId: string, path: string): VideoState {
    return this.#entries.get(keyOf(worktreeId, path))?.state ?? NEW;
  }

  /** Asks how large the video is, without its bytes. A file recorded again since is no longer `ready`. */
  async check(link: Pick<RemoteLink, "command">, worktreeId: string, path: string): Promise<void> {
    const entry = this.#entry(worktreeId, path);
    if (entry.state.kind === "loading") return;
    const { run } = entry;
    const part = await readPart(link, worktreeId, path, Number.MAX_SAFE_INTEGER);
    if (entry.run !== run) return;
    // A copy already here still plays while the desktop cannot be asked.
    if (!part.ok && entry.state.kind === "ready") return;
    if (!part.ok) return this.#set(entry, { kind: "failed", error: part.error });
    if (entry.state.kind === "ready" && entry.version === part.chunk.version) return;
    this.#drop(entry);
    this.#set(entry, { kind: "idle", size: part.chunk.size });
  }

  async load(link: Pick<RemoteLink, "command">, worktreeId: string, path: string): Promise<void> {
    const entry = this.#entry(worktreeId, path);
    if (entry.state.kind === "loading" || entry.state.kind === "ready") return;
    entry.run += 1;
    const { run } = entry;
    const stopped = () => entry.run !== run;
    this.#set(entry, { kind: "loading", size: entry.state.kind === "idle" ? entry.state.size : 0, loaded: 0 });
    let file: ReturnType<VideoStore["create"]> | undefined;
    let finished = false;
    try {
      let version: string | undefined;
      let loaded = 0;
      for (;;) {
        const part = await readPart(link, worktreeId, path, loaded);
        if (stopped()) return;
        if (!part.ok) return this.#set(entry, { kind: "failed", error: part.error });
        const { chunk } = part;
        if (chunk.size > MAX_PHONE_VIDEO_BYTES) {
          return this.#set(entry, {
            kind: "failed",
            error: `This video is ${sizeLabel(chunk.size)}, too large to send to the phone.`,
          });
        }
        if (version !== undefined && version !== chunk.version) {
          return this.#set(entry, { kind: "failed", error: "The video changed while it was loading." });
        }
        version = chunk.version;
        if (!file) {
          if (!this.#cleared) this.#store.clear();
          this.#cleared = true;
          this.#files += 1;
          file = this.#store.create(`${this.#files}.${extensionOf(path)}`);
        }
        const bytes = bytesOf(chunk.dataBase64);
        if (bytes.length > 0) await file.write(bytes);
        if (stopped()) return;
        loaded += bytes.length;
        if (loaded >= chunk.size || bytes.length === 0) {
          finished = true;
          entry.version = version;
          entry.remove = file.remove;
          file.close();
          this.#set(entry, { kind: "ready", size: chunk.size, uri: file.uri });
          this.#trim(entry);
          return;
        }
        this.#set(entry, { kind: "loading", size: chunk.size, loaded });
      }
    } catch {
      if (!stopped()) this.#set(entry, { kind: "failed", error: "The phone could not save the video." });
    } finally {
      if (file && !finished) {
        file.close();
        file.remove();
      }
    }
  }

  stop(worktreeId: string, path: string): void {
    const entry = this.#entries.get(keyOf(worktreeId, path));
    if (entry?.state.kind !== "loading") return;
    entry.run += 1;
    this.#set(entry, { kind: "idle", size: entry.state.size });
  }

  #entry(worktreeId: string, path: string): Entry {
    const key = keyOf(worktreeId, path);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { state: NEW, run: 0 };
      this.#entries.set(key, entry);
    }
    return entry;
  }

  #set(entry: Entry, state: VideoState): void {
    entry.state = state;
    for (const listener of this.#listeners) listener();
  }

  #drop(entry: Entry): void {
    entry.remove?.();
    delete entry.remove;
    delete entry.version;
  }

  #trim(newest: Entry): void {
    const ready = [...this.#entries.values()].filter((entry) => entry.state.kind === "ready" && entry !== newest);
    for (const entry of ready.slice(0, Math.max(0, ready.length + 1 - MAX_KEPT))) {
      this.#drop(entry);
      this.#set(entry, { kind: "idle", size: entry.state.kind === "ready" ? entry.state.size : 0 });
    }
  }
}

const NEW: VideoState = { kind: "new" };

function keyOf(worktreeId: string, path: string): string {
  return `${worktreeId}:${normalizeImagePath(path)}`;
}

function extensionOf(path: string): string {
  return /\.([a-z0-9]+)$/iu.exec(normalizeImagePath(path))?.[1]?.toLowerCase() ?? "mp4";
}

function bytesOf(data: string): Uint8Array {
  return fromBase64Url(data.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, ""));
}

async function readPart(
  link: Pick<RemoteLink, "command">,
  worktreeId: string,
  path: string,
  offset: number,
): Promise<{ ok: true; chunk: VideoChunkResult } | { ok: false; error: string }> {
  const outcome = await sendCommand(
    link,
    { type: "files.readVideo", worktreeId, path: normalizeImagePath(path), offset },
    "The video could not be read from the desktop.",
  );
  if (!outcome.ok) return outcome;
  const parsed = VideoChunkResult.safeParse(outcome.result);
  if (!parsed.success || parsed.data.dataBase64.length > VIDEO_CHUNK_BYTES * 2) {
    return { ok: false, error: "The desktop answered without the video. Update ZLI on the desktop." };
  }
  return { ok: true, chunk: parsed.data };
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const megabytes = bytes / (1024 * 1024);
  return `${megabytes < 10 ? megabytes.toFixed(1) : Math.round(megabytes)} MB`;
}
