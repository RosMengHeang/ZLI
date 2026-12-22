import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { isConfined } from "../worktrees/confinedPath.js";
import {
  editedMarkedFiles,
  type Git,
  isAssumed,
  isGitsVersion,
  keepingMarks,
  markedEntries,
  readOnDisk,
  tracksModes,
} from "./markedFiles.js";

/** Copies being kept while git works, inside the worktree's own git folder, which no commit can take in. */
const KEPT = "zli-kept-edits";
/** Copies that could not be put back, for the person. ZLI never touches them again. */
const LEFT = "zli-local-copies";

type KeptFile = {
  path: string;
  kind: "file" | "link";
  mode: number;
  /** The text on disk, and the one git had for the file, which is what git may put in its place. */
  oid: string;
  gits: { mode: string; oid: string };
  /** The copy's name, or the link's target in base64. */
  copy?: string;
  target?: string;
};
type Kept = { version: 1; top: string; files: KeptFile[] };

/** One at a time per worktree, so a copy still in use is never taken for one a crash left. */
const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `work`, a merge or its undoing, and puts back the edits in files marked assume-unchanged that git reset along
 * the way. A merge git gives up on puts such files back to their committed text without a word, because the mark says
 * there is nothing there to lose. Copies are on disk first, so a crash loses nothing either; see recoverKeptEdits.
 */
export async function keepingEdits<T>(git: Git, cwd: string, work: () => Promise<T>): Promise<T> {
  const repository = await repositoryOf(cwd);
  if (!repository) return keepingMarks(git, cwd, work);
  return inTurn(repository.gitFolder, async () => {
    await putBackLeftovers(git, repository.gitFolder);
    const edited = await editedMarkedFiles(git, cwd, isAssumed);
    if (edited.size === 0) return keepingMarks(git, cwd, work);
    const folder = await save(repository, edited);
    let failed: string | undefined;
    try {
      return await keepingMarks(git, cwd, work);
    } finally {
      failed = await putBack(git, repository.gitFolder, folder);
      // biome-ignore lint/correctness/noUnsafeFinally: where the person's text went matters more than why git stopped.
      if (failed) throw new Error(failed);
    }
  });
}

/** Puts back what a crash during a merge left behind. Throws where the copy is when the file has changed since. */
export async function recoverKeptEdits(git: Git, cwd: string): Promise<void> {
  const repository = await repositoryOf(cwd);
  if (repository) await inTurn(repository.gitFolder, () => putBackLeftovers(git, repository.gitFolder));
}

async function inTurn<T>(gitFolder: string, work: () => Promise<T>): Promise<T> {
  const turn = (queues.get(gitFolder) ?? Promise.resolve()).catch(() => undefined).then(work);
  queues.set(gitFolder, turn);
  try {
    return await turn;
  } finally {
    if (queues.get(gitFolder) === turn) queues.delete(gitFolder);
  }
}

async function save(
  { top, gitFolder }: Repository,
  edited: Awaited<ReturnType<typeof editedMarkedFiles>>,
): Promise<string> {
  const folder = join(gitFolder, KEPT, randomUUID());
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    const files: KeptFile[] = [];
    for (const [path, { entry, disk }] of edited) {
      if (disk.kind !== "file" && disk.kind !== "link") {
        throw new Error(
          `${path} is marked assume-unchanged and is not a file on disk any more. Git would delete what is there, so move it away or unmark it, then merge again.`,
        );
      }
      const file: KeptFile = { path, kind: disk.kind, mode: disk.mode & 0o7777, oid: disk.oid, gits: entry };
      if (disk.kind === "link") {
        file.target = (await readlink(join(top, path), { encoding: "buffer" })).toString("base64");
      } else {
        file.copy = String(files.length);
        await copyFile(join(top, path), join(folder, file.copy));
        await chmod(join(folder, file.copy), 0o600);
      }
      files.push(file);
    }
    const kept: Kept = { version: 1, top, files };
    // Written last: without it the copies are not complete, and git had not started.
    await writeFile(join(folder, "kept.json"), JSON.stringify(kept), { mode: 0o600, flush: true });
    return folder;
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

async function putBackLeftovers(git: Git, gitFolder: string): Promise<void> {
  const left = await readdir(join(gitFolder, KEPT)).catch(() => [] as string[]);
  const problems: string[] = [];
  for (const name of left) {
    const failed = await putBack(git, gitFolder, join(gitFolder, KEPT, name));
    if (failed) problems.push(failed);
  }
  if (problems.length > 0) throw new Error(problems.join(" "));
}

/** Puts back the files git reset. Returns what to tell the person when one could not be, and keeps the copies then. */
async function putBack(git: Git, gitFolder: string, folder: string): Promise<string | undefined> {
  let kept: Kept;
  try {
    kept = JSON.parse(await readFile(join(folder, "kept.json"), "utf8")) as Kept;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await rm(folder, { recursive: true, force: true });
    return undefined;
  }
  const { top, files } = kept;
  const missed: string[] = [];
  const modes = await tracksModes(git, top);
  const now = await markedEntries(git, top, () => true);
  const paths = files.map((file) => file.path);
  const disk = await readOnDisk(git, top, paths, files[0]?.oid.length ?? 40);
  for (const file of files) {
    const found = disk.get(file.path) ?? { kind: "missing" };
    const same = found.kind === file.kind && found.oid === file.oid;
    if (same && (file.oid !== file.gits.oid || (found.mode & 0o7777) === file.mode)) continue;
    const entry = now.get(file.path);
    // Anything but git's own text was written since, by the person or a program, and is not ours to replace.
    const gits = isGitsVersion(file.gits, found, modes) || (!!entry && isGitsVersion(entry, found, modes));
    // Without an entry to carry the mark, the next commit of everything would take the file in.
    const done = entry && (gits || found.kind === "missing") && (await write(folder, top, file).catch(() => false));
    if (!done) missed.push(file.path);
  }
  if (missed.length === 0) {
    await rm(folder, { recursive: true, force: true });
    return undefined;
  }
  await mkdir(join(gitFolder, LEFT), { recursive: true, mode: 0o700 });
  const copies = join(gitFolder, LEFT, folder.slice(-36));
  await rename(folder, copies);
  const names = files.filter((file) => missed.includes(file.path) && file.copy);
  const where = names.map((file) => `${file.path} (${join(copies, file.copy ?? "")})`).join(", ");
  return `Your local version of ${where || missed.join(", ")} could not be put back after the merge, because something else is there now. A copy is in ${copies}.`;
}

/** Writes one file beside its place and moves it in, so it is there whole or not at all. */
async function write(folder: string, top: string, file: KeptFile): Promise<boolean> {
  const target = join(top, file.path);
  const parent = dirname(file.path);
  if (parent !== "." && !(await isConfined(top, parent))) return false;
  const before = await lstat(target).catch(() => undefined);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID().slice(0, 8)}.zli-tmp`;
  try {
    if (file.kind === "link") await symlink(Buffer.from(file.target ?? "", "base64"), temporary);
    else {
      await copyFile(join(folder, file.copy ?? ""), temporary);
      await chmod(temporary, file.mode);
    }
    const after = await lstat(target).catch(() => undefined);
    if (after?.ino !== before?.ino || after?.mtimeMs !== before?.mtimeMs) return false;
    await rename(temporary, target);
    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}

type Repository = { top: string; gitFolder: string };

/** The checkout `cwd` is in and its git folder, read without git so that start-up can ask for every worktree. */
async function repositoryOf(cwd: string): Promise<Repository | undefined> {
  for (let top = resolve(cwd); ; top = dirname(top)) {
    const marker = join(top, ".git");
    const info = await stat(marker).catch(() => undefined);
    if (info?.isFile()) {
      const [, path] = /^gitdir: (.+?)\r?\n?$/su.exec(await readFile(marker, "utf8")) ?? [];
      return path ? { top, gitFolder: resolve(top, path) } : undefined;
    }
    if (info && (await stat(join(marker, "HEAD")).catch(() => undefined))) return { top, gitFolder: marker };
    if (dirname(top) === top) return undefined;
  }
}
