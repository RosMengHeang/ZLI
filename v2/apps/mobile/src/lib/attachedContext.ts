/**
 * Splits `<zli-context kind="…" label="…">` sections that the desktop composer appends for
 * "#" blocks (diffs, chats, PRs, quotes) and "@" / "$" chips so the phone draws them as compact tags
 * instead of raw XML inside the user bubble.
 */

const OPEN = /^<zli-context kind="([a-zA-Z]+)"(?: label="([^"\n]*)")?(?: source="([^"\n]*)")?>$/u;
const CLOSE = "</zli-context>";

export const MENTIONS_KIND = "mentions";
export const QUOTE_KIND = "quote";

export type AttachedContext = {
  kind: string;
  label: string;
  source?: string | undefined;
  content: string;
};

export type SplitContext = {
  body: string;
  attachments: AttachedContext[];
  files: string[];
  skills: string[];
};

const lineOf = (line: string) => line.replace(/\r$/u, "");

function sectionsFrom(lines: readonly string[], start: number): AttachedContext[] | undefined {
  const sections: AttachedContext[] = [];
  let at = start;
  while (at < lines.length) {
    const open = OPEN.exec(lineOf(lines[at] ?? ""));
    if (!open) return undefined;
    let depth = 1;
    let end = at + 1;
    for (; end < lines.length; end += 1) {
      const line = lineOf(lines[end] ?? "");
      if (OPEN.test(line)) depth += 1;
      else if (line === CLOSE) depth -= 1;
      if (depth === 0) break;
    }
    if (depth !== 0) return undefined;
    const source = open[3] || undefined;
    sections.push({
      kind: open[1] ?? "",
      label: open[2] ?? "",
      ...(source ? { source } : {}),
      content: lines.slice(at + 1, end).join("\n"),
    });
    at = end + 1;
    if (at < lines.length && lineOf(lines[at] ?? "") !== "") return undefined;
    while (at < lines.length && lineOf(lines[at] ?? "").trim() === "") at += 1;
  }
  return sections;
}

const FILE_TOKEN = /@"([^"\n]+)"|@(\S+)/gu;
const SKILL_SENTENCE = /Use the (\S+) skill\./gu;
const SKILL_TOKEN = /(?:^|\s)\$([a-zA-Z][a-zA-Z0-9:_-]*)/gu;

export function splitAttachedContext(text: string): SplitContext {
  const whole: SplitContext = { body: text, attachments: [], files: [], skills: [] };
  if (!text.includes(CLOSE)) return whole;
  const lines = text.split("\n");
  for (let start = 0; start < lines.length; start += 1) {
    if (start > 0 && lineOf(lines[start - 1] ?? "").trim() !== "") continue;
    if (!OPEN.test(lineOf(lines[start] ?? ""))) continue;
    const sections = sectionsFrom(lines, start);
    if (!sections) continue;
    const files: string[] = [];
    const skills: string[] = [];
    const attachments: AttachedContext[] = [];
    for (const section of sections) {
      if (section.kind !== MENTIONS_KIND) {
        attachments.push(section);
        continue;
      }
      for (const match of section.content.matchAll(FILE_TOKEN)) {
        const path = match[1] ?? match[2];
        if (path && !files.includes(path)) files.push(path);
      }
      for (const match of [...section.content.matchAll(SKILL_SENTENCE), ...section.content.matchAll(SKILL_TOKEN)]) {
        const name = match[1];
        if (name && !skills.includes(name)) skills.push(name);
      }
    }
    return { body: lines.slice(0, start).join("\n").trimEnd(), attachments, files, skills };
  }
  return whole;
}

/** The block's text without the heading line it opens with, for showing under its tag. */
export function attachedText(section: AttachedContext): string {
  return section.content.replace(/^### Context: [^\n]*\n+/u, "");
}
