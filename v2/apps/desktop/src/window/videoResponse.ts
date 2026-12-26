import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";

import { VIDEO_URL, videoMimeType } from "@zli-v2/contracts";
import { type DroidHomes, droidCaptureDirs } from "@zli-v2/shared";

/**
 * Streams a video at VIDEO_URL, or returns undefined for any other address. Only video files in the worktree,
 * the system temp folder, or Droid's capture folders are read, so a reply cannot pull arbitrary files off the
 * disk. The player seeks by asking for byte ranges.
 */
export async function videoResponse(
  request: Request,
  worktreePath: (worktreeId: string) => string | undefined,
  droidHomes: DroidHomes,
  tempRoot: string = tmpdir(),
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (`${url.protocol}//${url.host}${url.pathname}` !== VIDEO_URL) return undefined;
  const root = worktreePath(url.searchParams.get("worktree") ?? "");
  const path = url.searchParams.get("path");
  if (!root || !path || path.includes("\0")) return notFound();
  let target: string;
  let size: number;
  try {
    target = await realpath(resolve(root, path));
    const allowed = [
      await realpath(root),
      await realpath(tempRoot).catch(() => tempRoot),
      ...(await droidCaptureDirs(droidHomes)),
    ];
    if (!allowed.some((base) => isInside(base, target))) return notFound();
    const info = await stat(target);
    if (!info.isFile()) return notFound();
    size = info.size;
  } catch {
    return notFound();
  }
  // Checked on the real file, so a link named .mp4 cannot point at something else.
  const type = videoMimeType(target);
  if (!type) return notFound();

  const headers = new Headers({
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "content-type": type,
    "x-content-type-options": "nosniff",
  });
  const asked = request.headers.get("range");
  const range = asked ? parseRange(asked, size) : { start: 0, end: size - 1 };
  if (!range) {
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set("content-length", String(range.end - range.start + 1));
  if (asked) headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
  const body = size === 0 ? null : (Readable.toWeb(createReadStream(target, range)) as ReadableStream<Uint8Array>);
  return new Response(body, { status: asked ? 206 : 200, headers });
}

/** One byte range, both ends included, or undefined when the file cannot satisfy it. */
export function parseRange(header: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : undefined;
}

function isInside(base: string, target: string): boolean {
  const path = relative(base, target);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function notFound(): Response {
  return new Response("Not found", { status: 404 });
}
