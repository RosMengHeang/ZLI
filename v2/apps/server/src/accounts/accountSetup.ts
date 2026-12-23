import { copyFile, cp, lstat, mkdir, realpath, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ListedProviderKind } from "@zli-v2/contracts";

/**
 * What a sign-in account takes from the person's usual setup. Linked folders stay live in both places;
 * copied files are copied once, so the account can change its own afterwards. Logins (auth files,
 * credentials folders), sessions, logs, and caches are never shared: only the names listed here move.
 */
type SetupShare = {
  /** The usual setup's folder, under the person's home. */
  source(home: string): string;
  /** Where the same folder lives in the account's config directory. */
  target(dir: string): string;
  /** Folders shared by link, with a one-time copy when the system cannot link. */
  link: readonly string[];
  /** Files copied once, only while the account has none of its own. */
  copy: readonly string[];
};

const SHARE: Partial<Record<ListedProviderKind, SetupShare>> = {
  droid: {
    source: (home) => join(home, ".factory"),
    target: (dir) => join(dir, ".factory"),
    link: ["droids", "skills", "plugins"],
    copy: ["settings.json", "mcp.json"],
  },
  "claude-code": {
    source: (home) => join(home, ".claude"),
    target: (dir) => dir,
    link: ["agents", "commands", "skills"],
    copy: ["settings.json"],
  },
  codex: {
    source: (home) => join(home, ".codex"),
    target: (dir) => dir,
    link: ["prompts"],
    copy: ["config.toml"],
  },
  "cursor-agent": {
    source: (home) => join(home, ".cursor"),
    target: (dir) => dir,
    link: [],
    copy: ["mcp.json", "cli-config.json"],
  },
  gemini: {
    source: (home) => join(home, ".gemini"),
    target: (dir) => join(dir, ".gemini"),
    link: [],
    copy: ["settings.json"],
  },
  qwen: {
    source: (home) => join(home, ".qwen"),
    target: (dir) => dir,
    link: [],
    copy: ["settings.json"],
  },
};

/**
 * Brings the usual setup into a sign-in account's folder before its agent starts. Never overwrites
 * anything the account already has, so a link or copy happens once and the account owns it from then on.
 */
export async function shareUsualSetup(
  provider: ListedProviderKind,
  dir: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
  link: typeof symlink = symlink,
): Promise<void> {
  const share = SHARE[provider];
  if (!share) return;
  const source = share.source(home);
  const target = share.target(dir);
  for (const name of share.link) {
    await linkOnce(join(source, name), join(target, name), platform, link);
  }
  for (const name of share.copy) {
    await copyOnce(join(source, name), join(target, name));
  }
}

async function linkOnce(
  source: string,
  target: string,
  platform: NodeJS.Platform,
  link: typeof symlink,
): Promise<void> {
  if (!(await isDirectory(source)) || (await exists(target))) return;
  await mkdir(dirname(target), { recursive: true });
  try {
    // A junction needs no rights on Windows and stays a folder for every tool that walks it.
    await link(source, target, platform === "win32" ? "junction" : "dir");
  } catch {
    // The real folder: copying a link would need the same rights the link did.
    await cp(await realpath(source), target, { recursive: true }).catch(() => undefined);
  }
}

async function copyOnce(source: string, target: string): Promise<void> {
  if (!(await isFile(source)) || (await exists(target))) return;
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target).catch(() => undefined);
}

/** Follows links: people keep these folders and files in a dotfiles repository and link them into place. */
async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}
