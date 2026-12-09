import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

declare const __ZLI_HOST_BUNDLE__: boolean | undefined;

/**
 * True inside zli-host.js, the one file a remote host runs. It holds the launcher, the runtime, and the terminal
 * daemon, and starts itself again with a role argument instead of looking for their separate bundles.
 */
export const IN_HOST_BUNDLE = typeof __ZLI_HOST_BUNDLE__ !== "undefined" && __ZLI_HOST_BUNDLE__;

/** The first argument that tells zli-host.js which part to run. Anything else runs the launcher. */
export const HOST_ROLE_ARG = { runtime: "__runtime", daemon: "__daemon" } as const;
export type HostRole = keyof typeof HOST_ROLE_ARG;

export type EntryCommand = { path: string; args: string[] };

/** The script and arguments that start one part of ZLI: its own bundle next to this one, or a role of zli-host.js. */
export function entryCommand(role: HostRole, standaloneFile: string): EntryCommand {
  const self = fileURLToPath(import.meta.url);
  return IN_HOST_BUNDLE
    ? { path: self, args: [HOST_ROLE_ARG[role]] }
    : { path: resolve(dirname(self), standaloneFile), args: [] };
}

/**
 * Whether the module at metaUrl is the script Node was started with. Node gives a module its real path but keeps
 * argv[1] as typed, so both are resolved through symlinks: a home folder or macOS's /var behind a link still counts.
 */
export function isMainModule(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  return realPath(resolve(argv1)) === realPath(fileURLToPath(metaUrl));
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
