import type { FileListEntry, FileListResult, RuntimeProjection } from "@zli-v2/contracts";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useRuntime, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { listFiles } from "./fileClient.js";
import {
  type FileLocation,
  type FileReference,
  findFileReferences,
  indexBasenames,
  parseFileReference,
} from "./filePaths.js";
import { emptyFilesSession, type FilesSession } from "./filesSession.js";

export type FileIndex = {
  worktreeId: string;
  root: string;
  entries: readonly FileListEntry[];
  paths: ReadonlySet<string>;
  basenames: ReadonlyMap<string, readonly string[]>;
  truncated: boolean;
  /** The host's name for this list. Absent from older hosts. */
  version: string | undefined;
  loadedAt: number;
};

export type OpenFileRequest = FileLocation & { worktreeId: string };

type FileIndexContextValue = {
  indexes: ReadonlyMap<string, FileIndex>;
  /**
   * Reloads the list unless the cached one is younger than `maxAgeMs`. With `maxAgeMs` 0 the result
   * always reflects disk as of the call, even when an earlier load is still running.
   */
  refresh(worktreeId: string, maxAgeMs?: number): Promise<FileIndex | undefined>;
  /** Keeps a worktree's list while something on screen reads it. Returns the release. */
  retain(worktreeId: string): () => void;
  openFile(request: OpenFileRequest): void;
  /** Open tabs and unsaved text for a worktree; the same object every call. */
  session(worktreeId: string): FilesSession;
  /** Changes when worktree folders become known, so lists requested too early load again. */
  rootsKey: string;
};

/** Lists kept once nothing on screen reads them. A large repository's list takes megabytes, and each chat has one. */
const MAX_IDLE_INDEXES = 3;

/** `indexes` without the least recently loaded lists past the limit; lists in `inUse` always stay. */
function withoutIdle(
  indexes: ReadonlyMap<string, FileIndex>,
  inUse: ReadonlyMap<string, number>,
): ReadonlyMap<string, FileIndex> {
  const idle = [...indexes.values()].filter((index) => !inUse.has(index.worktreeId));
  if (idle.length <= MAX_IDLE_INDEXES) return indexes;
  const kept = new Map(indexes);
  idle.sort((left, right) => left.loadedAt - right.loadedAt);
  for (const index of idle.slice(0, idle.length - MAX_IDLE_INDEXES)) kept.delete(index.worktreeId);
  return kept;
}

const FileIndexContext = createContext<FileIndexContextValue | undefined>(undefined);

const selectWorktrees = (projection: RuntimeProjection | undefined) => projection?.worktrees;

/** Shares one file list per worktree between the Files panel, quick open, and path links. */
export function FileIndexProvider({
  children,
  onOpenFile,
}: PropsWithChildren<{ onOpenFile(request: OpenFileRequest): void }>) {
  const { dispatch } = useRuntime();
  const worktrees = useRuntimeSelector(selectWorktrees);
  const [indexes, setIndexes] = useState<ReadonlyMap<string, FileIndex>>(new Map());
  const indexesRef = useRef(indexes);
  indexesRef.current = indexes;
  const inFlight = useRef(new Map<string, Promise<FileIndex | undefined>>());
  const queued = useRef(new Map<string, Promise<FileIndex | undefined>>());
  const rootsRef = useRef(new Map<string, string>());
  rootsRef.current = new Map((worktrees ?? []).map((worktree) => [worktree.worktreeId, worktree.path]));
  const inUse = useRef(new Map<string, number>());
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;

  const refresh = useCallback(
    (worktreeId: string, maxAgeMs = 0): Promise<FileIndex | undefined> => {
      const cached = indexesRef.current.get(worktreeId);
      if (cached && Date.now() - cached.loadedAt < maxAgeMs) return Promise.resolve(cached);
      const pending = inFlight.current.get(worktreeId);
      if (pending && maxAgeMs > 0) return pending;
      if (pending) {
        // The running load may have listed the folder before a save, so a forced refresh waits for
        // it and loads again. Callers that arrive meanwhile share that one follow-up load.
        const existing = queued.current.get(worktreeId);
        if (existing) return existing;
        const followUp = pending
          .catch(() => undefined)
          .then(() => {
            queued.current.delete(worktreeId);
            return refresh(worktreeId, 0);
          });
        queued.current.set(worktreeId, followUp);
        return followUp;
      }
      const root = rootsRef.current.get(worktreeId);
      if (root === undefined) return Promise.resolve(undefined);
      const held = cached?.root === root ? cached : undefined;
      const request = listFiles(dispatch, worktreeId, held?.version)
        .then((result) => {
          const index = result.unchanged && held ? held : indexOf(worktreeId, root, result);
          index.loadedAt = Date.now();
          setIndexes((current) => {
            // The worktree went away while its list loaded: do not bring its entries back.
            if (!rootsRef.current.has(worktreeId)) return current;
            const previous = current.get(worktreeId);
            if (previous === index) return current;
            // Keep the same object when nothing changed so consumers skip re-rendering.
            if (previous && sameEntries(previous.entries, index.entries) && previous.root === root) {
              previous.loadedAt = index.loadedAt;
              previous.version = index.version;
              return current;
            }
            const next = new Map(current);
            next.set(worktreeId, index);
            return withoutIdle(next, new Map(inUse.current).set(worktreeId, 1));
          });
          return index;
        })
        .finally(() => inFlight.current.delete(worktreeId));
      inFlight.current.set(worktreeId, request);
      return request;
    },
    [dispatch],
  );

  // Drops the lists of worktrees the projection no longer has. A list is cheap to load again, so a worktree
  // that comes back (another machine shown and then this one again) loads its list on next use. Sessions stay:
  // they can hold unsaved text.
  useEffect(() => {
    if (!worktrees) return;
    const live = new Set<string>(worktrees.map((worktree) => worktree.worktreeId));
    setIndexes((current) => {
      let next: Map<string, FileIndex> | undefined;
      for (const id of current.keys()) {
        if (live.has(id)) continue;
        next ??= new Map(current);
        next.delete(id);
      }
      return next ?? current;
    });
  }, [worktrees]);

  const retain = useCallback((worktreeId: string) => {
    const users = inUse.current;
    users.set(worktreeId, (users.get(worktreeId) ?? 0) + 1);
    return () => {
      const left = (users.get(worktreeId) ?? 1) - 1;
      if (left > 0) users.set(worktreeId, left);
      else users.delete(worktreeId);
    };
  }, []);

  const openFile = useCallback((request: OpenFileRequest) => onOpenFileRef.current(request), []);
  const sessions = useRef(new Map<string, FilesSession>());
  const session = useCallback((worktreeId: string) => {
    let existing = sessions.current.get(worktreeId);
    if (!existing) {
      existing = emptyFilesSession();
      sessions.current.set(worktreeId, existing);
    }
    return existing;
  }, []);
  const rootsKey = [...rootsRef.current.entries()].map(([id, path]) => `${id}=${path}`).join("\n");
  const value = useMemo(
    () => ({ indexes, refresh, retain, openFile, session, rootsKey }),
    [indexes, refresh, retain, openFile, session, rootsKey],
  );
  return <FileIndexContext.Provider value={value}>{children}</FileIndexContext.Provider>;
}

function indexOf(worktreeId: string, root: string, { files, truncated, version }: FileListResult): FileIndex {
  const paths = new Set(files.map((entry) => entry.path));
  return {
    worktreeId,
    root,
    entries: files,
    paths,
    basenames: indexBasenames(paths),
    truncated,
    version,
    loadedAt: Date.now(),
  };
}

function sameEntries(left: readonly FileListEntry[], right: readonly FileListEntry[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a?.path !== b?.path || a?.status !== b?.status) return false;
    if (a?.additions !== b?.additions || a?.deletions !== b?.deletions) return false;
  }
  return true;
}

export function useFileIndexContext(): FileIndexContextValue | undefined {
  return useContext(FileIndexContext);
}

/** The cached file list for a worktree, loaded on first use and reloaded when older than `maxAgeMs` or `refreshKey` changes. */
export function useFileIndex(
  worktreeId: string | undefined,
  options: { maxAgeMs?: number; refreshKey?: unknown } = {},
): FileIndex | undefined {
  const context = useContext(FileIndexContext);
  const maxAgeMs = options.maxAgeMs ?? 15_000;
  const refreshKey = options.refreshKey;
  const retain = context?.retain;
  useEffect(() => (worktreeId ? retain?.(worktreeId) : undefined), [retain, worktreeId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey only signals that a reload may be due.
  useEffect(() => {
    if (!context || !worktreeId) return;
    void context.refresh(worktreeId, maxAgeMs).catch(() => undefined);
  }, [context?.refresh, context?.rootsKey, worktreeId, maxAgeMs, refreshKey]);
  return worktreeId ? context?.indexes.get(worktreeId) : undefined;
}

export type FileLinks = {
  /** Every file reference in a line of text. */
  find(text: string): FileReference[];
  /** The file a whole token such as `src/app.ts:12` points to. */
  resolve(text: string): FileLocation | undefined;
  open(location: FileLocation): void;
  /** Reloads the file list in the background when it may be out of date. */
  touch(): void;
};

/** Path detection and opening for chat replies and terminal output in one worktree. */
export function useFileLinks(worktreeId: string | undefined, refreshKey?: unknown): FileLinks | undefined {
  const context = useContext(FileIndexContext);
  const index = useFileIndex(worktreeId, { refreshKey });
  // The context changes with every worktree's list; a chat's links change only with its own.
  const openFile = context?.openFile;
  const refresh = context?.refresh;
  return useMemo(() => {
    if (!openFile || !refresh || !worktreeId || !index) return undefined;
    return {
      find: (text) => findFileReferences(text, index.root, index.paths, index.basenames),
      resolve: (text) => parseFileReference(text, index.root, index.paths, index.basenames),
      open: (location) => openFile({ worktreeId, ...location }),
      touch: () => void refresh(worktreeId, 15_000).catch(() => undefined),
    };
  }, [openFile, refresh, worktreeId, index]);
}
