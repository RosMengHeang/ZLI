import { readdir, rm } from "node:fs/promises";
import { join, posix, relative, sep, win32 } from "node:path";

import {
  AGENT_SKILL_DIRS,
  BuiltInProviderKind,
  type ListedProviderKind,
  type SkillSyncOutcome,
} from "@zli-v2/contracts";

import { GitProcess } from "../git/GitProcess.js";
import { isConfined } from "../worktrees/confinedPath.js";
import { copySkillFolder, hashSkillFolder, pathKind, replaceFolder } from "./skillFolders.js";

/**
 * Worktrees synced at once. Each reads one file at a time, so a sync never holds more than Node's four file
 * threads and the rest of the runtime keeps getting its turn.
 */
const SYNC_CONCURRENCY = 4;

/** The folder most agents share. Copying there once reaches all of them without duplicates. */
export const SHARED_SKILLS_DIR = ".agents/skills";

/**
 * The skill folders ZLI copied, keyed by the skills folder they are in, with a digest of each copy as ZLI
 * left it. An empty digest comes from an older version that kept only names.
 */
export type SkillOwnership = Record<string, Readonly<Record<string, string>>>;

export type SkillCopyTarget = {
  path: string;
  agents: ListedProviderKind[];
  /** The folder `path` is inside, such as the worktree. No folder between the two may be a link. */
  root?: string;
  /** Runs before ZLI copies the named skills into the folder. */
  prepare?: (names: readonly string[]) => Promise<void>;
};

export type SkillCopyOptions = {
  log?: (level: "info" | "warn", message: string, context: Record<string, unknown>) => void;
  /** The `root` of a skills folder that is no longer a target. */
  rootOf?: (path: string) => string | undefined;
  /**
   * Goes by names and recorded digests in folders that look up to date, instead of reading every copy and asking git.
   * What that misses, an edited copy or one git now tracks, is left as it is and found before ZLI changes it.
   */
  quick?: boolean;
  git?: GitProcess;
};

/**
 * A home-relative folder from AGENT_SKILL_DIRS as an absolute path. OpenCode and Devin follow XDG_CONFIG_HOME; on
 * Windows Devin keeps its folder in %APPDATA% (docs.devin.ai/cli/extensibility/skills/overview).
 */
export function userSkillsPath(
  dir: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const { join } = platform === "win32" ? win32 : posix;
  const kimiHome = env.KIMI_CODE_HOME?.trim();
  if (dir === ".kimi-code/skills" && kimiHome) return join(kimiHome, "skills");
  const vibeHome = env.VIBE_HOME?.trim();
  if (dir === ".vibe/skills" && vibeHome) return join(vibeHome, "skills");
  const [top, ...rest] = dir.split("/");
  if (top === ".config") {
    if (platform === "win32" && rest[0] === "devin") {
      return join(env.APPDATA?.trim() || join(home, "AppData", "Roaming"), ...rest);
    }
    const configHome = env.XDG_CONFIG_HOME?.trim();
    if (configHome) return join(configHome, ...rest);
  }
  return join(home, ...dir.split("/"));
}

/**
 * The project folders ZLI copies skills into, relative to a worktree: the shared `.agents/skills` for
 * every agent that reads it, and the agent's own folder for the rest (only Claude Code today).
 */
export function worktreeSkillDirs(): Array<{ dir: string; agents: ListedProviderKind[] }> {
  const targets = new Map<string, ListedProviderKind[]>();
  for (const provider of BuiltInProviderKind.options) {
    const dirs = AGENT_SKILL_DIRS[provider].project;
    const dir = dirs.includes(SHARED_SKILLS_DIR) ? SHARED_SKILLS_DIR : dirs[0];
    if (!dir) continue;
    targets.set(dir, [...(targets.get(dir) ?? []), provider]);
  }
  return [...targets].map(([dir, agents]) => ({ dir, agents }));
}

/** The worktree a skills folder from worktreeSkillDirs is in, or undefined for any other folder. */
export function worktreeRootOf(path: string): string | undefined {
  for (const { dir } of worktreeSkillDirs()) {
    const suffix = `${sep}${dir.split("/").join(sep)}`;
    if (path.endsWith(suffix) && path.length > suffix.length) return path.slice(0, -suffix.length);
  }
  return undefined;
}

/**
 * Makes each target folder hold a copy of every skill in `skills`. ZLI replaces or removes a folder only
 * while it is still exactly the copy ZLI made and git does not track it. A folder that changed, became
 * tracked (for example after a branch switch), or sits behind a link is the person's or the repository's:
 * ZLI stops owning it and reports it as a conflict when the skill is still wanted. Copies in folders that
 * are no longer targets are removed. Returns what ZLI now owns per folder; persist it and pass it back on
 * the next sync. Outcomes list only folders with a conflict or a failure.
 */
export async function syncSkillCopies(
  skills: ReadonlyArray<{ name: string; path: string }>,
  owned: SkillOwnership,
  targets: readonly SkillCopyTarget[],
  options: SkillCopyOptions = {},
): Promise<{ outcomes: SkillSyncOutcome[]; owned: Record<string, Record<string, string>> }> {
  const git = options.git ?? new GitProcess();
  const wanted = new Map(skills.map((skill) => [skill.name, skill.path]));
  const hashes = new Map<string, Promise<string>>();
  const sourceHash = (name: string, path: string) => {
    let hash = hashes.get(name);
    if (!hash) {
      hash = hashSkillFolder(path);
      hashes.set(name, hash);
    }
    return hash;
  };
  const stale = Object.keys(owned)
    .filter((path) => !targets.some((target) => target.path === path))
    .map((path): SkillCopyTarget & { stale: true } => {
      const root = options.rootOf?.(path);
      return { path, agents: [], ...(root ? { root } : {}), stale: true };
    });
  const all: Array<SkillCopyTarget & { stale?: true }> = [...targets, ...stale];
  const results = new Map<SkillCopyTarget, { outcome?: SkillSyncOutcome; owned?: Record<string, string> }>();

  /** Undefined when a skill has to be copied, updated or removed in the folder. */
  const settledNames = async (
    path: string,
    previous: Readonly<Record<string, string>>,
  ): Promise<{ copied: string[]; conflicts: string[] } | undefined> => {
    if (Object.keys(previous).some((name) => !wanted.has(name))) return undefined;
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    const found = new Map(entries.map((entry) => [entry.name, entry]));
    const copied: string[] = [];
    const conflicts: string[] = [];
    for (const [name, source] of wanted) {
      const entry = found.get(name);
      if (!entry) return undefined;
      if (!(name in previous)) conflicts.push(name);
      else if (entry.isDirectory() && previous[name] === (await sourceHash(name, source))) copied.push(name);
      else return undefined;
    }
    return { copied, conflicts };
  };

  const syncTarget = async (target: SkillCopyTarget & { stale?: true }): Promise<void> => {
    const previous = owned[target.path] ?? {};
    const isStale = target.stale === true;
    const conflicts: string[] = [];
    const current: Record<string, string> = { ...previous };
    const relinquish = (name: string, why: string) => {
      delete current[name];
      options.log?.("info", why, { path: join(target.path, name) });
    };
    try {
      if (target.root !== undefined && !(await isConfined(target.root, relativeDir(target.root, target.path)))) {
        // Nothing behind the link is ZLI's to change, including copies recorded there before.
        options.log?.("info", "Left a skills folder alone because it or a folder above it is a link.", {
          path: target.path,
        });
        if (!isStale && wanted.size > 0) {
          results.set(target, {
            outcome: {
              path: target.path,
              agents: target.agents,
              status: "failed",
              conflicts: [],
              message: "it or a folder above it is a link, so ZLI left it alone",
            },
          });
        }
        return;
      }
      const settled = options.quick && !isStale ? await settledNames(target.path, previous) : undefined;
      if (settled) {
        // Someone can have emptied the exclude file, so the copies are hidden again.
        if (settled.copied.length > 0) await target.prepare?.(settled.copied);
        results.set(target, {
          owned: current,
          ...(settled.conflicts.length > 0
            ? {
                outcome: {
                  path: target.path,
                  agents: target.agents,
                  status: "unchanged",
                  conflicts: settled.conflicts,
                },
              }
            : {}),
        });
        return;
      }
      const tracked = Object.keys(previous).length > 0 ? await trackedNames(git, target.path) : new Set<string>();
      // A copy is read once per sync, both to see that it is still ZLI's and to compare it with the library.
      const copyHashes = new Map<string, string>();
      const copyHash = async (name: string): Promise<string> => {
        const hash = copyHashes.get(name) ?? (await hashSkillFolder(join(target.path, name)).catch(() => ""));
        copyHashes.set(name, hash);
        return hash;
      };
      const stillOurs = async (name: string): Promise<boolean> => {
        if (tracked.has(name)) return false;
        const kind = await pathKind(join(target.path, name));
        if (kind === "missing") return true;
        if (kind !== "directory") return false;
        const recorded = previous[name] ?? "";
        return recorded === "" || (await copyHash(name)) === recorded;
      };
      for (const name of Object.keys(previous)) {
        if (!isStale && wanted.has(name)) continue;
        const destination = join(target.path, name);
        if ((await pathKind(destination)) === "missing") {
          delete current[name];
        } else if (await stillOurs(name)) {
          await rm(destination, { recursive: true, force: true });
          delete current[name];
        } else {
          relinquish(name, "Left a skill folder alone because it changed or git tracks it since ZLI copied it.");
        }
      }
      if (!isStale) {
        const place: Array<[string, string]> = [];
        for (const [name, source] of wanted) {
          const exists = (await pathKind(join(target.path, name))) !== "missing";
          if (name in previous && !(await stillOurs(name))) {
            relinquish(name, "Left a skill folder alone because it changed or git tracks it since ZLI copied it.");
            conflicts.push(name);
          } else if (!(name in previous) && exists) {
            conflicts.push(name);
          } else {
            place.push([name, source]);
          }
        }
        if (place.length > 0) await target.prepare?.(place.map(([name]) => name));
        for (const [name, source] of place) {
          const destination = join(target.path, name);
          const kind = await pathKind(destination);
          const copy = kind === "directory" ? await copyHash(name) : "";
          const hash = await sourceHash(name, source);
          // Owned before the copy, so a failure part way still leaves a record to clean up.
          if (!(name in current)) current[name] = hash;
          // The copy was read before the others were made; an edit since then is the person's, so it is read again.
          const unchanged = async () => {
            copyHashes.delete(name);
            return name in previous ? stillOurs(name) : (await pathKind(destination)) === "missing";
          };
          if (
            copy !== hash &&
            !(await replaceFolder(destination, (temp) => copySkillFolder(source, temp), unchanged))
          ) {
            relinquish(name, "Left a skill folder alone because it changed or git tracks it since ZLI copied it.");
            conflicts.push(name);
            continue;
          }
          current[name] = hash;
        }
      }
      results.set(target, {
        owned: current,
        ...(conflicts.length > 0
          ? { outcome: { path: target.path, agents: target.agents, status: "unchanged", conflicts } }
          : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.set(target, {
        owned: current,
        outcome: { path: target.path, agents: target.agents, status: "failed", conflicts, message },
      });
      options.log?.("warn", "Skills were not copied to an agent folder.", { path: target.path, message });
    }
  };

  // The folders of one worktree run in order; separate worktrees run side by side.
  const groups = new Map<string, Array<SkillCopyTarget & { stale?: true }>>();
  for (const target of all) {
    const key = target.root ?? target.path;
    groups.set(key, [...(groups.get(key) ?? []), target]);
  }
  // A worktree without copies goes first: an agent may be starting in it.
  const isNew = (group: readonly SkillCopyTarget[]) => group.every((target) => !owned[target.path]);
  const waiting = [...groups.values()].sort((left, right) => Number(isNew(right)) - Number(isNew(left)));
  const worker = async () => {
    for (let group = waiting.shift(); group; group = waiting.shift())
      for (const target of group) await syncTarget(target);
  };
  await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, waiting.length) }, worker));

  const outcomes: SkillSyncOutcome[] = [];
  const nextOwned: Record<string, Record<string, string>> = {};
  for (const target of all) {
    const result = results.get(target);
    if (result?.outcome) outcomes.push(result.outcome);
    if (result?.owned && Object.keys(result.owned).length > 0) nextOwned[target.path] = result.owned;
  }
  return { outcomes, owned: nextOwned };
}

function relativeDir(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

/**
 * Skill folders inside `dir` that hold files git tracks. A folder outside any repository has none. Any
 * other git failure throws, so nothing is removed on a guess.
 */
async function trackedNames(git: GitProcess, dir: string): Promise<Set<string>> {
  if ((await pathKind(dir)) !== "directory") return new Set();
  let stdout: string;
  try {
    ({ stdout } = await git.run(["ls-files", "-z", "--", "."], { cwd: dir, timeoutMs: 10_000 }));
  } catch (error) {
    if (outsideRepository(error)) return new Set();
    throw error;
  }
  return new Set(
    stdout
      .split("\0")
      .map((file) => file.split("/")[0] ?? "")
      .filter((name) => name.length > 0),
  );
}

function outsideRepository(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === "ENOENT") return true;
  return "stderr" in error && typeof error.stderr === "string" && /not a git repository/iu.test(error.stderr);
}
