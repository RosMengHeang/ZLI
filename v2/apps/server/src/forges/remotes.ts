import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { IssueListUnavailable } from "@zli-v2/contracts";

import type { ProcessRunner } from "../review/PullRequestService.js";

const GIT_TIMEOUT_MS = 60_000;

/** github.com and gitlab.com answer on these names too. */
const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);
const GITLAB_HOSTS = new Set(["gitlab.com", "www.gitlab.com", "altssh.gitlab.com"]);
/** Codeberg runs Forgejo, which speaks the Gitea API, so tea drives it. */
const GITEA_HOSTS = new Set(["codeberg.org", "gitea.com"]);

/** A forge: where a repository is hosted, and the CLI that drives it (gh, glab or tea). */
export type ForgeKind = "github" | "gitlab" | "gitea";
export type Forge = ForgeKind;

/** Where a project's issues live, as its Git remotes tell it. */
export type ProjectRemotes =
  | { unavailable: IssueListUnavailable }
  | {
      unavailable?: undefined;
      /** Origin's forge first. */
      sources: Forge[];
      /** The host of the first remote on each forge. */
      hosts: Partial<Record<Forge, string>>;
      /** Origin's host, or the first remote's. */
      host?: string;
    };

/** Hosts each CLI is signed in to, beyond the well-known ones. */
export type KnownHosts = {
  github(): Promise<readonly string[]>;
  gitlab(): Promise<readonly string[]>;
  gitea?(): Promise<readonly string[]>;
};

export const CLI_HOSTS: KnownHosts = {
  github: () => readGhHosts(),
  gitlab: () => readGlabHosts(),
  gitea: () => readTeaHosts(),
};

type GitRemote = { name: string; host?: string };

/** What `git remote -v` said: one entry per URL, or why there is none. */
export type ListedRemotes = { remotes: GitRemote[]; unavailable?: IssueListUnavailable };

export async function listRemotes(runner: ProcessRunner, cwd: string): Promise<ListedRemotes> {
  const result = await runner("git", ["remote", "-v"], { cwd, timeoutMs: GIT_TIMEOUT_MS });
  if (result.code !== 0) {
    const code = /not a git repository/iu.test(result.stderr) ? "not_repo" : "no_remote";
    return { remotes: [], unavailable: { code } };
  }
  const remotes = parseRemotes(result.stdout);
  return remotes.length === 0 ? { remotes, unavailable: { code: "no_remote" } } : { remotes };
}

/** Reads the remotes without running gh or glab, so a project hosted elsewhere never shows a CLI problem. */
export async function readProjectRemotes(
  runner: ProcessRunner,
  cwd: string,
  known: KnownHosts = CLI_HOSTS,
): Promise<ProjectRemotes> {
  return placeRemotes(await listRemotes(runner, cwd), known);
}

/** Which forge each remote is on. */
export async function placeRemotes(
  { remotes, unavailable }: ListedRemotes,
  known: KnownHosts = CLI_HOSTS,
): Promise<ProjectRemotes> {
  if (unavailable) return { unavailable };
  const ordered = [
    ...remotes.filter((remote) => remote.name === "origin"),
    ...remotes.filter((remote) => remote.name !== "origin"),
  ];
  const host = ordered[0]?.host;
  const needsConfig = ordered.some((remote) => remote.host?.includes(".") && !wellKnownForge(remote.host));
  const [github, gitlab, gitea] = needsConfig
    ? await Promise.all([known.github(), known.gitlab(), known.gitea?.() ?? []]).then((lists) =>
        lists.map((list) => new Set(list.map((entry) => entry.toLowerCase()))),
      )
    : [new Set<string>(), new Set<string>(), new Set<string>()];
  const sources: Forge[] = [];
  const hosts: Partial<Record<Forge, string>> = {};
  for (const remote of ordered) {
    const forge = remote.host
      ? forgeOf(remote.host, github ?? new Set(), gitlab ?? new Set(), gitea ?? new Set())
      : undefined;
    if (!forge || !remote.host) continue;
    if (!sources.includes(forge)) sources.push(forge);
    hosts[forge] ??= remote.host;
  }
  // Local paths and SSH aliases, which gh resolves through the SSH config, have no host ZLI can judge,
  // so gh decides for them when no other remote names a forge.
  if (sources.length === 0 && ordered.some((remote) => !remote.host?.includes("."))) sources.push("github");
  if (sources.length === 0) return { unavailable: { code: "other_host", ...(host ? { host } : {}) } };
  return { sources, hosts, ...(host ? { host } : {}) };
}

function wellKnownForge(host: string): boolean {
  return GITHUB_HOSTS.has(host) || host.endsWith(".ghe.com") || GITLAB_HOSTS.has(host) || GITEA_HOSTS.has(host);
}

function forgeOf(
  host: string,
  github: ReadonlySet<string>,
  gitlab: ReadonlySet<string>,
  gitea: ReadonlySet<string>,
): Forge | undefined {
  if (!host.includes(".")) return undefined;
  if (GITHUB_HOSTS.has(host) || host.endsWith(".ghe.com") || github.has(host)) return "github";
  // A self-hosted GitLab glab is not signed in to yet is still GitLab when its name says so, so the
  // person is told to sign in rather than that ZLI cannot read it.
  if (GITLAB_HOSTS.has(host) || gitlab.has(host) || host.startsWith("gitlab.")) return "gitlab";
  if (GITEA_HOSTS.has(host) || gitea.has(host)) return "gitea";
  return undefined;
}

/** Reads `git remote -v`, one entry per fetch and push URL. */
function parseRemotes(stdout: string): GitRemote[] {
  return stdout.split(/\r?\n/u).flatMap((line) => {
    const match = /^(\S+)\s+(.+?)(?:\s+\((?:fetch|push)\))?$/u.exec(line.trim());
    if (!match?.[1] || !match[2]) return [];
    const host = remoteHost(match[2]);
    return [{ name: match[1], ...(host ? { host } : {}) }];
  });
}

/** The host of a Git remote URL, or undefined for a local path. */
export function remoteHost(url: string): string | undefined {
  const value = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(value)?.[1];
  if (scheme) {
    if (scheme.toLowerCase() === "file") return undefined;
    try {
      return new URL(value).hostname.toLowerCase() || undefined;
    } catch {
      return undefined;
    }
  }
  // Git reads user@host:path as SSH when the colon comes before any slash; one letter is a Windows drive.
  const host = /^(?:[^@/\\]+@)?([^:/\\]+):/u.exec(value)?.[1];
  return host && host.length > 1 ? host.toLowerCase() : undefined;
}

/**
 * The GitHub repository a Git remote or web link points to, as "host/owner/repo" in lowercase, since GitHub ignores
 * case. Undefined when it does not name one.
 */
export function githubRepo(url: string): string | undefined {
  const host = remoteHost(url);
  const path =
    /^[a-z][a-z0-9+.-]*:\/\/[^/]*\/(.+)$/iu.exec(url.trim())?.[1] ?? /^[^:/\\]+:(.+)$/u.exec(url.trim())?.[1];
  const repo = /^\/*([^/\s]+\/[^/\s]+?)(?:\.git)?\/*$/u.exec(path ?? "")?.[1];
  return host && repo ? `${githubHost(host)}/${repo.toLowerCase()}` : undefined;
}

/** The host GitHub's API knows a remote's host as. */
export function githubHost(host: string): string {
  return GITHUB_HOSTS.has(host) ? "github.com" : host;
}

const YAML_KEY = /^["']?([^\s"'#:][^"':]*)["']?:\s*$/u;

/** Hosts the GitHub CLI is signed in to, from GH_HOST and its hosts.yml. */
export async function readGhHosts(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const hosts = env.GH_HOST ? [env.GH_HOST] : [];
  try {
    const text = await readFile(join(ghConfigDir(env), "hosts.yml"), "utf8");
    for (const line of text.split(/\r?\n/u)) {
      const key = YAML_KEY.exec(line)?.[1];
      if (key) hosts.push(key);
    }
  } catch {
    // Without a hosts file gh knows only github.com.
  }
  return hosts;
}

function ghConfigDir(env: NodeJS.ProcessEnv): string {
  if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "gh");
  if (process.platform === "win32" && env.APPDATA) return join(env.APPDATA, "GitHub CLI");
  return join(homedir(), ".config", "gh");
}

/** The config folder of the XDG library glab and tea share, which has its own defaults on macOS and Windows. */
function xdgConfigHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (env.XDG_CONFIG_HOME) return env.XDG_CONFIG_HOME;
  if (platform === "darwin") return join(home, "Library", "Application Support");
  if (platform === "win32") return env.LOCALAPPDATA || join(home, "AppData", "Local");
  return join(home, ".config");
}

/** The first of these files that exists. */
async function readFirst(paths: readonly string[]): Promise<string | undefined> {
  for (const path of paths) {
    const text = await readFile(path, "utf8").catch(() => undefined);
    if (text !== undefined) return text;
  }
  return undefined;
}

/** Hosts the GitLab CLI is signed in to, from GITLAB_HOST, GL_HOST, and the hosts in its config.yml. */
export async function readGlabHosts(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<string[]> {
  // These may be a URL such as https://gitlab.example.com as well as a bare host.
  const hosts = [env.GITLAB_HOST, env.GL_HOST].flatMap((value) =>
    value?.trim() ? [remoteHost(value) ?? value.trim()] : [],
  );
  // glab reads ~/.config/glab-cli first on every system, then its platform's own folder.
  const dirs = env.GLAB_CONFIG_DIR
    ? [env.GLAB_CONFIG_DIR]
    : [join(home, ".config", "glab-cli"), join(xdgConfigHome(env, platform, home), "glab-cli")];
  // Without a config file glab knows only gitlab.com.
  const text = (await readFirst(dirs.map((dir) => join(dir, "config.yml")))) ?? "";
  let inHosts = false;
  let indent: number | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const depth = line.length - line.trimStart().length;
    if (depth === 0) {
      inHosts = /^hosts:\s*$/u.test(trimmed);
      indent = undefined;
      continue;
    }
    if (!inHosts) continue;
    indent ??= depth;
    const key = depth === indent ? YAML_KEY.exec(trimmed)?.[1] : undefined;
    if (key) hosts.push(key);
  }
  return hosts;
}

/** Servers tea is logged in to, from the `url` of each entry under `logins` in its config.yml. */
export async function readTeaHosts(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<string[]> {
  const hosts: string[] = [];
  const dirs = [xdgConfigHome(env, platform, home), join(home, ".config")];
  // Without a config file tea has no logins.
  const text = (await readFirst(dirs.map((dir) => join(dir, "tea", "config.yml")))) ?? "";
  let inLogins = false;
  for (const line of text.split(/\r?\n/u)) {
    // tea writes the list items at the first column, so only a key there starts a new section.
    if (/^[^\s#-]/u.test(line)) {
      inLogins = /^logins:\s*$/u.test(line.trim());
      continue;
    }
    if (!inLogins) continue;
    const url = /^\s*-?\s*url:\s*["']?([^"'\s]+)/u.exec(line)?.[1];
    const host = url ? remoteHost(url) : undefined;
    if (host) hosts.push(host);
  }
  return hosts;
}
