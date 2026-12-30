import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  type FileChangeStatus,
  type FileDataResult,
  type FileDiffResult,
  type FileListEntry,
  type FileListResult,
  type FileReadResult,
  type FileSearchMatch,
  type FileSearchResult,
  type FileWriteResult,
  MAX_EDITABLE_FILE_BYTES,
  MAX_FILE_DIFF_CHARS,
  MAX_LISTED_FILES,
  MAX_PREVIEW_FILE_BYTES,
  MAX_SEARCH_RESULTS,
  previewMimeType,
  VIDEO_CHUNK_BYTES,
  type VideoChunkResult,
  videoMimeType,
  WorktreeFilePath,
  withoutPrivateEnv,
} from "@zli-v2/contracts";
import { type DroidHomes, droidCaptureDirs, isPrivateFile } from "@zli-v2/shared";

import { GIT_BASE_ENV, QUIET_DIFF } from "../git/GitProcess.js";

/** Sent as `expectedVersion` to create a file, and returned as a conflict version when the file is gone. */
export const NEW_FILE_VERSION = "new";
const DEFAULT_SEARCH_RESULTS = 500;
const SEARCH_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 30_000;
const MAX_LIST_OUTPUT_BYTES = 64 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const PREVIEW_CHARS = 200;
/** Worktrees whose line counts are kept. The Files panel polls the open ones; the rest are counted again. */
const MAX_COUNTED_ROOTS = 8;
const MAX_COUNT_AGE_MS = 60_000;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/iu;

/** A request the user can fix; the message is shown as is. */
export class FileServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileServiceError";
  }
}

export type FileSearchOptions = { caseSensitive?: boolean; regex?: boolean; maxResults?: number };
export type FileWriteInput = {
  path: string;
  content: string;
  expectedVersion: string;
  bom?: boolean;
  overwrite?: boolean;
};

export class FileService {
  private readonly writeQueues = new Map<string, Promise<unknown>>();
  /** Each worktree's last line counts and what they were counted from, the most recently listed last. */
  private readonly counted = new Map<string, { key: string; counts: LineCounts; countedAt: number }>();

  /** `privateDir` is ZLI's data folder, for a service that reads for an agent: cursorVisible refuses ZLI's own files. */
  constructor(
    private readonly options: {
      searchTimeoutMs?: number;
      privateDir?: string;
      droidHomes?: DroidHomes;
    } = {},
  ) {}

  /** Every listed file, with its uncommitted state. Files deleted from disk stay listed as `deleted`. */
  async list(root: string): Promise<FileListResult> {
    try {
      return await this.listGit(root);
    } catch (error) {
      if (error instanceof FileServiceError && NOT_A_REPOSITORY.test(error.message)) return listFolder(root);
      throw error;
    }
  }

  /** The list with its version, or only the version when the asker already holds that very list. */
  async listSince(root: string, known?: string): Promise<FileListResult> {
    const { files, truncated } = await this.list(root);
    const version = createHash("sha256")
      .update(JSON.stringify([truncated, files]))
      .digest("hex");
    return version === known ? { files: [], truncated, version, unchanged: true } : { files, truncated, version };
  }

  private async listGit(root: string): Promise<FileListResult> {
    // allSettled, not all: an early failure must still wait for the other git processes. On Windows a running
    // process holds its working folder open, so returning early leaves the folder locked.
    const settled = await Promise.allSettled([
      runGitNullList(root, ["ls-files", "-z", "--cached"]),
      runGitNullList(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--", "."]),
      gitPrefix(root),
    ]);
    const [listed, changes, prefix] = settled;
    if (listed.status === "rejected") throw listed.reason;
    if (changes.status === "rejected") throw changes.reason;
    if (prefix.status === "rejected") throw prefix.reason;
    const { statuses, folders, tracked } = parseStatus(changes.value.entries, prefix.value);
    const counts = await this.lineCounts(root, prefix.value, tracked);
    const paths = [...new Set([...listed.value.entries, ...statuses.keys(), ...folders])].sort(comparePaths);
    return {
      files: paths.slice(0, MAX_LISTED_FILES).map((path): FileListEntry => {
        const status = statuses.get(path);
        if (!status) return { path };
        const count = counts.get(path);
        return count ? { path, status, ...count } : { path, status };
      }),
      truncated: listed.value.truncated || changes.value.truncated || paths.length > MAX_LISTED_FILES,
    };
  }

  /**
   * Added and removed lines per changed file. Counting reads both versions of every changed file, so the last
   * answer is reused until a file's versions in git or its size or time on disk change, or a .gitattributes that
   * applies to it does. Git settings can change the counts too and are not watched, so an answer lasts a minute.
   */
  private async lineCounts(root: string, prefix: string, tracked: ReadonlyMap<string, string>): Promise<LineCounts> {
    const hash = createHash("sha256");
    const files = [...tracked, ...attributeFiles(prefix, tracked.keys()).map((path) => [path, path] as const)];
    for (let start = 0; start < files.length; start += STAT_CONCURRENCY) {
      const batch = files.slice(start, start + STAT_CONCURRENCY);
      const stats = await Promise.all(batch.map(([path]) => lstat(join(root, path)).catch(() => undefined)));
      batch.forEach(([, entry], index) => {
        const info = stats[index];
        hash.update(`${entry}\0${info?.size}\0${info?.mtimeMs}\0${info?.ctimeMs}\0`);
      });
    }
    const key = hash.digest("hex");
    const known = this.counted.get(root);
    const fresh = known?.key === key && Date.now() - known.countedAt < MAX_COUNT_AGE_MS;
    const countedAt = fresh ? known.countedAt : Date.now();
    let counts = fresh ? known.counts : undefined;
    if (!counts && tracked.size > 0) {
      try {
        const args = [
          ...QUIET_DIFF,
          "diff",
          "--numstat",
          "-z",
          "--no-renames",
          "--no-ext-diff",
          "--relative",
          "HEAD",
          "--",
          ".",
        ];
        counts = parseNumstat((await runGitNullList(root, args)).entries);
      } catch {
        // A repository without commits has no HEAD to count against; the files still list without counts.
        return new Map();
      }
    }
    counts ??= new Map();
    this.counted.delete(root);
    this.counted.set(root, { key, counts, countedAt });
    for (const oldest of this.counted.keys()) {
      if (this.counted.size <= MAX_COUNTED_ROOTS) break;
      this.counted.delete(oldest);
    }
    return counts;
  }

  /** The names one of Cursor's agents may list. cursorVisible guards the reads. */
  async cursorFiles(root: string): Promise<string[]> {
    const [listed, ignored] = await Promise.all([
      this.list(root),
      cursorIgnored(root, ["--cached", "--others"]).catch((error) => {
        if (isNotARepository(error)) return undefined;
        throw error;
      }),
    ]);
    const names = listed.files.filter((file) => file.status !== "deleted").map((file) => file.path);
    // Folders whose rules Git did not read: every file under them stays hidden.
    const unread: string[] = [];
    for (const name of names.filter((path) => basename(path) === ".cursorignore")) {
      if (!ignored || (await cursorRules(join(root, name))) !== "file")
        unread.push(name.slice(0, -".cursorignore".length));
    }
    return names.filter((name) => !ignored?.has(nameKey(name)) && !unread.some((folder) => name.startsWith(folder)));
  }

  /**
   * The file each path really opens, relative to the project, or undefined when one of Cursor's agents may not read it:
   * it is outside the project, `.cursorignore` hides it, or it is ZLI's own. The answer is about the file on disk, not
   * the name asked for, because a link, another casing, or another spelling of an accent opens the same file.
   */
  async cursorVisible(root: string, paths: readonly string[]): Promise<(string | undefined)[]> {
    const base = await realRoot(root);
    const { privateDir } = this.options;
    const zliDir = privateDir && (await realpath(privateDir).catch(() => privateDir));
    const seen = new Map<string, Promise<CursorRules>>();
    const look = (folder: string, name: string) => {
      const path = join(folder, name);
      const known = seen.get(path) ?? cursorRules(path);
      seen.set(path, known);
      return known;
    };
    // Rules in the repository's folders above the project apply to it too.
    const above: CursorRules[] = [];
    for (let folder = base; (await look(folder, ".git")) === "none" && dirname(folder) !== folder; ) {
      folder = dirname(folder);
      above.push(await look(folder, ".cursorignore"));
    }
    const checked = await Promise.all(
      paths.map(async (path) => {
        const target = await resolveExisting(root, path).catch(() => undefined);
        if (!target || (zliDir && isPrivateFile(zliDir, target))) return undefined;
        const real = relative(base, target).split(sep).join("/");
        const parents = real
          .split("/")
          .slice(0, -1)
          .map((_part, index, parts) => join(base, ...parts.slice(0, index + 1)));
        const repositories = await Promise.all(parents.map((folder) => look(folder, ".git")));
        const rules = await Promise.all([base, ...parents].map((folder) => look(folder, ".cursorignore")));
        return { real, nested: repositories.some((found) => found !== "none"), rules };
      }),
    );
    // Git reads the rules, but only for its own files. Where it cannot, a file any rule could be about stays hidden.
    const own = checked.flatMap((file) => (file && !file.nested ? [file.real] : []));
    const hidden = new Set<string>();
    let covered = true;
    try {
      // The index can still have a file's name from before its casing changed, so all of it is compared.
      if (own.length > 0) for (const name of await cursorIgnored(root, ["--cached"])) hidden.add(name);
      for (let start = 0; start < own.length; start += CURSOR_BATCH) {
        const batch = own.slice(start, start + CURSOR_BATCH);
        for (const name of await cursorIgnored(root, ["--others"], batch)) hidden.add(name);
      }
    } catch (error) {
      if (!isNotARepository(error)) throw error;
      covered = false;
    }
    return checked.map((file) => {
      if (!file) return undefined;
      const refused =
        file.nested || !covered
          ? file.rules.some((rules) => rules !== "none")
          : hidden.has(nameKey(file.real)) || [...above, ...file.rules].includes("unread");
      return refused ? undefined : file.real;
    });
  }

  async read(root: string, path: string): Promise<FileReadResult> {
    const target = await resolveExisting(root, path);
    const info = await stat(target);
    if (info.isDirectory()) throw new FileServiceError(`That path is a folder: ${path}`);
    if (info.size > MAX_EDITABLE_FILE_BYTES) {
      const head = await readHead(target, BINARY_SNIFF_BYTES);
      return {
        path,
        size: info.size,
        // Hashing a huge file only to refuse editing it is wasted work; any save against this version conflicts.
        version: `large:${info.size}:${Math.trunc(info.mtimeMs)}`,
        binary: head.includes(0),
        tooLarge: true,
        bom: false,
        lineEnding: "lf",
      };
    }
    const bytes = await readFile(target);
    const base = { path, size: bytes.length, version: sha256(bytes), tooLarge: false };
    const bom = bytes.subarray(0, 3).equals(UTF8_BOM);
    const body = bom ? bytes.subarray(3) : bytes;
    const content = body.subarray(0, BINARY_SNIFF_BYTES).includes(0) ? undefined : decodeUtf8(body);
    if (content === undefined) return { ...base, binary: true, bom: false, lineEnding: "lf" };
    const firstBreak = content.indexOf("\n");
    return {
      ...base,
      content,
      binary: false,
      bom,
      lineEnding: firstBreak > 0 && content[firstBreak - 1] === "\r" ? "crlf" : "lf",
    };
  }

  /** Reads an image or PDF for a preview. Other file types are refused. */
  async readData(root: string, path: string): Promise<FileDataResult> {
    const mimeType = previewMimeType(path);
    if (!mimeType) throw new FileServiceError(`ZLI previews images and PDFs only: ${path}`);
    const target = await resolveExisting(root, path);
    const info = await stat(target);
    if (info.isDirectory()) throw new FileServiceError(`That path is a folder: ${path}`);
    if (info.size > MAX_PREVIEW_FILE_BYTES) {
      throw new FileServiceError(`${path} is too large to preview. ZLI previews files up to 10 MB.`);
    }
    const bytes = await readFile(target);
    return { path, size: bytes.length, version: sha256(bytes), mimeType, dataBase64: bytes.toString("base64") };
  }

  /**
   * Reads an image an agent named by absolute path. Only images in the worktree, the system temp folder, or
   * Droid's screenshot folders are read, so a reply cannot pull arbitrary files off the disk.
   */
  async readImage(root: string, path: string, tempRoot: string = tmpdir()): Promise<FileDataResult> {
    const mimeType = previewMimeType(path);
    if (!mimeType?.startsWith("image/")) throw new FileServiceError(`ZLI shows image files only: ${path}`);
    if (!isAbsolute(path)) throw new FileServiceError(`Not an absolute path: ${path}`);
    const target = await this.resolveShown(root, path, tempRoot);
    if (!target) {
      throw new FileServiceError("ZLI shows images from the worktree, the temp folder, or Droid's screenshots only.");
    }
    // The real file must be an image too, not a link named .png that points at something else.
    if (!previewMimeType(target)?.startsWith("image/"))
      throw new FileServiceError(`ZLI shows image files only: ${path}`);
    const info = await stat(target);
    if (info.isDirectory()) throw new FileServiceError(`That path is a folder: ${path}`);
    if (info.size > MAX_PREVIEW_FILE_BYTES) {
      throw new FileServiceError(`${path} is too large to preview. ZLI previews files up to 10 MB.`);
    }
    const bytes = await readFile(target);
    return { path, size: bytes.length, version: sha256(bytes), mimeType, dataBase64: bytes.toString("base64") };
  }

  /** Reads one part of a video an agent named in its reply, from the same folders as readImage. */
  async readVideo(root: string, path: string, offset: number, tempRoot: string = tmpdir()): Promise<VideoChunkResult> {
    const target = await this.resolveShown(root, resolve(root, path), tempRoot);
    if (!target) {
      throw new FileServiceError("ZLI plays videos from the worktree, the temp folder, or Droid's recordings only.");
    }
    // Checked on the real file, so a link named .mp4 cannot point at something else.
    const mimeType = videoMimeType(target);
    if (!mimeType) throw new FileServiceError(`ZLI plays video files only: ${path}`);
    const file = await open(target, "r");
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new FileServiceError(`That path is a folder: ${path}`);
      const part = Buffer.alloc(Math.max(0, Math.min(VIDEO_CHUNK_BYTES, info.size - offset)));
      const { bytesRead } = await file.read(part, 0, part.length, offset);
      return {
        mimeType,
        size: info.size,
        version: `${info.size}-${Math.round(info.mtimeMs)}`,
        offset,
        dataBase64: part.subarray(0, bytesRead).toString("base64"),
      };
    } finally {
      await file.close();
    }
  }

  /** The real path of a file an agent showed, or undefined when it is outside the folders agents save those in. */
  private async resolveShown(root: string, path: string, tempRoot: string): Promise<string | undefined> {
    let target: string;
    try {
      target = await realpath(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
        throw new FileServiceError(`File not found: ${path}`);
      }
      throw error;
    }
    const allowed = [
      await realRoot(root),
      await realpath(tempRoot).catch(() => tempRoot),
      ...(this.options.droidHomes ? await droidCaptureDirs(this.options.droidHomes) : []),
    ];
    return allowed.some((base) => isInside(base, target)) ? target : undefined;
  }

  /** The uncommitted changes to one file against HEAD. Untracked files show every line as added. */
  async diff(root: string, path: string): Promise<FileDiffResult> {
    assertSafePath(path);
    const tracked = await runGitText(root, [
      ...QUIET_DIFF,
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--unified=3",
      "HEAD",
      "--",
      path,
    ]);
    if (tracked.ok && tracked.text) {
      if (!tracked.text.includes("\n@@") && /^Binary files /mu.test(tracked.text)) {
        return { path, binary: true, patch: "", truncated: false };
      }
      return { path, binary: false, patch: tracked.text, truncated: tracked.truncated };
    }
    if (tracked.ok) {
      const untracked = await runGitNullList(root, [
        "--literal-pathspecs",
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
        "--",
        path,
      ]);
      if (untracked.entries.length === 0) return { path, binary: false, patch: "", truncated: false };
    }
    return newFilePatch(root, path);
  }

  async write(root: string, input: FileWriteInput): Promise<FileWriteResult> {
    const target = await resolveWritable(root, input.path);
    const key = process.platform === "win32" ? target.toLowerCase() : target;
    const previous = this.writeQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => writeChecked(target, input));
    this.writeQueues.set(key, next);
    try {
      return await next;
    } finally {
      if (this.writeQueues.get(key) === next) this.writeQueues.delete(key);
    }
  }

  async search(root: string, query: string, options: FileSearchOptions = {}): Promise<FileSearchResult> {
    if (query.length === 0) return { matches: [], truncated: false };
    const maxResults = Math.min(Math.max(1, options.maxResults ?? DEFAULT_SEARCH_RESULTS), MAX_SEARCH_RESULTS);
    const result = await this.runSearch(root, query, options, maxResults, "--untracked");
    if (result !== "not_a_repository") return result;
    // A folder without Git is still searchable; --no-index reads it as plain files.
    const plain = await this.runSearch(root, query, options, maxResults, "--no-index");
    if (plain === "not_a_repository") throw new FileServiceError("Search failed.");
    return plain;
  }

  private async runSearch(
    root: string,
    query: string,
    options: FileSearchOptions,
    maxResults: number,
    scope: "--untracked" | "--no-index",
  ): Promise<FileSearchResult | "not_a_repository"> {
    const args = [
      "-c",
      "core.quotepath=off",
      "grep",
      scope,
      "-I",
      "-n",
      "--column",
      "--null",
      "--no-color",
      options.regex ? "-E" : "-F",
      ...(options.caseSensitive ? [] : ["-i"]),
      "-e",
      query,
    ];
    const matches: FileSearchMatch[] = [];
    let remainder = Buffer.alloc(0);
    let overflow = false;
    const consumeLine = (line: Buffer) => {
      const match = parseGrepLine(line);
      if (!match) return true;
      if (matches.length >= maxResults) {
        overflow = true;
        return false;
      }
      matches.push(match);
      return true;
    };
    const result = await runGit(root, args, {
      timeoutMs: this.options.searchTimeoutMs ?? SEARCH_TIMEOUT_MS,
      onStdout: (chunk) => {
        let buffer = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
        let newline = buffer.indexOf(0x0a);
        while (newline !== -1) {
          if (!consumeLine(buffer.subarray(0, newline))) return false;
          buffer = buffer.subarray(newline + 1);
          newline = buffer.indexOf(0x0a);
        }
        remainder = Buffer.from(buffer);
        return true;
      },
    });
    if (!result.stopped && !result.timedOut && remainder.length > 0) consumeLine(remainder);
    if (!result.stopped && !result.timedOut && result.code !== 0 && result.code !== 1) {
      if (scope === "--untracked" && NOT_A_REPOSITORY.test(result.stderr)) return "not_a_repository";
      throw new FileServiceError(searchFailure(result.stderr, options.regex === true));
    }
    return { matches, truncated: overflow || result.timedOut };
  }
}

const NOT_A_REPOSITORY = /not a git repository/iu;
/** Paths in one Git command. Windows caps a command line at 32,767 characters. */
const CURSOR_BATCH = 50;

/** A name to compare by. macOS and Windows ignore casing, and macOS also how an accent is written. */
function nameKey(path: string): string {
  return path.normalize().toUpperCase();
}

/** The files Git says `.cursorignore` hides, as nameKeys. */
async function cursorIgnored(root: string, which: string[], paths: string[] = []): Promise<Set<string>> {
  const { entries, truncated } = await runGitNullList(root, [
    "--literal-pathspecs",
    "ls-files",
    "-z",
    ...which,
    "--ignored",
    "--exclude-per-directory=.cursorignore",
    "--",
    ...paths,
  ]);
  if (truncated) throw new FileServiceError("Too many files match .cursorignore.");
  return new Set(entries.map(nameKey));
}

/** Whether something is at a path. "unread" is not a plain file, such as a link, so Git does not read rules from it. */
type CursorRules = "none" | "file" | "unread";

function cursorRules(path: string): Promise<CursorRules> {
  return lstat(path).then(
    (info) => (info.isFile() ? "file" : "unread"),
    (error) => (errorCode(error) === "ENOENT" ? "none" : "unread"),
  );
}

function isNotARepository(error: unknown): boolean {
  return error instanceof FileServiceError && NOT_A_REPOSITORY.test(error.message);
}

/** Folders a plain listing skips. Inside a repository, .gitignore usually hides the same ones. */
const UNLISTED_FOLDERS = new Set([".git", "node_modules"]);

/** Lists a folder that is not a Git repository by walking it. Symlinked folders are not followed. */
async function listFolder(root: string): Promise<FileListResult> {
  const base = await realRoot(root);
  const paths: string[] = [];
  const pending = [""];
  let truncated = false;
  while (pending.length > 0 && !truncated) {
    const folder = pending.shift() ?? "";
    let entries: Dirent[];
    try {
      entries = await readdir(join(base, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!UNLISTED_FOLDERS.has(entry.name)) pending.push(path);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (paths.length >= MAX_LISTED_FILES) {
          truncated = true;
          break;
        }
        paths.push(path);
      }
    }
  }
  return { files: paths.sort(comparePaths).map((path) => ({ path })), truncated };
}

/** A diff that adds every line of a file Git has no earlier version of. */
async function newFilePatch(root: string, path: string): Promise<FileDiffResult> {
  const target = await resolveExisting(root, path);
  const info = await stat(target);
  if (info.isDirectory()) throw new FileServiceError(`That path is a folder: ${path}`);
  if (info.size > MAX_EDITABLE_FILE_BYTES) return { path, binary: false, patch: "", truncated: true };
  const bytes = await readFile(target);
  const body = bytes.subarray(0, 3).equals(UTF8_BOM) ? bytes.subarray(3) : bytes;
  const content = body.subarray(0, BINARY_SNIFF_BYTES).includes(0) ? undefined : decodeUtf8(body);
  if (content === undefined) return { path, binary: true, patch: "", truncated: false };
  const lines = content.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return { path, binary: false, patch: "", truncated: false };
  const patch = `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
  return patch.length > MAX_FILE_DIFF_CHARS
    ? { path, binary: false, patch: patch.slice(0, MAX_FILE_DIFF_CHARS), truncated: true }
    : { path, binary: false, patch, truncated: false };
}

async function writeChecked(target: string, input: FileWriteInput): Promise<FileWriteResult> {
  const bytes = Buffer.concat([input.bom ? UTF8_BOM : Buffer.alloc(0), Buffer.from(input.content, "utf8")]);
  if (bytes.length > MAX_EDITABLE_FILE_BYTES) {
    throw new FileServiceError(`File is too large to save: ${input.path} is over 2 MiB.`);
  }
  const current = await readCurrent(target, input.path);
  const currentVersion = current ? sha256(current.bytes) : NEW_FILE_VERSION;
  if (!input.overwrite && currentVersion !== input.expectedVersion) {
    return { status: "conflict", path: input.path, version: currentVersion };
  }
  const directory = dirname(target);
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `.${basename(target)}.${randomBytes(6).toString("hex")}.zli-tmp`);
  await writeFile(temporary, bytes, { flag: "wx", ...(current ? { mode: current.mode & 0o7777 } : {}) });
  try {
    await renameWithRetry(temporary, target);
  } catch {
    // Windows refuses to replace a file another process holds open; an in-place write usually still works.
    await unlink(temporary).catch(() => undefined);
    await writeFile(target, bytes);
  }
  return { status: "saved", path: input.path, version: sha256(bytes), size: bytes.length };
}

async function readCurrent(target: string, path: string): Promise<{ bytes: Buffer; mode: number } | undefined> {
  try {
    const info = await stat(target);
    if (info.isDirectory()) throw new FileServiceError(`That path is a folder: ${path}`);
    if (info.size > MAX_EDITABLE_FILE_BYTES) {
      throw new FileServiceError(`That file is too large to edit here (limit ${MAX_EDITABLE_FILE_BYTES} bytes).`);
    }
    return { bytes: await readFile(target), mode: info.mode };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

function assertSafePath(path: string): string[] {
  if (!WorktreeFilePath.safeParse(path).success) throw new FileServiceError("That file is outside the worktree.");
  const parts = path.split("/");
  if (parts[0]?.toLowerCase() === ".git") throw new FileServiceError("Files inside .git cannot be opened here.");
  if (process.platform === "win32" && parts.some((part) => part.includes(":") || WINDOWS_DEVICE_NAME.test(part))) {
    throw new FileServiceError(`That file name is not allowed on Windows: ${path}`);
  }
  return parts;
}

async function realRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    throw new FileServiceError("Worktree folder is missing on disk.");
  }
}

function isInside(root: string, target: string): boolean {
  const inside = relative(root, target);
  return inside === "" || !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

function isInsideGitDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (!rel) return false;
  return rel.split(/[\\/]/u).some((segment) => segment.toLowerCase() === ".git");
}

/** Returns the real path of an existing file, following symlinks only when they stay inside the worktree. */
async function resolveExisting(root: string, path: string): Promise<string> {
  const parts = assertSafePath(path);
  const base = await realRoot(root);
  let target: string;
  try {
    target = await realpath(join(base, ...parts));
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
      throw new FileServiceError(`File not found: ${path}`);
    }
    throw error;
  }
  if (!isInside(base, target)) throw new FileServiceError("That file is outside the worktree.");
  if (isInsideGitDir(base, target)) throw new FileServiceError("Files inside .git cannot be opened here.");
  return target;
}

/** Like resolveExisting, but a missing file resolves through its nearest existing parent folder. */
async function resolveWritable(root: string, path: string): Promise<string> {
  const parts = assertSafePath(path);
  const base = await realRoot(root);
  const candidate = join(base, ...parts);
  try {
    await lstat(candidate);
    return await resolveExisting(root, path);
  } catch (error) {
    if (error instanceof FileServiceError) throw error;
    if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") throw error;
  }
  for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
    const ancestor = join(base, ...parts.slice(0, depth));
    let real: string;
    try {
      real = await realpath(ancestor);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (!isInside(base, real)) throw new FileServiceError("That file is outside the worktree.");
    if (isInsideGitDir(base, real)) throw new FileServiceError("Files inside .git cannot be opened here.");
    if (!(await stat(real)).isDirectory()) throw new FileServiceError(`A parent of ${path} is a file, not a folder.`);
    return join(real, ...parts.slice(depth));
  }
  throw new FileServiceError("That file is outside the worktree.");
}

/** The first `length` bytes of a file, or all of a shorter one. */
export async function readHead(target: string, length: number): Promise<Buffer> {
  const handle = await open(target, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseGrepLine(line: Buffer): FileSearchMatch | undefined {
  const first = line.indexOf(0);
  const second = first === -1 ? -1 : line.indexOf(0, first + 1);
  const third = second === -1 ? -1 : line.indexOf(0, second + 1);
  if (third === -1) return undefined;
  const path = line.subarray(0, first).toString("utf8");
  const lineNumber = Number(line.subarray(first + 1, second).toString());
  const byteColumn = Number(line.subarray(second + 1, third).toString());
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || !Number.isInteger(byteColumn) || byteColumn < 1) {
    return undefined;
  }
  const bytes = line.subarray(third + 1);
  const text = bytes.toString("utf8").replace(/\r$/u, "");
  // git reports a byte offset; editors index by UTF-16 code unit.
  const column = bytes.subarray(0, byteColumn - 1).toString("utf8").length + 1;
  return { path, line: lineNumber, column, preview: previewAround(text, column - 1) };
}

function previewAround(text: string, index: number): string {
  if (text.length <= PREVIEW_CHARS) return text.trim();
  const start = Math.max(0, Math.min(index - 60, text.length - PREVIEW_CHARS));
  const slice = text.slice(start, start + PREVIEW_CHARS).trim();
  return `${start > 0 ? "…" : ""}${slice}${start + PREVIEW_CHARS < text.length ? "…" : ""}`;
}

function searchFailure(stderr: string, regex: boolean): string {
  const detail = stderr
    .split(/\r?\n/u)
    .map((line) => line.replace(/^fatal:\s*/u, "").trim())
    .find((line) => line.length > 0);
  if (regex && detail) return `Invalid search pattern: ${detail.slice(0, 200)}`;
  return `Search failed${detail ? `: ${detail.slice(0, 200)}` : "."}`;
}

type LineCounts = Map<string, { additions: number; deletions: number }>;

const STAT_CONCURRENCY = 64;

/** Reads `git diff --numstat -z --no-renames` output. Binary files report "-" and get no counts. */
export function parseNumstat(entries: readonly string[]): LineCounts {
  const counts: LineCounts = new Map();
  for (const entry of entries) {
    const match = /^(\d+)\t(\d+)\t(.+)$/su.exec(entry);
    if (match?.[3]) counts.set(match[3], { additions: Number(match[1]), deletions: Number(match[2]) });
  }
  return counts;
}

/**
 * Where `root` sits inside its repository, such as "packages/app/", or "" at the top. The usual worktree or
 * checkout has its own .git, which answers without starting a process.
 */
async function gitPrefix(root: string): Promise<string> {
  const marker = join(root, ".git");
  const info = await lstat(marker).catch(() => undefined);
  if (info?.isFile() || (info && (await stat(join(marker, "HEAD")).catch(() => undefined)))) return "";
  const { entries } = await runGitNullList(root, ["rev-parse", "--show-prefix"]);
  return entries[0]?.replace(/\r?\n$/u, "") ?? "";
}

/** Where git looks for .gitattributes for these files: their folders, up through `prefix` to the repository's top. */
function attributeFiles(prefix: string, paths: Iterable<string>): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const folder = path.slice(0, end + 1);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  }
  const above = prefix.split("/").map((_, depth) => "../".repeat(depth));
  return [...above, ...folders].map((folder) => `${folder}.gitattributes`);
}

export type ParsedStatus = {
  statuses: Map<string, FileChangeStatus>;
  /** Untracked folders git lists whole, such as a repository inside this one. */
  folders: string[];
  /** Changed tracked files with their raw entry, which names the file's versions in HEAD and the index. */
  tracked: Map<string, string>;
};

/**
 * Reads `git status --porcelain=v2 -z --no-renames` output. Status paths are relative to the repository
 * root, so `prefix` (from `git rev-parse --show-prefix`) maps them onto the worktree folder.
 */
export function parseStatus(entries: readonly string[], prefix: string): ParsedStatus {
  const parsed: ParsedStatus = { statuses: new Map(), folders: [], tracked: new Map() };
  for (const entry of entries) {
    // "1 XY sub mH mI mW hH hI path", "u XY sub m1 m2 m3 mW h1 h2 h3 path", or "? path".
    const match = /^(?:1 (..)(?: \S+){6}|u (..)(?: \S+){8}|\?) (.+)$/su.exec(entry);
    let path = match?.[3];
    if (!match || !path?.startsWith(prefix)) continue;
    path = path.slice(prefix.length);
    if (!path) continue;
    const code = match[1] ?? match[2] ?? "??";
    if (path.endsWith("/")) {
      if (code === "??") parsed.folders.push(path);
      continue;
    }
    parsed.statuses.set(path, match[2] ? "conflicted" : statusFromCode(code));
    if (code !== "??") parsed.tracked.set(path, entry);
  }
  return parsed;
}

function statusFromCode(code: string): FileChangeStatus {
  if (code === "??") return "untracked";
  if (code.includes("D")) return "deleted";
  if (code[0] === "R") return "renamed";
  if (code[0] === "A" || code[0] === "C") return "added";
  return "modified";
}

type GitNullList = { entries: string[]; truncated: boolean };

async function runGitNullList(root: string, args: string[]): Promise<GitNullList> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const result = await runGit(root, args, {
    timeoutMs: LIST_TIMEOUT_MS,
    onStdout: (chunk) => {
      chunks.push(chunk);
      bytes += chunk.length;
      return bytes < MAX_LIST_OUTPUT_BYTES;
    },
  });
  if (result.timedOut) throw new FileServiceError("Listing files took too long.");
  if (!result.stopped && result.code !== 0) {
    const detail = result.stderr
      .trim()
      .split(/\r?\n/u)[0]
      ?.replace(/^fatal:\s*/u, "");
    throw new FileServiceError(`Could not list files${detail ? `: ${detail}` : "."}`);
  }
  const output = Buffer.concat(chunks).toString("utf8").split("\0");
  // A stopped stream ends mid-entry, so the last piece is dropped.
  if (result.stopped || output.at(-1) === "") output.pop();
  return { entries: output.filter((entry) => entry.length > 0), truncated: result.stopped };
}

/** Collects git's stdout as text, keeping at most MAX_FILE_DIFF_CHARS. `ok` is false when git failed. */
async function runGitText(root: string, args: string[]): Promise<{ ok: boolean; text: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const limit = MAX_FILE_DIFF_CHARS * 4;
  const result = await runGit(root, args, {
    timeoutMs: LIST_TIMEOUT_MS,
    onStdout: (chunk) => {
      chunks.push(chunk);
      bytes += chunk.length;
      return bytes < limit;
    },
  });
  if (result.timedOut) throw new FileServiceError("Reading the diff took too long.");
  const text = Buffer.concat(chunks).toString("utf8");
  const truncated = result.stopped || text.length > MAX_FILE_DIFF_CHARS;
  return { ok: result.stopped || result.code === 0, text: text.slice(0, MAX_FILE_DIFF_CHARS), truncated };
}

type GitStreamResult = { code: number; stderr: string; stopped: boolean; timedOut: boolean };

/** Streams stdout to `onStdout`; returning false kills git and reports `stopped`. */
function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs: number; onStdout: (chunk: Buffer) => boolean },
): Promise<GitStreamResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...withoutPrivateEnv(process.env), ...GIT_BASE_ENV },
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stopped = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped || timedOut) return;
      if (!options.onStdout(chunk)) {
        stopped = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 8_000) stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(errorCode(error) === "ENOENT" ? new FileServiceError("Git is not installed or not on PATH.") : error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stderr, stopped, timedOut });
    });
  });
}

export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}
