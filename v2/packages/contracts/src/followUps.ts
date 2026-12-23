const FOLLOW_UP_HEADING =
  /^\s*(?:#{1,4}\s*)?(?:\*\*)?\s*(?:suggested\s+)?(?:next steps?|follow[- ]?ups?|what(?:'|’)?s next|you (?:could|might) also|possible improvements|further improvements)\b[^\n]*$/imu;
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/u;

/** The tasks a reply suggests for later: the list under a "Next steps" or "Follow-ups" heading. */
export function followUpsIn(text: string): string[] {
  const heading = FOLLOW_UP_HEADING.exec(text);
  if (!heading) return [];
  const after = text.slice(heading.index + heading[0].length).split(/\r?\n/u);
  const items: string[] = [];
  for (const line of after) {
    const bullet = BULLET.exec(line);
    if (bullet?.[1]) {
      const clean = bullet[1]
        .replace(/\*\*|__|`/gu, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
        .trim();
      if (clean.length >= 6) items.push(clean.length > 200 ? `${clean.slice(0, 199)}…` : clean);
      if (items.length === 4) break;
      continue;
    }
    if (line.trim() === "" && items.length === 0) continue;
    if (line.trim() === "" || /^\s*#/u.test(line)) break;
    if (items.length > 0 && /^\s{2,}\S/u.test(line)) continue;
    if (items.length > 0) break;
  }
  return items;
}
