import { isLoopbackUrl, normalizeLoopbackUrl } from "./previewTunnel.js";

export type Size = { readonly width: number; readonly height: number };
export type Point = { readonly x: number; readonly y: number };
export type Placed = { readonly scale: number; readonly left: number; readonly top: number };

/**
 * Where a streamed page is drawn. `full` is the room without the keyboard: opening it must not shrink the page, so the
 * page keeps its size there and moves until `focus`, the point last tapped, is in view.
 */
export function placePage(page: Size, room: Size, full: Size = room, focus?: Point): Placed {
  const scale = Math.min(room.width / page.width, Math.max(room.height, full.height) / page.height);
  const left = (room.width - page.width * scale) / 2;
  const height = page.height * scale;
  if (height <= room.height) return { scale, left, top: 0 };
  const wanted = room.height / 2 - (focus?.y ?? 0) * scale;
  return { scale, left, top: Math.min(0, Math.max(room.height - height, wanted)) };
}

/** The point of the page under a finger, or undefined beside the page. */
export function pagePoint(at: Point, page: Size, placed: Placed): Point | undefined {
  const x = Math.round((at.x - placed.left) / placed.scale);
  const y = Math.round((at.y - placed.top) / placed.scale);
  if (x < 0 || y < 0 || x > page.width || y > page.height) return undefined;
  return { x, y };
}

/** How a page keeps scrolling after a flick: the speed left after `ms`, and nothing once it is too slow to see. */
export function coast(speed: number, ms: number): number {
  const left = speed * 0.998 ** ms;
  return Math.abs(left) < 0.03 ? 0 : left;
}

/** What one Backspace erases. An emoji can be several characters joined into one picture. */
const EMOJI = "[\\u{1F000}-\\u{1FAFF}\\u{2190}-\\u{2BFF}\\u{3030}\\u{303D}\\u{3297}\\u{3299}\\u{A9}\\u{AE}]";
const LOOK = "[\\u{FE0F}\\u{1F3FB}-\\u{1F3FF}\\u{E0020}-\\u{E007F}]*";
const ERASED = new RegExp(
  `[\\u{1F1E6}-\\u{1F1FF}]{2}|[0-9#*]\\u{FE0F}?\\u{20E3}|${EMOJI}${LOOK}(?:\\u{200D}${EMOJI}${LOOK})*|[^]`,
  "gu",
);

/**
 * The keys that turn what the page's field was sent into what the phone's keyboard now holds. Autocorrect replaces a
 * whole word, so everything after the first difference is erased and typed again.
 */
export function typedChange(before: string, after: string): { erase: number; text: string } {
  const was: string[] = before.match(ERASED) ?? [];
  const now: string[] = after.match(ERASED) ?? [];
  let same = 0;
  while (same < was.length && same < now.length && was[same] === now[same]) same += 1;
  return { erase: was.length - same, text: now.slice(same).join("") };
}

/** The longest text the desktop takes in one message. A longer one would close the connection. */
const TEXT_LIMIT = 4_096;

/** Pasted text in parts the desktop takes, none of which ends in half a character. */
export function textParts(text: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = start + TEXT_LIMIT;
    if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

/** Whether two addresses open the same page. `/docs` and `/docs/` can be different ones. */
export function sameAddress(left: string, right: string): boolean {
  return normalizeLoopbackUrl(left) === normalizeLoopbackUrl(right);
}

/** What the person typed as an address, or undefined when it is not one. A local server rarely has https. */
export function addressUrl(typed: string): string | undefined {
  const text = typed.trim();
  if (!text || /\s/u.test(text)) return undefined;
  const local = /^\d{2,5}$/u.test(text) ? `localhost:${text}` : text;
  const plain = `http://${local}`;
  const url = /^https?:\/\//iu.test(local)
    ? local
    : isLoopbackUrl(plain) || /^\d+(\.\d+){3}(:|\/|$)/u.test(local)
      ? plain
      : `https://${local}`;
  try {
    const { hostname } = new URL(url);
    return hostname.includes(".") || hostname.includes(":") || hostname === "localhost" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** What the bar shows of an address: the host, with the port of a local server. */
export function addressHost(url: string): string {
  return /^https?:\/\/(?:www\.)?([^/?#]+)/iu.exec(url)?.[1] ?? "";
}

/** Why a page did not load, in words. Chromium's own code only stays when there is nothing plainer to say. */
export function loadFailure(url: string, error: string): string {
  const host = addressHost(url) || "the page";
  if (error.includes("ERR_CONNECTION_REFUSED")) {
    return isLoopbackUrl(url)
      ? `Nothing is running at ${host} on your desktop. Start its server, then try again.`
      : `${host} refused the connection.`;
  }
  if (error.includes("ERR_NAME_NOT_RESOLVED")) return `No site was found at ${host}. Check the address.`;
  if (error.includes("ERR_INTERNET_DISCONNECTED")) return "Your desktop is offline.";
  if (error.includes("TIMED_OUT")) return `${host} took too long to answer.`;
  return error;
}
