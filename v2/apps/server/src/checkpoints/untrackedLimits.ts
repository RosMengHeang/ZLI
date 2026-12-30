import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { type GitProcess, GitProcessError } from "../git/GitProcess.js";

/** How big an untracked file or folder may be before turn snapshots leave it out. */
export type UntrackedLimits = { maxFileBytes: number; maxFolderFiles: number };

/**
 * Build output that is not in .gitignore (a Rust `target/`, a `dist/`) would otherwise be hashed into Git
 * on every agent turn, which once filled a drive with leftover objects.
 */
export const DEFAULT_UNTRACKED_LIMITS: UntrackedLimits = { maxFileBytes: 52_428_800, maxFolderFiles: 5_000 };

const LIST_TIMEOUT_MS = 20_000;
const WINDOWS = process.platform === "win32";
const MAX_PATHS_PER_FOLDER = 20;

type Scan = { tooMany: boolean; leaveOut: string[]; tooLong: Set<string> };
type Ignored = (paths: readonly string[]) => Promise<ReadonlySet<string>>;

/** Names Windows keeps for devices, with any extension, and names it would shorten. */
const REFUSED_ON_WINDOWS = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:[.:].*)?$|[. ]$/iu;
/** A path this long is out of reach for Git on Windows unless `core.longpaths` is on. Folders reach it sooner. */
const WINDOWS_PATH_LENGTH = 260;
const WINDOWS_FOLDER_LENGTH = 257;

/** Whether Windows gives this file or folder name a meaning of its own, so that Git cannot open it. */
export const windowsRefusesName = (name: string): boolean => REFUSED_ON_WINDOWS.test(name);

/**
 * Untracked, not ignored paths that `git add` should not take: files over the size limit, folders with more files
 * than the folder limit, Git repositories of their own, and what Git cannot read on Windows. Git stores only the
 * commit of such a repository, without its files, and refuses the whole add when it has no commit yet, as it does for
 * one unreadable file. Paths are relative to `cwd`, with forward slashes and no trailing slash.
 */
export async function oversizedUntracked(
  git: Pick<GitProcess, "run">,
  cwd: string,
  limits: UntrackedLimits,
): Promise<string[]> {
  const listed = await git.run(["ls-files", "--others", "--exclude-standard", "--directory", "-z"], {
    cwd,
    timeoutMs: LIST_TIMEOUT_MS,
  });
  const ignored: Ignored = (paths) => ignoredPaths(git, cwd, paths);
  const found: string[] = [];
  const tooLong = new Set<string>();
  const scans = new Map<string, Scan>();
  for (const entry of listed.stdout.split("\0")) {
    if (!entry) continue;
    try {
      const folder = entry.endsWith("/") ? entry.slice(0, -1) : undefined;
      if (WINDOWS && (folder ?? entry).split("/").some(windowsRefusesName)) {
        found.push(folder ?? entry);
      } else if (folder !== undefined) {
        const scan = await scanFolder(cwd, folder, limits);
        // Asking Git what it ignores costs a process per level, so only a folder that looks too full pays for it.
        scans.set(folder, scan.tooMany ? await scanFolder(cwd, folder, limits, ignored) : scan);
      } else if (unreachable(cwd, entry)) {
        tooLong.add(entry);
      } else if ((await stat(join(cwd, entry))).size > limits.maxFileBytes) {
        found.push(entry);
      }
    } catch {
      // A path that vanished or cannot be read is left to git add, as before.
    }
  }
  const anyLong = tooLong.size > 0 || [...scans.values()].some((scan) => scan.tooLong.size > 0);
  const reachesLong = anyLong && (await longPathsOn(git, cwd));
  if (!reachesLong) found.push(...tooLong);
  const left = (scan: Scan) => (reachesLong ? scan.leaveOut : [...scan.leaveOut, ...scan.tooLong]);
  // `git add` skips ignored files anyway, and fails when a pathspec names one, even to exclude it.
  const skipped = await ignored([...scans.values()].flatMap(left));
  for (const [folder, scan] of scans) {
    const kept = left(scan).filter((path) => !skipped.has(path));
    // Many paths go as their folder, so the exclude list stays well inside a command line.
    if (scan.tooMany || kept.length > MAX_PATHS_PER_FOLDER) found.push(folder);
    else found.push(...kept);
  }
  return found.sort();
}

/** The path, or the highest folder above it, that is too long for Git on Windows. */
function unreachable(cwd: string, path: string): string | undefined {
  if (!WINDOWS || join(cwd, path).length < WINDOWS_PATH_LENGTH) return undefined;
  const slash = path.indexOf("/", Math.max(0, WINDOWS_FOLDER_LENGTH - cwd.length - 1));
  return slash < 0 ? path : path.slice(0, slash);
}

async function longPathsOn(git: Pick<GitProcess, "run">, cwd: string): Promise<boolean> {
  const answer = await git.run(["config", "--type=bool", "--get", "core.longpaths"], { cwd }).catch(() => undefined);
  return answer?.stdout.trim() === "true";
}

async function ignoredPaths(
  git: Pick<GitProcess, "run">,
  cwd: string,
  paths: readonly string[],
): Promise<ReadonlySet<string>> {
  if (paths.length === 0) return new Set();
  try {
    const { stdout } = await git.run(["check-ignore", "-z", "--stdin"], {
      cwd,
      timeoutMs: LIST_TIMEOUT_MS,
      input: paths.join("\0"),
    });
    return new Set(stdout.split("\0").filter(Boolean));
  } catch (error) {
    // Exit code 1 is Git's answer that none of them are ignored.
    if (error instanceof GitProcessError && error.code === 1) return new Set();
    throw error;
  }
}

/**
 * Counts files under `folder` level by level without following links or entering other repositories, stopping once
 * there are more than the folder limit. Ignored files count too unless `ignored` is given.
 */
async function scanFolder(cwd: string, folder: string, limits: UntrackedLimits, ignored?: Ignored): Promise<Scan> {
  const scan: Scan = { tooMany: false, leaveOut: [], tooLong: new Set() };
  let count = 0;
  let level = [folder];
  while (level.length > 0) {
    let files: string[] = [];
    let folders: string[] = [];
    for (const parent of level) {
      const items = await readdir(join(cwd, parent), { withFileTypes: true });
      if (items.some((item) => item.name === ".git")) {
        scan.leaveOut.push(parent);
        continue;
      }
      for (const item of items) {
        const path = `${parent}/${item.name}`;
        if (WINDOWS && windowsRefusesName(item.name)) scan.leaveOut.push(path);
        else if (item.isDirectory()) folders.push(path);
        else if (item.isFile()) files.push(path);
      }
      if (!ignored && count + files.length > limits.maxFolderFiles) return { ...scan, tooMany: true };
    }
    if (ignored) {
      const skip = await ignored([...files, ...folders]);
      files = files.filter((path) => !skip.has(path));
      folders = folders.filter((path) => !skip.has(path));
    }
    count += files.length;
    if (count > limits.maxFolderFiles) return { ...scan, tooMany: true };
    for (const path of files) {
      const long = unreachable(cwd, path);
      if (long) scan.tooLong.add(long);
      if ((await stat(join(cwd, path))).size > limits.maxFileBytes) scan.leaveOut.push(path);
    }
    level = folders;
  }
  return scan;
}

const TEMP_OBJECTS_MIN_AGE_MS = 600_000;
/** `git add` writes new objects here first when it syncs them in a batch; a killed add leaves the folder behind. */
const TEMP_OBJECTS_PREFIX = "tmp_objdir-bulk-fsync-";

/** The batch temp folders in a Git objects folder right now. */
export async function tempObjectNames(objectsDir: string): Promise<Set<string>> {
  try {
    return new Set((await readdir(objectsDir)).filter((name) => name.startsWith(TEMP_OBJECTS_PREFIX)));
  } catch {
    return new Set();
  }
}

/**
 * Removes the batch temp folders a killed `git add` left in a Git objects folder. Only folders older than
 * `minAgeMs` go, so a Git command still running elsewhere keeps its own, and never those named in `keep`.
 * Returns how many went; never throws.
 */
export async function sweepTempObjects(
  objectsDir: string,
  now: number,
  minAgeMs = TEMP_OBJECTS_MIN_AGE_MS,
  keep: ReadonlySet<string> = new Set(),
): Promise<number> {
  let removed = 0;
  try {
    for (const name of await readdir(objectsDir)) {
      if (!name.startsWith(TEMP_OBJECTS_PREFIX) || keep.has(name)) continue;
      try {
        const path = join(objectsDir, name);
        if (minAgeMs > 0 && now - (await stat(path)).mtimeMs <= minAgeMs) continue;
        await rm(path, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Another process may be removing it too.
      }
    }
  } catch {
    // No objects folder, or it cannot be read.
  }
  return removed;
}

/** Pathspecs that leave each path out of `git add`, read literally so names such as ":odd" stay names. */
export function excludePathspecs(paths: readonly string[]): string[] {
  return paths.map((path) => `:(exclude,literal)${path}`);
}
