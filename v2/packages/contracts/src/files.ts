import * as z from "zod";

import { WorktreeId } from "./ids.js";

/** Worktree-relative path with forward slashes, for example `src/app.ts`. */
export const WorktreeFilePath = z
  .string()
  .min(1)
  .max(4_000)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.includes("\\") &&
      !value.startsWith("/") &&
      !/^[A-Za-z]:/u.test(value) &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Path must be relative to the worktree and use forward slashes.",
  );
export type WorktreeFilePath = z.infer<typeof WorktreeFilePath>;

/** Text files larger than this are listed but not opened in the editor. */
export const MAX_EDITABLE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_LISTED_FILES = 50_000;
/** Images and PDFs up to this size can be previewed. */
export const MAX_PREVIEW_FILE_BYTES = 10 * 1024 * 1024;

/** File types the Files panel previews from their bytes, by lowercase extension. */
export const PREVIEW_MIME_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  pdf: "application/pdf",
} as const;
export const PreviewMimeType = z.enum([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/svg+xml",
  "application/pdf",
]);
export type PreviewMimeType = z.infer<typeof PreviewMimeType>;

/** The preview type for a path, or undefined when ZLI does not preview that kind of file. */
export function previewMimeType(path: string): PreviewMimeType | undefined {
  const dot = path.lastIndexOf(".");
  if (dot < 0 || dot < path.lastIndexOf("/")) return undefined;
  const extension = path.slice(dot + 1).toLowerCase();
  return Object.hasOwn(PREVIEW_MIME_TYPES, extension)
    ? PREVIEW_MIME_TYPES[extension as keyof typeof PREVIEW_MIME_TYPES]
    : undefined;
}

/** Video types the app's player opens, by lowercase extension. */
const VIDEO_MIME_TYPES: ReadonlyMap<string, string> = new Map([
  ["mp4", "video/mp4"],
  ["m4v", "video/mp4"],
  ["mov", "video/quicktime"],
  ["webm", "video/webm"],
  ["mkv", "video/x-matroska"],
  ["ogv", "video/ogg"],
]);

/** The video type for a path with either kind of slash, or undefined when it is not a video ZLI plays. */
export function videoMimeType(path: string): string | undefined {
  const extension = /\.([a-z0-9]+)$/iu.exec(path)?.[1];
  return extension ? VIDEO_MIME_TYPES.get(extension.toLowerCase()) : undefined;
}

/** How much of a video one files.readVideo answer carries. Small, so a phone stays responsive as it decrypts them. */
export const VIDEO_CHUNK_BYTES = 384 * 1024;
/** Videos past this size stay on the desktop: a phone keeps the whole file to play it. */
export const MAX_PHONE_VIDEO_BYTES = 200 * 1024 * 1024;

/** Where the desktop app streams videos from, so the player can seek without the whole file in memory. */
export const VIDEO_URL = "zli-v2://media/video";

/** The player's address for a video in a worktree, by relative path, or by absolute path. */
export function videoUrl(worktreeId: string, path: string): string {
  return `${VIDEO_URL}?${new URLSearchParams({ worktree: worktreeId, path }).toString()}`;
}

export const MAX_SEARCH_RESULTS = 2_000;

/** Handled directly by the runtime server; none of these reach the event log. */
export const FileCommand = z.discriminatedUnion("type", [
  /** `known`: the version of the list the asker still holds, so an unchanged one is not sent again. */
  z.object({ type: z.literal("files.list"), worktreeId: WorktreeId, known: z.string().max(64).optional() }),
  z.object({ type: z.literal("files.read"), worktreeId: WorktreeId, path: WorktreeFilePath }),
  /** The bytes of an image or PDF, for previews. */
  z.object({ type: z.literal("files.readData"), worktreeId: WorktreeId, path: WorktreeFilePath }),
  /**
   * An image an agent saved by absolute path, such as a screenshot in the temp folder, for showing in its
   * reply. Only image files inside the worktree or the system temp folder are read.
   */
  z.object({
    type: z.literal("files.readImage"),
    worktreeId: WorktreeId,
    path: z
      .string()
      .min(1)
      .max(4_000)
      .refine((value) => !value.includes("\0"), "Path must not contain NUL."),
  }),
  /**
   * One part of a video an agent showed, by relative or absolute path, for a client that cannot open VIDEO_URL. Reads
   * only video files, from the same folders as files.readImage.
   */
  z.object({
    type: z.literal("files.readVideo"),
    worktreeId: WorktreeId,
    path: z
      .string()
      .min(1)
      .max(4_000)
      .refine((value) => !value.includes("\0"), "Path must not contain NUL."),
    offset: z.number().int().nonnegative(),
  }),
  /** The file's uncommitted changes against HEAD, as a unified diff. */
  z.object({ type: z.literal("files.diff"), worktreeId: WorktreeId, path: WorktreeFilePath }),
  z.object({
    type: z.literal("files.write"),
    worktreeId: WorktreeId,
    path: WorktreeFilePath,
    content: z.string().max(MAX_EDITABLE_FILE_BYTES * 2),
    /** Version from the last read; a different version on disk means someone else changed the file. */
    expectedVersion: z.string().min(1).max(128),
    /** Restores a UTF-8 byte order mark the read stripped. */
    bom: z.boolean().optional(),
    /** Writes even when the file changed on disk since `expectedVersion`. */
    overwrite: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("files.search"),
    worktreeId: WorktreeId,
    query: z.string().min(1).max(1_000),
    caseSensitive: z.boolean().optional(),
    regex: z.boolean().optional(),
    maxResults: z.number().int().positive().max(MAX_SEARCH_RESULTS).optional(),
  }),
]);
export type FileCommand = z.infer<typeof FileCommand>;
export const FILE_COMMAND_TYPES = [
  "files.list",
  "files.read",
  "files.readData",
  "files.readImage",
  "files.readVideo",
  "files.diff",
  "files.write",
  "files.search",
] as const;

/** Uncommitted state from `git status`; absent for unchanged files. */
export const FileChangeStatus = z.enum(["modified", "added", "deleted", "renamed", "untracked", "conflicted"]);
export type FileChangeStatus = z.infer<typeof FileChangeStatus>;

export const FileListEntry = z.object({
  path: z.string(),
  size: z.number().int().nonnegative().optional(),
  status: FileChangeStatus.optional(),
  /** Lines added and removed against HEAD. Absent for untracked and binary files. */
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
});
export type FileListEntry = z.infer<typeof FileListEntry>;

/** Tracked files plus untracked files Git does not ignore, sorted by path. */
export const FileListResult = z.object({
  files: z.array(FileListEntry),
  truncated: z.boolean(),
  /** Names this exact list. Absent from hosts older than it. */
  version: z.string().max(64).optional(),
  /** The list is still the `known` one, and `files` is left empty. */
  unchanged: z.literal(true).optional(),
});
export type FileListResult = z.infer<typeof FileListResult>;

export const FileReadResult = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  /** sha256 of the bytes on disk; send it back as `expectedVersion` when saving. */
  version: z.string(),
  /** Present only for UTF-8 text files up to MAX_EDITABLE_FILE_BYTES. */
  content: z.string().optional(),
  binary: z.boolean(),
  tooLarge: z.boolean(),
  bom: z.boolean(),
  lineEnding: z.enum(["lf", "crlf"]),
});
export type FileReadResult = z.infer<typeof FileReadResult>;

export const FileDataResult = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  version: z.string(),
  mimeType: PreviewMimeType,
  dataBase64: z.string(),
});
export type FileDataResult = z.infer<typeof FileDataResult>;

export const VideoChunkResult = z.object({
  mimeType: z.string(),
  /** The whole file's size. */
  size: z.number().int().nonnegative(),
  /** Changes when the file does, so parts of two recordings are never put together. */
  version: z.string(),
  offset: z.number().int().nonnegative(),
  /** At most VIDEO_CHUNK_BYTES, and empty at the end of the file. */
  dataBase64: z.string(),
});
export type VideoChunkResult = z.infer<typeof VideoChunkResult>;

export const MAX_FILE_DIFF_CHARS = 200_000;

export const FileDiffResult = z.object({
  path: z.string(),
  binary: z.boolean(),
  /** Empty when the file has no uncommitted changes. New files show every line as added. */
  patch: z.string().max(MAX_FILE_DIFF_CHARS),
  truncated: z.boolean(),
});
export type FileDiffResult = z.infer<typeof FileDiffResult>;

export const FileWriteResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), path: z.string(), version: z.string(), size: z.number().int().nonnegative() }),
  /** The file changed on disk since it was read; nothing was written. */
  z.object({ status: z.literal("conflict"), path: z.string(), version: z.string() }),
]);
export type FileWriteResult = z.infer<typeof FileWriteResult>;

export const FileSearchMatch = z.object({
  path: z.string(),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  /** The matching line, trimmed to a readable length. */
  preview: z.string(),
});
export type FileSearchMatch = z.infer<typeof FileSearchMatch>;

export const FileSearchResult = z.object({
  matches: z.array(FileSearchMatch),
  truncated: z.boolean(),
});
export type FileSearchResult = z.infer<typeof FileSearchResult>;
