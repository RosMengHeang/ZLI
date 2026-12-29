import { isBuddyToolCall } from "./buddies.js";
import type { PermissionMode } from "./provider.js";

/**
 * Tools that only drive ZLI's own browser and Mobile panel, where the person sees every step. Left out, so they
 * still ask: `browser_evaluate` runs any script in a page, `mobile_install` puts an app on a device,
 * `mobile_boot` can erase an emulator, `mobile_shutdown` closes one, and `mobile_device_settings` changes a phone.
 * `mobile_propose` runs nothing: it shows a command the person has to start.
 */
const PANEL_TOOLS: Readonly<Record<string, ReadonlySet<string>>> = {
  browser: new Set(
    "open navigate back forward reload tabs snapshot click fill press wait screenshot console network viewport close".split(
      " ",
    ),
  ),
  mobile: new Set(
    "devices launch open_url snapshot tap swipe type press rotate screenshot logs release build_brief crashes doctor check_package propose workspace".split(
      " ",
    ),
  ),
};

/**
 * Whether `tool` of the MCP server `server` drives ZLI's own browser or Mobile panel. Only the exact name counts:
 * another server may be called `zli_browser`.
 */
export function isPanelTool(server: string, tool: string): boolean {
  const panel = /^zli-(browser|mobile)$/u.exec(server)?.[1];
  if (!panel || !tool.startsWith(`${panel}_`)) return false;
  return PANEL_TOOLS[panel]?.has(tool.slice(panel.length + 1)) ?? false;
}

/** `isPanelTool` for a call named the way an agent names MCP tools, see `isBuddyToolCall`. */
export function isPanelToolCall(name: string): boolean {
  const text = name.trim().toLowerCase();
  const [, server, tool] = /^(?:mcp__)?(zli-(?:browser|mobile))(?:___|__|[:/._-])([a-z_]+)$/u.exec(text) ?? [];
  if (server && tool) return isPanelTool(server, tool);
  const [, called, host] = /^([a-z_]+)\s*\((zli-(?:browser|mobile))(?![-\w])[^)]*\)$/u.exec(text) ?? [];
  return called !== undefined && host !== undefined && isPanelTool(host, called);
}

/**
 * Whether an agent's call to one of ZLI's own tools runs without asking the person. Buddy tools always do. The
 * panels' do while the agent may edit; an agent that only plans keeps asking.
 */
export function runsWithoutAsking(name: string, mode: PermissionMode): boolean {
  return isBuddyToolCall(name) || (mode !== "read-only" && isPanelToolCall(name));
}
