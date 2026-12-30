import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  type ReviewDiffProjection,
  type ReviewFileProjection,
  ReviewProjection,
  type ReviewProjection as ReviewProjectionValue,
  type WorktreeId,
} from "@zli-v2/contracts";

import { readHead } from "../files/FileService.js";
import { type GitProcess, GitProcessError, type GitResult, QUIET_DIFF } from "../git/GitProcess.js";
import { hidingEdits } from "../git/markedFiles.js";
import { isConflict, parseStatusZ, type StatusEntry } from "./gitStatus.js";
import { type DiffPart, partDiffArgs, splitPatch } from "./hunkPatch.js";

export type ReviewServiceInput = {
  worktreeId: WorktreeId;
  worktreePath: string;
  repositoryPath: string;
  branch: string;
  baseRef: string;
};

export class ReviewService {
  constructor(private readonly git: Pick<GitProcess, "run">) {}

  async refresh(input: ReviewServiceInput): Promise<ReviewProjectionValue> {
    assertRef(input.baseRef);
    const options = { cwd: input.worktreePath, maxOutputBytes: MAX_LIST_BYTES };
    const [branchResult, statusResult, diffResult] = await Promise.all([
      this.git.run(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: input.worktreePath }),
      this.git.run(["status", "--porcelain=v1", "-z"], options),
      this.sinceBase(input, ["--numstat", "--find-renames"]),
    ]);
    const statuses = parseStatusZ(statusResult.stdout);
    const stats = [
      ...(await this.withoutTouched(input, statuses, parseNumstat(diffResult.stdout))),
      ...(await countUntracked(
        input.worktreePath,
        statuses.filter((status) => status.xy === "??"),
      )),
    ];
    const files = mergeFiles(statuses, stats);
    const conflictFiles = statuses.filter((status) => isConflict(status.xy)).map((status) => status.path);
    return ReviewProjection.parse({
      worktreeId: input.worktreeId,
      baseRef: input.baseRef,
      branch: branchResult.stdout.trim() || input.branch,
      state: conflictFiles.length > 0 ? "conflicted" : files.length > 0 ? "changes" : "clean",
      files,
      conflictFiles,
      updatedAt: new Date().toISOString(),
    });
  }

  async commit(input: ReviewServiceInput & { message: string }): Promise<ReviewProjectionValue> {
    const message = input.message.trim();
    if (!message || message.includes("\0")) throw new Error("Commit message must contain visible text.");
    // With something staged only that is committed; with nothing staged, every change is, as before staging existed.
    const staged = await this.git.run(["diff", "--cached", "--name-only", "-z"], { cwd: input.worktreePath });
    if (!staged.stdout) await this.git.run(["add", "--all", "--", "."], { cwd: input.worktreePath });
    await this.git.run(["commit", "-m", message], { cwd: input.worktreePath });
    return this.refresh(input);
  }

  async diff(input: ReviewServiceInput & { path: string }): Promise<ReviewProjectionValue> {
    assertRelativePath(input.path);
    // Read beside the refresh: nearly every file opened has uncommitted changes, and both walk the worktree.
    const [review, workingTreeDiff] = await Promise.all([
      this.refresh(input),
      this.git.run(uncommittedDiffArgs(input.path), { cwd: input.worktreePath, maxOutputBytes: MAX_PATCH_BYTES }),
    ]);
    const file = review.files.find((candidate) => candidate.path === input.path);
    if (!file) throw new Error(`The file is not part of the current review: ${input.path}`);

    let patch = "";
    let parts: Partial<Record<DiffPart, string>> = {};
    if (file.kind === "untracked") {
      patch = await readUntrackedPatch(input.worktreePath, file);
    } else {
      if (workingTreeDiff.stdout) {
        patch = workingTreeDiff.stdout;
        const conflicted = review.conflictFiles.includes(file.path);
        if (file.kind === "renamed" || file.binary) parts = {};
        // With only one half changed, that half is the whole diff and the other is empty.
        else if (!conflicted && file.staged !== file.unstaged) {
          parts = usableParts(file.staged ? patch : "", file.staged ? "" : patch);
        } else parts = await this.diffParts(input.worktreePath, file.path);
      } else {
        const committedDiff = await this.git.run(
          ["--literal-pathspecs", "diff", "--no-ext-diff", "--unified=3", `${input.baseRef}...HEAD`, "--", file.path],
          { cwd: input.worktreePath, maxOutputBytes: MAX_PATCH_BYTES },
        );
        patch = committedDiff.stdout;
      }
    }
    const bounded = boundPatch(patch);
    const diff: ReviewDiffProjection = {
      path: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      binary: file.binary,
      patch: bounded.patch,
      truncated: bounded.truncated,
      ...(parts.staged !== undefined ? { stagedPatch: parts.staged } : {}),
      ...(parts.unstaged !== undefined ? { unstagedPatch: parts.unstaged } : {}),
      generatedAt: new Date().toISOString(),
    };
    return ReviewProjection.parse({ ...review, diff });
  }

  async merge(
    input: ReviewServiceInput & { targetRef: string; commitMessage?: string },
  ): Promise<ReviewProjectionValue> {
    assertRef(input.branch);
    assertRef(input.targetRef);
    // Work left uncommitted in the worktree goes into its branch first, so the merge carries it.
    if (input.commitMessage?.trim()) {
      const pending = await this.git.run(["status", "--porcelain=v1"], { cwd: input.worktreePath });
      if (pending.stdout.trim().length > 0) {
        await this.git.run(["add", "--all", "--", "."], { cwd: input.worktreePath });
        await this.git.run(["commit", "-m", input.commitMessage.trim()], { cwd: input.worktreePath });
      }
    }
    const targetStatus = await this.git.run(["status", "--porcelain=v1"], { cwd: input.repositoryPath });
    if (targetStatus.stdout.trim().length > 0) throw new Error("Target repository has uncommitted changes.");
    const targetBranch = await this.git.run(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: input.repositoryPath });
    if (targetBranch.stdout.trim() !== input.targetRef) {
      throw new Error(`Target repository must be checked out at ${input.targetRef}.`);
    }
    const args = ["merge", "--no-edit", "--no-ff", "--", input.branch];
    try {
      const merge = () => this.git.run(args, { cwd: input.repositoryPath });
      await hidingEdits(this.git, input.repositoryPath, merge, { merging: input.branch });
    } catch (error) {
      const conflict = await this.targetConflictProjection(input);
      if (!conflict) throw error;
      // More than git's own word on the conflict: a file ZLI could not unhide.
      return error instanceof GitProcessError || !(error instanceof Error)
        ? conflict
        : { ...conflict, errorMessage: error.message };
    }
    return this.refresh(input);
  }

  /**
   * Whether a merge, of `branch` when given, is stopped part way in `path`, waiting to be finished or aborted. The
   * branch is read from the message Git wrote when the merge began: the branch may have new commits since. Git never
   * translates that line, and only adds `into <target>` to it; a pull's `of <url>` names another repository's branch.
   */
  async mergeInProgress(path: string, branch?: string): Promise<boolean> {
    const revParse = async (...args: string[]) =>
      (await this.git.run(["rev-parse", ...args], { cwd: path })).stdout.trim();
    try {
      if (!(await revParse("-q", "--verify", "MERGE_HEAD"))) return false;
      if (branch === undefined) return true;
      const [first = ""] = (await readFile(resolve(path, await revParse("--git-path", "MERGE_MSG")), "utf8")).split(
        "\n",
      );
      const merged = `Merge branch '${branch}'`;
      return first === merged || first.startsWith(`${merged} into `);
    } catch {
      return false;
    }
  }

  async abortMerge(input: ReviewServiceInput): Promise<ReviewProjectionValue> {
    const abort = () => this.git.run(["merge", "--abort"], { cwd: input.repositoryPath });
    await hidingEdits(this.git, input.repositoryPath, abort, { hide: false });
    return this.refresh(input);
  }

  /** Both halves of a file's uncommitted diff, or neither when one is too long or is not a plain text diff. */
  private async diffParts(worktreePath: string, path: string): Promise<Partial<Record<DiffPart, string>>> {
    const [staged, unstaged] = await Promise.all(
      (["staged", "unstaged"] as const).map(async (part) => {
        const result = await this.git.run(partDiffArgs(part, path), {
          cwd: worktreePath,
          maxOutputBytes: MAX_PATCH_BYTES,
        });
        return result.stdout;
      }),
    );
    return usableParts(staged ?? "", unstaged ?? "");
  }

  /**
   * A diff against the merge base, uncommitted edits included. `--merge-base` finds the base in the same
   * process; Git before 2.30 lacks it, and it refuses histories with several bases, so those take two.
   */
  private async sinceBase(input: ReviewServiceInput, format: readonly string[]): Promise<GitResult> {
    const options = { cwd: input.worktreePath, maxOutputBytes: MAX_LIST_BYTES };
    const args = [...QUIET_DIFF, "diff", ...format, "-z"];
    try {
      return await this.git.run([...args, "--merge-base", input.baseRef], options);
    } catch (error) {
      if (!(error instanceof GitProcessError)) throw error;
      return this.git.run([...args, await this.mergeBase(input)], options);
    }
  }

  /**
   * Drops files whose time changed but not their content. QUIET_DIFF keeps git from checking that, so a binary one
   * is listed without counts, like a binary file changed since the base; the index tells the two apart.
   */
  private async withoutTouched(
    input: ReviewServiceInput,
    statuses: StatusEntry[],
    stats: NumstatEntry[],
  ): Promise<NumstatEntry[]> {
    const uncommitted = new Set(statuses.map((status) => status.path));
    const unsure = (entry: NumstatEntry) =>
      !entry.oldPath && entry.additions + entry.deletions === 0 && !uncommitted.has(entry.path);
    if (!stats.some(unsure)) return stats;
    const { stdout } = await this.sinceBase(input, ["--cached", "--name-only", "--no-renames"]);
    const changed = new Set(stdout.split("\0"));
    return stats.filter((entry) => !unsure(entry) || changed.has(entry.path));
  }

  private async mergeBase(input: ReviewServiceInput): Promise<string> {
    try {
      const result = await this.git.run(["merge-base", input.baseRef, "HEAD"], { cwd: input.worktreePath });
      const sha = result.stdout.trim();
      if (sha) return sha;
    } catch (error) {
      // merge-base exits 1 without output when the histories are unrelated.
      if (!(error instanceof GitProcessError) || error.code !== 1 || error.stderr.trim()) throw error;
    }
    throw new Error(`${input.baseRef} and HEAD share no history, so there is nothing to compare against.`);
  }

  private async targetConflictProjection(input: ReviewServiceInput): Promise<ReviewProjectionValue | undefined> {
    const result = await this.git.run(["status", "--porcelain=v1", "-z"], {
      cwd: input.repositoryPath,
      maxOutputBytes: MAX_LIST_BYTES,
    });
    const statuses = parseStatusZ(result.stdout);
    const conflictFiles = statuses.filter((status) => isConflict(status.xy)).map((status) => status.path);
    if (conflictFiles.length === 0) return undefined;
    return ReviewProjection.parse({
      worktreeId: input.worktreeId,
      baseRef: input.baseRef,
      branch: input.branch,
      state: "conflicted",
      files: mergeFiles(statuses, []),
      conflictFiles,
      updatedAt: new Date().toISOString(),
    });
  }
}

/** Room for the paths of about 100,000 changed files; the default cuts the list off after a few thousand. */
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const MAX_PATCH_CHARS = 200_000;
/** A character takes up to four bytes, so a shorter read could cut a patch without it looking truncated. */
const MAX_PATCH_BYTES = MAX_PATCH_CHARS * 4;

/** The diff of HEAD against the working tree, in the form of the two halves so either can stand in for it. */
function uncommittedDiffArgs(path: string): string[] {
  return partDiffArgs("unstaged", path).flatMap((arg) => (arg === "--" ? ["HEAD", "--"] : [arg]));
}

function usableParts(staged: string, unstaged: string): Partial<Record<DiffPart, string>> {
  const usable = (value: string) => value.length <= MAX_PATCH_CHARS && (!value || splitPatch(value) !== undefined);
  return usable(staged) && usable(unstaged) ? { staged, unstaged } : {};
}

type NumstatEntry = { path: string; oldPath?: string; additions: number; deletions: number; binary: boolean };

/**
 * Parses `git diff --numstat -z`. A record is `added\tdeleted\tpath\0`, or for a rename
 * `added\tdeleted\t\0old\0new\0`; binary files report `-` for both counts.
 */
export function parseNumstat(stdout: string): NumstatEntry[] {
  const fields = stdout.split("\0");
  const entries: NumstatEntry[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/su.exec(fields[index] ?? "");
    if (!match) continue;
    const binary = match[1] === "-" || match[2] === "-";
    const entry: NumstatEntry = {
      path: match[3] ?? "",
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
      binary,
    };
    if (!entry.path) {
      const oldPath = fields[index + 1];
      const path = fields[index + 2];
      index += 2;
      if (!oldPath || !path) continue;
      entry.path = path;
      entry.oldPath = oldPath;
    }
    entries.push(entry);
  }
  return entries;
}

const MAX_COUNTED_BYTES = 2 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8_000;

const COUNT_CONCURRENCY = 16;

/** Git has no numstat for untracked files, so their lines are counted from disk as additions, a few at a time. */
async function countUntracked(worktreePath: string, untracked: StatusEntry[]): Promise<NumstatEntry[]> {
  const files = untracked.filter((status) => !status.path.endsWith("/"));
  const counted: NumstatEntry[] = [];
  for (let start = 0; start < files.length; start += COUNT_CONCURRENCY) {
    const batch = files.slice(start, start + COUNT_CONCURRENCY);
    counted.push(...(await Promise.all(batch.map((status) => countLines(worktreePath, status.path)))));
  }
  return counted;
}

async function countLines(worktreePath: string, path: string): Promise<NumstatEntry> {
  const empty = { path, additions: 0, deletions: 0, binary: false };
  try {
    const candidate = join(worktreePath, path);
    const info = await lstat(candidate);
    if (!info.isFile()) return empty;
    if (info.size > MAX_COUNTED_BYTES) {
      return { ...empty, binary: (await readHead(candidate, BINARY_SNIFF_BYTES)).includes(0) };
    }
    const bytes = await readFile(candidate);
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { ...empty, binary: true };
    let lines = 0;
    for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) lines += 1;
    if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) lines += 1;
    return { ...empty, additions: lines };
  } catch {
    return empty;
  }
}

function mergeFiles(statuses: StatusEntry[], stats: NumstatEntry[]): ReviewFileProjection[] {
  const byPath = new Map(stats.map((entry) => [entry.path, entry]));
  // `git rm --cached` lists a file twice, as a staged deletion and then as untracked; the deletion counts.
  const statusByPath = new Map<string, StatusEntry>();
  for (const entry of statuses) if (!statusByPath.has(entry.path)) statusByPath.set(entry.path, entry);
  const paths = new Set([...statuses.map((entry) => entry.path), ...stats.map((entry) => entry.path)]);
  return [...paths].sort().map((path) => {
    const status = statusByPath.get(path);
    const stat = byPath.get(path);
    const xy = status?.xy ?? "  ";
    const kind =
      stat?.oldPath || status?.oldPath || xy.includes("R") || xy.includes("C")
        ? "renamed"
        : xy.includes("?")
          ? "untracked"
          : xy.includes("D")
            ? "deleted"
            : xy.includes("A")
              ? "added"
              : "modified";
    const file: ReviewFileProjection = {
      path,
      kind,
      staged: xy[0] !== undefined && "AMDRCT".includes(xy[0]),
      unstaged: xy === "??" || isConflict(xy) || (xy[1] !== undefined && "MDT".includes(xy[1])),
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      binary: stat?.binary ?? false,
    };
    const oldPath = stat?.oldPath ?? status?.oldPath;
    if (oldPath) file.oldPath = oldPath;
    return file;
  });
}

export function assertRef(value: string): void {
  if (
    !value ||
    value.startsWith("-") ||
    value.includes("\0") ||
    value.includes("\\") ||
    /(^|\/)\.\.?($|\/)/u.test(value) ||
    /[~^:?*[]/u.test(value) ||
    value.endsWith(".lock") ||
    value.endsWith(".")
  ) {
    throw new Error(`Unsafe Git ref: ${value}`);
  }
}

function assertRelativePath(value: string): void {
  if (
    !value ||
    value.includes("\0") ||
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(value) ||
    value.split(/[\\/]/u).some((part) => part === "..")
  ) {
    throw new Error(`Unsafe review path: ${value}`);
  }
}

function boundPatch(value: string): { patch: string; truncated: boolean } {
  return value.length <= MAX_PATCH_CHARS
    ? { patch: value, truncated: false }
    : { patch: value.slice(0, MAX_PATCH_CHARS), truncated: true };
}

async function readUntrackedPatch(worktreePath: string, file: ReviewFileProjection): Promise<string> {
  if (file.binary) return `Untracked binary file: ${file.path}`;
  try {
    const candidate = join(worktreePath, file.path);
    if ((await lstat(candidate)).isSymbolicLink()) return `Untracked symlink: ${file.path}`;
    const [root, target] = await Promise.all([realpath(worktreePath), realpath(candidate)]);
    const inside = relative(root, target);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return `Untracked file outside worktree: ${file.path}`;
    }
    const content = (await readHead(target, MAX_PATCH_BYTES)).toString("utf8");
    return `Untracked file: ${file.path}\n\n${content}`;
  } catch {
    return `Untracked file: ${file.path}`;
  }
}
