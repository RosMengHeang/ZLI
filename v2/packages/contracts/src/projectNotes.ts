import * as z from "zod";

import { KEY_PATTERNS } from "./secretShapes.js";
import { hideSecretCodes } from "./secrets.js";

/**
 * What the person keeps about one project for every agent that works in it, whichever agent that is. ZLI
 * stores it with the project, shows it in the project's settings, and hands it to an agent at the start of
 * each fresh session in that project only. Agents read it; only the person writes it.
 */
export const PROJECT_NOTE_SECTIONS = [
  "architecture",
  "conventions",
  "commands",
  "files",
  "decisions",
  "progress",
  "problems",
  "tests",
  "tasks",
] as const;
export type ProjectNoteSection = (typeof PROJECT_NOTE_SECTIONS)[number];

/** Characters per section. Every section of a full set together still fits well inside one message's context. */
export const PROJECT_NOTE_MAX = 4_000;

const NoteText = z.string().max(PROJECT_NOTE_MAX);

export const ProjectNotes = z.object({
  architecture: NoteText.optional(),
  conventions: NoteText.optional(),
  commands: NoteText.optional(),
  files: NoteText.optional(),
  decisions: NoteText.optional(),
  progress: NoteText.optional(),
  problems: NoteText.optional(),
  tests: NoteText.optional(),
  tasks: NoteText.optional(),
  updatedAt: z.string().datetime({ offset: true }).optional(),
});
export type ProjectNotes = z.infer<typeof ProjectNotes>;

/** The notes with blank sections left out, so an emptied section does not linger as "". */
export function cleanProjectNotes(notes: ProjectNotes): ProjectNotes {
  const kept: ProjectNotes = {};
  for (const section of PROJECT_NOTE_SECTIONS) {
    const text = notes[section]?.trim();
    if (text) kept[section] = text;
  }
  if (notes.updatedAt) kept.updatedAt = notes.updatedAt;
  return kept;
}

export function hasProjectNotes(notes: ProjectNotes | undefined): boolean {
  return !!notes && PROJECT_NOTE_SECTIONS.some((section) => !!notes[section]?.trim());
}

/** A project with its notes replaced, stamped with when the change happened. Empty notes remove the field. */
export function withProjectNotes<T extends { notes?: ProjectNotes | undefined }>(
  project: T,
  notes: ProjectNotes,
  changedAt: string,
): T {
  const { notes: _previous, ...rest } = project;
  const kept = cleanProjectNotes({ ...notes, updatedAt: changedAt });
  return (hasProjectNotes(kept) ? { ...rest, notes: kept } : rest) as T;
}

export const NOTE_SECTION_LABELS: Record<ProjectNoteSection, string> = {
  architecture: "Architecture",
  conventions: "Conventions",
  commands: "Development commands",
  files: "Important files",
  decisions: "Decisions",
  progress: "Progress",
  problems: "Known problems",
  tests: "Tests",
  tasks: "Remaining tasks",
};

const REDACTED = "[secret removed]";

// Values that are secrets by their shape alone, and "name = value" pairs whose name says secret.
const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/gu,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
  ...KEY_PATTERNS,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/giu,
];
const SECRET_ASSIGNMENT =
  /\b((?:[A-Z0-9_]*_)?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Z0-9_]*)(\s*[:=]\s*)(["']?)([^\s"']{4,})\3/giu;

/** The text with anything that looks like a credential replaced, and how many were replaced. */
export function redactSecrets(text: string): { text: string; removed: number } {
  let removed = 0;
  let out = text;
  for (const pattern of SECRET_SHAPES) {
    out = out.replace(pattern, (match) => {
      removed += 1;
      // A URL keeps its scheme so the line still reads as a URL.
      const scheme = /^[a-z][a-z0-9+.-]*:\/\//iu.exec(match)?.[0];
      return scheme ? `${scheme}${REDACTED}@` : REDACTED;
    });
  }
  out = out.replace(SECRET_ASSIGNMENT, (match, name: string, sign: string, quote: string, value: string) => {
    if (value === REDACTED || value.startsWith("[secret")) return match;
    removed += 1;
    return `${name}${sign}${quote}${REDACTED}${quote}`;
  });
  // The code of a saved secret belongs to the chat it was given to.
  return { text: hideSecretCodes(out), removed };
}

/** Sections whose text looks like it holds a credential, for the warning beside the editor. */
export function sectionsWithSecrets(notes: ProjectNotes): ProjectNoteSection[] {
  return PROJECT_NOTE_SECTIONS.filter((section) => {
    const text = notes[section];
    return !!text && redactSecrets(text).removed > 0;
  });
}

/**
 * The project notes as an agent reads them before a fresh session's first message. Anything that looks like
 * a credential is left out. Undefined when the project has no notes.
 */
export function projectNotesContext(notes: ProjectNotes | undefined): string | undefined {
  if (!notes) return undefined;
  let removed = 0;
  const sections: string[] = [];
  for (const section of PROJECT_NOTE_SECTIONS) {
    const text = notes[section]?.trim();
    if (!text) continue;
    const clean = redactSecrets(text);
    removed += clean.removed;
    sections.push(`## ${NOTE_SECTION_LABELS[section]}\n\n${clean.text}`);
  }
  if (sections.length === 0) return undefined;
  const edited = notes.updatedAt ? ` They were last edited on ${notes.updatedAt.slice(0, 10)}.` : "";
  return [
    "<project-notes>",
    `The person keeps these notes about this project for every agent that works in it. Follow them, but check the files before you rely on a detail: notes can fall behind the code.${edited}`,
    ...sections,
    ...(removed > 0
      ? [`ZLI left out ${removed} ${removed === 1 ? "value" : "values"} that looked like a credential.`]
      : []),
    "</project-notes>",
  ].join("\n\n");
}
