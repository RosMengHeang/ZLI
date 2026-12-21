import { FileDataResult, previewMimeType, ThreadAttachmentData } from "@zli-v2/contracts";
import { fromBase64Url, utf8Decode } from "@zli-v2/remote-protocol";

import { sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";

/** Pictures kept in memory, newest last. A long chat with many screenshots would otherwise hold them all. */
const MAX_KEPT = 24;

export type LoadedChatFile = {
  mimeType: string;
  size: number;
  dataBase64: string;
  name?: string | undefined;
};

type Loaded = { ok: true; file: LoadedChatFile } | { ok: false; error: string };

const loads = new Map<string, Promise<Loaded>>();

/** A Windows drive path, UNC path, or POSIX path from root, as agents print for files outside the worktree. */
export function isAbsolutePath(path: string): boolean {
  return /^[a-z]:[\\/]/iu.test(path) || path.startsWith("/") || path.startsWith("\\\\");
}

export function isImagePath(path: string): boolean {
  return previewMimeType(path)?.startsWith("image/") ?? false;
}

function cached(key: string, fetcher: () => Promise<Loaded>): Promise<Loaded> {
  const known = loads.get(key);
  if (known) {
    loads.delete(key);
    loads.set(key, known);
    return known;
  }
  const load = fetcher().then((result) => {
    // A failed read is tried again the next time the picture shows or the person taps it.
    if (!result.ok) loads.delete(key);
    return result;
  });
  loads.set(key, load);
  for (const oldest of loads.keys()) {
    if (loads.size <= MAX_KEPT) break;
    loads.delete(oldest);
  }
  return load;
}

/** A file a chat message carries as an attachment, read from the desktop once and kept in LRU memory. */
export function loadChatFile(link: Pick<RemoteLink, "command">, threadId: string, path: string): Promise<Loaded> {
  return cached(`att:${threadId}:${path}`, () => readAttachment(link, threadId, path));
}

/**
 * An image referenced by path in a chat message (relative to the worktree or an absolute path in the
 * worktree or temp folder), read via `files.readData` or `files.readImage` just like the desktop app.
 */
export function normalizeImagePath(raw: string): string {
  const stripped = raw.trim().split(/[?#]/u)[0] ?? "";
  let decoded = stripped;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    decoded = stripped;
  }
  if (isAbsolutePath(decoded)) return decoded;
  return decoded
    .replaceAll("\\", "/")
    .replace(/\/+/gu, "/")
    .replace(/^(?:\.\/)+/u, "");
}

export function loadWorktreeImage(
  link: Pick<RemoteLink, "command">,
  worktreeId: string,
  path: string,
): Promise<Loaded> {
  const normalized = normalizeImagePath(path);
  return cached(`img:${worktreeId}:${normalized}`, () => readWorktreeImage(link, worktreeId, normalized));
}

async function readAttachment(link: Pick<RemoteLink, "command">, threadId: string, path: string): Promise<Loaded> {
  const outcome = await sendCommand(
    link,
    { type: "thread.attachment.read", threadId, path },
    "The file could not be read from the desktop.",
  );
  if (!outcome.ok) return outcome;
  const parsed = ThreadAttachmentData.safeParse(outcome.result);
  return parsed.success
    ? { ok: true, file: parsed.data }
    : { ok: false, error: "The desktop answered without the file. Update ZLI on the desktop." };
}

async function readWorktreeImage(link: Pick<RemoteLink, "command">, worktreeId: string, path: string): Promise<Loaded> {
  const command = isAbsolutePath(path)
    ? ({ type: "files.readImage", worktreeId, path } as const)
    : ({ type: "files.readData", worktreeId, path } as const);
  const outcome = await sendCommand(link, command, "The image could not be read from the desktop.");
  if (!outcome.ok) return outcome;
  const parsed = FileDataResult.safeParse(outcome.result);
  return parsed.success
    ? { ok: true, file: parsed.data }
    : { ok: false, error: "The desktop answered without the image. Update ZLI on the desktop." };
}

/** Base64 as UTF-8 text, for pasted text and SVG files. */
export function textFromBase64(data: string): string {
  return utf8Decode(fromBase64Url(data.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")));
}
