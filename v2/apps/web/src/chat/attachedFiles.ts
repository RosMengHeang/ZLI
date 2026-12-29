import { fileName } from "@zli-v2/client-runtime";

export { fileName, splitAttachedFiles, withAttachedFiles } from "@zli-v2/client-runtime";

/** The folder the file sits in, by name only. */
export function parentName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const split = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return split > 0 ? fileName(trimmed.slice(0, split)) : "";
}

/** The lowercased extension without its dot; empty for names like `Makefile` or `.env`. */
export function fileExtension(path: string): string {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export type FileKind = "pdf" | "doc" | "sheet" | "slides" | "archive" | "code" | "media" | "other";

const KINDS: Record<Exclude<FileKind, "other">, readonly string[]> = {
  pdf: ["pdf"],
  doc: ["doc", "docx", "odt", "rtf", "pages", "txt", "md", "markdown", "log"],
  sheet: ["xls", "xlsx", "xlsm", "csv", "tsv", "ods", "numbers"],
  slides: ["ppt", "pptx", "odp", "key"],
  archive: ["zip", "tar", "gz", "tgz", "bz2", "xz", "rar", "7z"],
  code: [
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "json",
    "py",
    "rb",
    "go",
    "rs",
    "java",
    "kt",
    "swift",
    "c",
    "h",
    "cc",
    "cpp",
    "hpp",
    "cs",
    "php",
    "sh",
    "ps1",
    "sql",
    "html",
    "css",
    "scss",
    "yaml",
    "yml",
    "toml",
    "xml",
  ],
  media: [
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "svg",
    "bmp",
    "tif",
    "tiff",
    "heic",
    "ico",
    "mp4",
    "mov",
    "webm",
    "mp3",
    "wav",
  ],
};

export function fileKind(path: string): FileKind {
  const extension = fileExtension(path);
  for (const [kind, extensions] of Object.entries(KINDS)) {
    if (extensions.includes(extension)) return kind as FileKind;
  }
  return "other";
}

/** A dropped or picked file that was left out, and why, in a few words. */
export type SkippedFile = { name: string; reason: string };

/** One line for the files a drop left out, grouped by reason: "Skipped a.exe and b.zip: larger than 10 MB." */
export function skippedFilesMessage(skipped: readonly SkippedFile[]): string | undefined {
  if (skipped.length === 0) return undefined;
  const byReason = new Map<string, string[]>();
  for (const { name, reason } of skipped) byReason.set(reason, [...(byReason.get(reason) ?? []), name]);
  return [...byReason].map(([reason, names]) => `Skipped ${listNames(names)}: ${reason}.`).join(" ");
}

function listNames(names: readonly string[]): string {
  const shown = names.slice(0, 3);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  if (shown.length === 1) return shown[0] ?? "";
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}
