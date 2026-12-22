import type { PermissionMode } from "./provider.js";

/**
 * Why an agent's chats cannot work at a permission level, or undefined when they can. The SDK Grok Build runs on starts
 * commands without telling ZLI, and outside its sandbox when Cursor's server says so, so ZLI cannot ask first.
 */
export function permissionProblem(provider: string | undefined, mode: PermissionMode): string | undefined {
  return provider === "cursor-agent" && mode === "supervised"
    ? "Grok Build can't ask before it runs commands."
    : undefined;
}

/** The level a new chat starts at. One its agent lacks becomes Read only, never more. A running chat keeps its own. */
export function startingPermission(provider: string | undefined, mode: PermissionMode): PermissionMode {
  return permissionProblem(provider, mode) ? "read-only" : mode;
}

/**
 * The level of a chat saved without one, as older ones are. Agents ran those with full access. Grok Build's counts as
 * the level it lacks, so the chat waits for the person to pick instead of running with access nobody gave it.
 */
export function savedPermission(provider: string | undefined, mode: PermissionMode | undefined): PermissionMode {
  return mode ?? (provider === "cursor-agent" ? "supervised" : "full-access");
}
