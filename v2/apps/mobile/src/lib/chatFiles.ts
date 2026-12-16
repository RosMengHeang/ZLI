import { ThreadAttachmentData } from "@zli-v2/contracts";
import { fromBase64Url, utf8Decode } from "@zli-v2/remote-protocol";

import { sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";

/** Pictures kept in memory, newest last. A long chat with many screenshots would otherwise hold them all. */
const MAX_KEPT = 24;

type Loaded = { ok: true; file: ThreadAttachmentData } | { ok: false; error: string };

const loads = new Map<string, Promise<Loaded>>();

/** A file a chat message carries, read from the desktop once and kept for the next time it shows. */
export function loadChatFile(link: Pick<RemoteLink, "command">, threadId: string, path: string): Promise<Loaded> {
  const key = `${threadId}:${path}`;
  const known = loads.get(key);
  if (known) {
    loads.delete(key);
    loads.set(key, known);
    return known;
  }
  const load = read(link, threadId, path).then((result) => {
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

async function read(link: Pick<RemoteLink, "command">, threadId: string, path: string): Promise<Loaded> {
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

/** Base64 as UTF-8 text, for pasted text and SVG files. */
export function textFromBase64(data: string): string {
  return utf8Decode(fromBase64Url(data.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")));
}
